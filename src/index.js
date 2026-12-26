#!/usr/bin/env node
// Entry point. Usage:
//   node src/index.js                 -> stdio MCP (Claude Desktop, Claude Code / VS Code, Cursor, Gemini CLI...)
//   node src/index.js --http          -> Streamable HTTP + SSE MCP (ChatGPT, Claude.ai web) + daily reminder if enabled
//   node src/index.js --reminder      -> only the daily 10 PM reminder scheduler (no MCP)
//   TRANSPORT=http node src/index.js  -> same as --http
//   node src/index.js setup           -> interactive setup wizard
//   node src/index.js remind --dry-run-> run the reminder once
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { createDiscordContext, createMcpServer, SERVER_NAME } from './server.js';
import { startHttpServer } from './http.js';
import { startReminderScheduler } from './team.js';

// stdout is reserved for the MCP protocol in stdio mode: route all logs to stderr.
console.log = console.error;
console.info = console.error;

async function main() {
  const args = process.argv.slice(2);
  // Subcommands (handy with npx): setup | print-env | remind [--dry-run]
  if (args[0] === 'setup') return import('./setup.js');
  if (args[0] === 'print-env') { process.argv.push('--print-env'); return import('./setup.js'); }
  if (args[0] === 'remind') return import('./reminder.js');

  const mode = args.includes('--http') ? 'http' : args.includes('--reminder') ? 'reminder' : args.includes('--stdio') ? 'stdio' : (process.env.TRANSPORT || 'stdio').toLowerCase();

  const config = loadConfig();
  const ctx = createDiscordContext(config);

  try {
    const me = await ctx.discord.me();
    console.error(`[${SERVER_NAME}] Connected to Discord as ${me.username} (${me.id}). Sources: ${Object.keys(config.sources).join(', ') || 'none'}. TZ: ${config.timezone}`);
  } catch (e) {
    console.error(`[${SERVER_NAME}] WARNING: could not verify Discord token: ${e.message}`);
  }

  if (mode === 'http') {
    await startHttpServer(ctx);
    if (config.team.reminder.enabled) startReminderScheduler(ctx);
    else console.error(`[${SERVER_NAME}] Daily reminder is off (set REMINDER_ENABLED=true to turn it on).`);
  } else if (mode === 'reminder') {
    startReminderScheduler(ctx);
  } else {
    // stdio: never run the reminder here (every AI chat would start its own copy).
    const server = createMcpServer(ctx);
    await server.connect(new StdioServerTransport());
    console.error(`[${SERVER_NAME}] stdio server ready.`);
  }
}

main().catch((err) => {
  console.error(`[${SERVER_NAME}] Fatal: ${err.message}`);
  process.exit(1);
});
