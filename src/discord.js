import { REST, DiscordAPIError } from '@discordjs/rest';
import { Routes, ChannelType } from 'discord-api-types/v10';
import { snowflakeFromMs } from './time.js';

const THREAD_TYPES = new Set([ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]);
const TEXT_LIKE = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia]);

export const CHANNEL_TYPE_NAMES = Object.fromEntries(
  Object.entries(ChannelType).filter(([, v]) => typeof v === 'number').map(([k, v]) => [v, k]),
);

export function isThread(ch) {
  return THREAD_TYPES.has(ch.type);
}

/** Turn Discord API errors into messages an AI (and a human) can act on. */
export function explainDiscordError(err) {
  if (err instanceof DiscordAPIError) {
    const hints = {
      401: 'The bot token is invalid. Check DISCORD_BOT_TOKEN.',
      403: 'The bot lacks permission here. Give it "View Channel" and "Read Message History" on this channel/thread (and invite it to private threads).',
      404: 'Not found. The ID may be wrong, or the bot is not in that server.',
      50001: 'Missing access: the bot cannot see this channel. Add the bot/role to the channel permissions.',
      50013: 'Missing permissions for this action.',
      10003: 'Unknown channel/thread ID.',
      10004: 'Unknown server (guild) ID, or the bot is not in that server.',
      10008: 'Unknown message ID.',
    };
    const hint = hints[err.code] || hints[err.status] || '';
    return `Discord API error ${err.status}${err.code ? ` (code ${err.code})` : ''}: ${err.message}${hint ? ` — ${hint}` : ''}`;
  }
  return err?.message || String(err);
}

export class DiscordClient {
  constructor(token) {
    if (!token) throw new Error('DISCORD_BOT_TOKEN is not set.');
    this.rest = new REST({ version: '10' }).setToken(token);
    this.cache = new Map();
  }

  async cached(key, ttlMs, fn) {
    const hit = this.cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    const value = await fn();
    this.cache.set(key, { value, exp: Date.now() + ttlMs });
    return value;
  }

  me() {
    return this.cached('me', 3600e3, () => this.rest.get(Routes.user('@me')));
  }

  guilds() {
    return this.cached('guilds', 300e3, () =>
      this.rest.get(Routes.userGuilds(), { query: new URLSearchParams({ limit: '200', with_counts: 'true' }) }),
    );
  }

  guild(guildId) {
    return this.cached(`guild:${guildId}`, 300e3, () =>
      this.rest.get(Routes.guild(guildId), { query: new URLSearchParams({ with_counts: 'true' }) }),
    );
  }

  channels(guildId) {
    return this.cached(`channels:${guildId}`, 120e3, () => this.rest.get(Routes.guildChannels(guildId)));
  }

  async activeThreads(guildId) {
    return this.cached(`threads:${guildId}`, 60e3, async () => {
      const res = await this.rest.get(Routes.guildActiveThreads(guildId));
      return res.threads || [];
    });
  }

  /** Archived public threads of a text/forum channel (newest first). */
  async archivedThreads(channelId, maxPages = 3) {
    return this.cached(`archived:${channelId}:${maxPages}`, 120e3, async () => {
      const out = [];
      let before;
      for (let i = 0; i < maxPages; i++) {
        const q = new URLSearchParams({ limit: '100' });
        if (before) q.set('before', before);
        const res = await this.rest.get(Routes.channelThreads(channelId, 'public'), { query: q });
        out.push(...(res.threads || []));
        if (!res.has_more || !res.threads?.length) break;
        before = res.threads[res.threads.length - 1].thread_metadata?.archive_timestamp;
        if (!before) break;
      }
      return out;
    });
  }

  channel(channelId) {
    return this.cached(`channel:${channelId}`, 600e3, () => this.rest.get(Routes.channel(channelId)));
  }

  message(channelId, messageId) {
    return this.rest.get(Routes.channelMessage(channelId, messageId));
  }

  /**
   * Fetch messages of a channel/thread with timestamps in [startMs, endMs).
   * direction "backward" (default) keeps the NEWEST `max` messages; "forward" keeps the OLDEST.
   * Always returns messages sorted oldest -> newest.
   */
  async messagesInRange(channelId, startMs, endMs, { max = 1000, direction = 'backward' } = {}) {
    const startId = BigInt(snowflakeFromMs(startMs));
    const endId = BigInt(snowflakeFromMs(endMs));
    const out = [];
    let truncated = false;

    if (direction === 'forward') {
      let after = (startId > 0n ? startId - 1n : 0n).toString();
      for (;;) {
        const batch = await this.rest.get(Routes.channelMessages(channelId), {
          query: new URLSearchParams({ after, limit: '100' }),
        });
        if (!batch.length) break;
        batch.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
        let done = false;
        for (const m of batch) {
          if (BigInt(m.id) >= endId) { done = true; break; }
          if (out.length >= max) { truncated = true; done = true; break; }
          out.push(m);
        }
        if (done || batch.length < 100) break;
        after = batch[batch.length - 1].id;
      }
      return { messages: out, truncated };
    }

    let before = endId.toString();
    for (;;) {
      const batch = await this.rest.get(Routes.channelMessages(channelId), {
        query: new URLSearchParams({ before, limit: '100' }),
      });
      if (!batch.length) break;
      batch.sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1)); // newest first
      let done = false;
      for (const m of batch) {
        if (BigInt(m.id) < startId) { done = true; break; }
        if (out.length >= max) { truncated = true; done = true; break; }
        out.push(m);
      }
      if (done || batch.length < 100) break;
      before = batch[batch.length - 1].id;
    }
    out.reverse();
    return { messages: out, truncated };
  }

  /**
   * Discord's native guild message search. Not available to every bot/app;
   * returns null when unsupported so callers can fall back to scanning.
   */
  async searchGuild(guildId, params) {
    try {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '') continue;
        if (Array.isArray(v)) v.forEach((x) => q.append(k, String(x)));
        else q.set(k, String(v));
      }
      const res = await this.rest.get(`/guilds/${guildId}/messages/search`, { query: q });
      if (!res || !Array.isArray(res.messages)) return null; // e.g. 202 "index not ready"
      return { total: res.total_results ?? res.messages.length, messages: res.messages.map((group) => (Array.isArray(group) ? group[0] : group)) };
    } catch (err) {
      if (err instanceof DiscordAPIError && [400, 401, 403, 404, 405].includes(err.status)) return null;
      throw err;
    }
  }

  searchMembers(guildId, query, limit = 25) {
    return this.rest.get(Routes.guildMembersSearch(guildId), {
      query: new URLSearchParams({ query, limit: String(limit) }),
    });
  }

  send(channelId, content, replyTo) {
    const body = { content, allowed_mentions: { parse: [] } };
    if (replyTo) body.message_reference = { message_id: replyTo, fail_if_not_exists: false };
    return this.rest.post(Routes.channelMessages(channelId), { body });
  }

  /** Post a message that pings exactly these users (nobody else, no @everyone). */
  sendWithMentions(channelId, content, userIds) {
    return this.rest.post(Routes.channelMessages(channelId), {
      body: { content, allowed_mentions: { parse: [], users: userIds.slice(0, 100) } },
    });
  }

  static isTextLike(ch) {
    return TEXT_LIKE.has(ch.type);
  }
}
