import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from './server.js';

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * API key may be sent as:
 *   Authorization: Bearer <key>   |  X-API-Key: <key>  |  ?key=<key>  |  /mcp/<key>
 * The URL forms exist for clients that only accept a URL (Claude.ai / ChatGPT custom connectors).
 */
function extractKey(req) {
  const auth = req.headers.authorization;
  if (auth?.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  if (req.headers['x-api-key']) return String(req.headers['x-api-key']);
  if (req.query?.key) return String(req.query.key);
  if (req.params?.key) return String(req.params.key);
  return null;
}

export function startHttpServer(ctx) {
  const { config } = ctx;
  const { apiKeys, allowNoAuth, port, host, corsOrigins } = config.http;

  if (!apiKeys.length && !allowNoAuth) {
    throw new Error('HTTP mode needs MCP_API_KEYS (comma-separated secret keys). Set ALLOW_NO_AUTH=true only for local testing.');
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(
    cors({
      origin: corsOrigins === '*' ? true : corsOrigins.split(',').map((s) => s.trim()),
      exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID'],
    }),
  );
  app.use(express.json({ limit: '4mb' }));

  const auth = (req, res, next) => {
    if (!apiKeys.length) return next();
    const key = extractKey(req);
    if (key && apiKeys.some((k) => safeEqual(k, key))) return next();
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: missing or invalid API key.' }, id: null });
  };

  app.get('/', (_req, res) => {
    res.json({
      name: SERVER_NAME,
      version: SERVER_VERSION,
      endpoints: { streamable_http: '/mcp', legacy_sse: '/sse', health: '/health' },
      auth: apiKeys.length ? 'Authorization: Bearer <key>, X-API-Key header, ?key=<key>, or /mcp/<key>' : 'none',
    });
  });
  app.get('/health', async (_req, res) => {
    try {
      const me = await ctx.discord.me();
      res.json({ ok: true, bot: me.username });
    } catch (e) {
      res.status(503).json({ ok: false, error: e.message });
    }
  });

  // ---- Streamable HTTP (current MCP spec). Stateless: fresh server per request, scales horizontally. ----
  const handleMcp = async (req, res) => {
    const server = createMcpServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] request failed:', err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  };
  const notAllowed = (_req, res) =>
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: use POST).' }, id: null });

  for (const path of ['/mcp', '/mcp/:key']) {
    app.post(path, auth, handleMcp);
    app.get(path, auth, notAllowed);
    app.delete(path, auth, notAllowed);
  }

  // ---- Legacy HTTP+SSE transport (older clients). ----
  const sseSessions = new Map();
  const openSse = async (req, res) => {
    const keySuffix = req.params.key ? `/${req.params.key}` : '';
    const transport = new SSEServerTransport(`/messages${keySuffix}`, res);
    sseSessions.set(transport.sessionId, transport);
    const server = createMcpServer(ctx);
    res.on('close', () => {
      sseSessions.delete(transport.sessionId);
      server.close().catch(() => {});
    });
    await server.connect(transport);
  };
  const postSse = async (req, res) => {
    const transport = sseSessions.get(String(req.query.sessionId));
    if (!transport) return res.status(404).json({ error: 'Unknown or expired sessionId' });
    await transport.handlePostMessage(req, res, req.body);
  };
  app.get('/sse', auth, openSse);
  app.get('/sse/:key', auth, openSse);
  app.post('/messages', auth, postSse);
  app.post('/messages/:key', auth, postSse);

  return new Promise((resolve) => {
    const httpServer = app.listen(port, host, () => {
      console.error(`[${SERVER_NAME}] HTTP listening on http://${host}:${port}  (MCP endpoint: /mcp, legacy SSE: /sse)`);
      if (!apiKeys.length) console.error(`[${SERVER_NAME}] WARNING: running WITHOUT authentication.`);
      resolve(httpServer);
    });
  });
}
