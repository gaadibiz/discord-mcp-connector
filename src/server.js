import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DiscordClient, explainDiscordError, isThread, CHANNEL_TYPE_NAMES } from './discord.js';
import { resolveRange, formatLocal, isValidTimezone, msFromSnowflake, snowflakeFromMs } from './time.js';
import { formatMessage, userMatcher, messageText, looksContentless, authorName, messageLink } from './format.js';
import { buildClassifier, analyzeNotifications, buildGrouping, explodeEmbeds } from './analyze.js';
import { computeDailyStatus, statusDay } from './team.js';
import { extractLeaves } from './leaves.js';

export const SERVER_NAME = 'discord-connector';
export const SERVER_VERSION = '1.0.0';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

// ---------- shared argument shapes ----------
const timeShape = {
  date: z.string().optional().describe('A single day: "YYYY-MM-DD", "today" or "yesterday" (server timezone). Takes precedence over from/to.'),
  from: z.string().optional().describe('Range start: "YYYY-MM-DD", "YYYY-MM-DD HH:mm" (server timezone) or ISO-8601.'),
  to: z.string().optional().describe('Range end. A plain date means "end of that day". Defaults to now.'),
  days_back: z.number().int().min(1).max(365).optional().describe('Alternative to from/to: the last N days including today.'),
  timezone: z.string().optional().describe('IANA timezone to interpret dates and show times in, e.g. "Asia/Kolkata". Defaults to the server setting.'),
};

const sourceArg = z
  .string()
  .describe('Where to read: a configured source alias (see list_sources, e.g. "tasks", "deployments"), a channel/thread ID, a Discord channel link, or a channel/thread name like "#deployments".');

const guildArg = z.string().optional().describe('Server (guild) ID. Optional when the bot is in one server or DISCORD_GUILD_ID is set.');

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }] };
}

function fail(err) {
  return { isError: true, content: [{ type: 'text', text: explainDiscordError(err) }] };
}

/** Wrap a tool handler with uniform error reporting. */
function safe(fn) {
  return async (args) => {
    try {
      return await fn(args || {});
    } catch (err) {
      return fail(err);
    }
  };
}

export function createDiscordContext(config, discordClient) {
  const discord = discordClient || new DiscordClient(config.discordToken);
  const nameCache = new Map(); // channel name -> id, for sources configured by name

  const ctx = {
    config,
    discord,

    tz(args) {
      const tz = args?.timezone || config.timezone;
      if (!isValidTimezone(tz)) throw new Error(`Unknown timezone "${tz}". Use an IANA name like "Asia/Kolkata".`);
      return tz;
    },

    async resolveGuild(guildId) {
      if (guildId) return guildId;
      const guilds = await discord.guilds();
      if (config.defaultGuildId && guilds.some((g) => g.id === config.defaultGuildId)) return config.defaultGuildId;
      if (guilds.length === 1) return guilds[0].id; // also covers a wrong DISCORD_GUILD_ID
      if (!guilds.length) throw new Error('The bot is not in any server. Invite it first (see README).');
      throw new Error(`The bot is in ${guilds.length} servers; pass guild_id. Servers: ${guilds.map((g) => `${g.name} (${g.id})`).join(', ')}`);
    },

    /** Resolve a source alias / id / link / name into { id, name, guildId, alias?, config? } */
    async resolveSource(input, guildId, skipAlias = false) {
      const raw = String(input || '').trim();
      if (!raw) throw new Error('source is required.');
      const key = raw.toLowerCase().replace(/^#/, '');
      const alias = skipAlias ? null : config.sources[key] || config.sources[key.replace(/[\s_]+/g, '-')] || config.sources[key.replace(/[\s-]+/g, '_')];
      let id;
      if (alias) {
        id = alias.id || nameCache.get(alias.name.toLowerCase());
        if (!id) {
          const found = await ctx.resolveSource(alias.name, guildId, true);
          nameCache.set(alias.name.toLowerCase(), found.id);
          return { ...found, alias: alias.alias, config: alias };
        }
      } else {
        const link = raw.match(/discord(?:app)?\.com\/channels\/(\d+|@me)\/(\d+)/);
        if (link) id = link[2];
        else if (/^<#\d+>$/.test(raw)) id = raw.slice(2, -1);
        else if (/^\d{15,25}$/.test(raw)) id = raw;
      }
      if (id) {
        const ch = await discord.channel(id);
        return { id, name: ch.name, guildId: ch.guild_id, type: CHANNEL_TYPE_NAMES[ch.type], alias: alias?.alias, config: alias };
      }
      // Name lookup: channels, active threads, then archived threads.
      const gid = await ctx.resolveGuild(guildId);
      const [channels, threads] = await Promise.all([discord.channels(gid), discord.activeThreads(gid)]);
      const pool = [...channels, ...threads].filter((c) => c.name);
      const exact = pool.filter((c) => c.name.toLowerCase() === key);
      let found = exact.length ? exact : pool.filter((c) => c.name.toLowerCase().includes(key));
      if (!found.length) {
        for (const ch of channels.filter((c) => DiscordClient.isTextLike(c))) {
          try {
            const archived = await discord.archivedThreads(ch.id, 1);
            found.push(...archived.filter((t) => t.name.toLowerCase().includes(key)));
          } catch { /* no access to this channel */ }
        }
      }
      if (!found.length) throw new Error(`No channel or thread named "${raw}" found. Use list_channels / list_threads to find it.`);
      if (found.length > 1) {
        const opts = found.slice(0, 10).map((c) => `#${c.name} (${c.id}${isThread(c) ? ', thread' : ''})`).join(', ');
        throw new Error(`"${raw}" matches several channels/threads: ${opts}. Pass the exact ID.`);
      }
      const ch = found[0];
      return { id: ch.id, name: ch.name, guildId: ch.guild_id || gid, type: CHANNEL_TYPE_NAMES[ch.type] };
    },

    async fetchRange(source, range, opts) {
      return discord.messagesInRange(source.id, range.startMs, range.endMs, opts);
    },
  };
  return ctx;
}

function contentWarning(messages) {
  const userMsgs = messages.filter((m) => !m.author?.bot && !m.webhook_id);
  if (userMsgs.length >= 3 && userMsgs.filter(looksContentless).length / userMsgs.length > 0.5) {
    return 'Most messages have empty content. Enable the "Message Content Intent" for the bot in the Discord Developer Portal (Bot tab), then retry.';
  }
  return undefined;
}

function buildInstructions(config) {
  const lines = [
    'This server gives read access to a Discord server: team daily status updates, leaves, bot notifications (deployments, backups, CI, uptime) and any other channel.',
    `Dates are interpreted in timezone ${config.timezone}. Today is resolved by the server: pass "today"/"yesterday" or YYYY-MM-DD.`,
    'Which tool to use:',
    '- "Who posted / did not post daily status", "status report for this week/month", "who missed status" -> daily_status_report (already excludes people on leave, weekends and holidays).',
    '- "What did everyone do on <day>", "<person>\'s tasks/logs this week" -> get_updates_by_person (source "daily-status", user=<name>).',
    '- "Who worked on <project> this month" -> get_updates_by_person with contains=<project name> and a date range, then list the people and what they did.',
    '- "Who is on leave" -> get_leaves.',
    '- Deployment / backup / CI / uptime counts, failures and downtime -> analyze_notifications with the matching notification source (see the configured sources below).',
    '- Anything else -> search_messages or get_messages (any channel name works, e.g. "#enr-backend").',
    'Present results as clear tables or lists with names and counts, and cite message links for specific items.',
  ];
  const aliases = Object.values(config.sources);
  if (aliases.length) {
    lines.push('Configured sources: ' + aliases.map((s) => `"${s.alias}"${s.description ? ` (${s.description})` : ''}`).join('; ') + '.');
  }
  return lines.join('\n');
}

export function createMcpServer(ctx) {
  const { config, discord } = ctx;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: buildInstructions(config) });

  // ---------------- discovery ----------------
  server.registerTool(
    'list_sources',
    {
      title: 'List configured sources',
      description: 'List the friendly source aliases configured for this workspace (e.g. "tasks" thread, "deployments" channel, "db-backups"), with their purpose. Call this first to know where things live.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    safe(async () => {
      const sources = Object.values(config.sources).map(({ alias, id, type, description, ...rest }) => ({ alias, id, type, description, ...rest }));
      return ok({
        timezone: config.timezone,
        default_guild_id: config.defaultGuildId || null,
        sources,
        note: sources.length ? undefined : 'No aliases configured. Use list_channels / list_threads to discover channels, or ask the admin to fill sources.json.',
      });
    }),
  );

  server.registerTool(
    'list_servers',
    {
      title: 'List Discord servers',
      description: 'List the Discord servers (guilds) the bot is a member of.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    safe(async () => {
      const [me, guilds] = await Promise.all([discord.me(), discord.guilds()]);
      return ok({
        bot: `${me.username} (${me.id})`,
        servers: guilds.map((g) => ({ id: g.id, name: g.name, members: g.approximate_member_count })),
      });
    }),
  );

  server.registerTool(
    'list_channels',
    {
      title: 'List channels',
      description: 'List channels of a server grouped by category, optionally with active threads. Use to find channel IDs for deployments, backups, tasks, etc.',
      inputSchema: {
        guild_id: guildArg,
        name_contains: z.string().optional().describe('Only channels whose name contains this text.'),
        include_threads: z.boolean().optional().describe('Also list currently active threads (default true).'),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ guild_id, name_contains, include_threads = true }) => {
      const gid = await ctx.resolveGuild(guild_id);
      const [channels, threads] = await Promise.all([discord.channels(gid), include_threads ? discord.activeThreads(gid) : []]);
      const filter = name_contains?.toLowerCase();
      const categories = Object.fromEntries(channels.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
      const list = channels
        .filter((c) => c.type !== 4)
        .filter((c) => !filter || c.name.toLowerCase().includes(filter))
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((c) => ({
          id: c.id,
          name: c.name,
          type: CHANNEL_TYPE_NAMES[c.type],
          category: categories[c.parent_id] || null,
          topic: c.topic || undefined,
        }));
      const threadList = threads
        .filter((t) => !filter || t.name.toLowerCase().includes(filter))
        .map((t) => ({ id: t.id, name: t.name, parent_id: t.parent_id, messages: t.message_count, last_activity: t.last_message_id ? formatLocal(msFromSnowflake(t.last_message_id), config.timezone) : undefined }));
      return ok({ guild_id: gid, channels: list, active_threads: include_threads ? threadList : undefined });
    }),
  );

  server.registerTool(
    'list_threads',
    {
      title: 'List threads',
      description: 'List threads in a channel or forum (active and, optionally, archived). Useful to find a task/standup thread.',
      inputSchema: {
        channel: sourceArg.optional().describe('Parent channel (alias, ID, link or name). Omit to list active threads of the whole server.'),
        guild_id: guildArg,
        name_contains: z.string().optional(),
        include_archived: z.boolean().optional().describe('Include archived public threads (default true when a channel is given).'),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ channel, guild_id, name_contains, include_archived }) => {
      const filter = name_contains?.toLowerCase();
      let gid;
      let parentId;
      if (channel) {
        const src = await ctx.resolveSource(channel, guild_id);
        gid = src.guildId;
        parentId = src.id;
      } else gid = await ctx.resolveGuild(guild_id);
      const active = (await discord.activeThreads(gid)).filter((t) => !parentId || t.parent_id === parentId);
      let archived = [];
      if (parentId && include_archived !== false) archived = await discord.archivedThreads(parentId, 3);
      const fmt = (t, isArchived) => ({
        id: t.id,
        name: t.name,
        parent_id: t.parent_id,
        archived: isArchived,
        messages: t.message_count,
        created: t.thread_metadata?.create_timestamp ? formatLocal(Date.parse(t.thread_metadata.create_timestamp), config.timezone) : formatLocal(msFromSnowflake(t.id), config.timezone),
        last_activity: t.last_message_id ? formatLocal(msFromSnowflake(t.last_message_id), config.timezone) : undefined,
      });
      const all = [...active.map((t) => fmt(t, false)), ...archived.map((t) => fmt(t, true))].filter((t) => !filter || t.name.toLowerCase().includes(filter));
      return ok({ guild_id: gid, parent_id: parentId, threads: all });
    }),
  );

  server.registerTool(
    'find_user',
    {
      title: 'Find a server member',
      description: 'Find server members by (part of) their username or nickname, to get their user ID. Requires the "Server Members Intent" on the bot.',
      inputSchema: { query: z.string().min(1), guild_id: guildArg },
      annotations: READ_ONLY,
    },
    safe(async ({ query, guild_id }) => {
      const gid = await ctx.resolveGuild(guild_id);
      const members = await discord.searchMembers(gid, query, 25);
      return ok({
        members: members.map((m) => ({ id: m.user.id, username: m.user.username, display_name: m.nick || m.user.global_name || m.user.username, bot: m.user.bot || undefined, joined: m.joined_at?.slice(0, 10) })),
      });
    }),
  );

  // ---------------- reading ----------------
  server.registerTool(
    'get_messages',
    {
      title: 'Get messages',
      description: 'Read messages (with embeds) from a channel or thread within a time range, optionally filtered by author and text. Returns newest messages if more than `limit` match, shown oldest→newest.',
      inputSchema: {
        source: sourceArg,
        ...timeShape,
        user: z.string().optional().describe('Only messages by this person: user ID, @mention, or (part of) username/display name.'),
        contains: z.string().optional().describe('Only messages whose text/embeds contain this (case-insensitive).'),
        include_bots: z.boolean().optional().describe('Include bot/webhook messages (default true).'),
        limit: z.number().int().min(1).max(1000).optional().describe('Max messages to return (default 100).'),
        guild_id: guildArg,
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const tz = ctx.tz(args);
      const src = await ctx.resolveSource(args.source, args.guild_id);
      const range = resolveRange(args, tz, 1);
      const limit = Math.min(args.limit || 100, config.maxReturnMessages);
      const filtered = Boolean(args.user || args.contains || args.include_bots === false);
      const { messages, truncated } = await ctx.fetchRange(src, range, { max: filtered ? config.maxScanMessages : limit });
      const byUser = userMatcher(args.user);
      const needle = args.contains?.toLowerCase();
      let picked = messages.filter((m) => byUser(m) && (!needle || messageText(m).toLowerCase().includes(needle)) && (args.include_bots !== false || !(m.author?.bot || m.webhook_id)));
      const more = picked.length > limit;
      if (more) picked = picked.slice(-limit);
      return ok({
        source: { id: src.id, name: src.name, alias: src.alias },
        range: range.label,
        count: picked.length,
        more_available: more || truncated || undefined,
        warning: contentWarning(messages),
        messages: picked.map((m) => formatMessage(m, { guildId: src.guildId, tz, maxChars: config.maxContentChars })),
      });
    }),
  );

  server.registerTool(
    'get_updates_by_person',
    {
      title: 'Task / standup updates grouped by person',
      description: 'Collect what each person posted in the daily status / task channel for a day or range, grouped by person. Use for "what were everyone\'s tasks on <date>", "show <person>\'s logs this week", or "who worked on <project> this month" (contains=<project>).',
      inputSchema: {
        source: sourceArg.optional().describe('Status/task channel. Defaults to "daily-status".'),
        ...timeShape,
        user: z.string().optional().describe('Only this person (ID, @mention or name).'),
        contains: z.string().optional().describe('Only updates mentioning this text, e.g. a project name like "banquet" or "talkwit" (case-insensitive).'),
        include_bots: z.boolean().optional().describe('Include bot messages (default false).'),
        guild_id: guildArg,
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const tz = ctx.tz(args);
      const sourceName = args.source || config.team.status_source || defaultSource(config, ['daily-status', 'tasks', 'task', 'updates', 'standup', 'logs']);
      if (!sourceName) throw new Error('Pass `source` (the task channel), or configure a "daily-status" alias in sources.json.');
      const src = await ctx.resolveSource(sourceName, args.guild_id);
      const range = resolveRange(args, tz, 1);
      const { messages, truncated } = await ctx.fetchRange(src, range, { max: config.maxScanMessages });
      const byUser = userMatcher(args.user);
      const needle = args.contains?.toLowerCase();
      const people = new Map();
      let count = 0;
      for (const m of messages) {
        if (!args.include_bots && (m.author?.bot || m.webhook_id)) continue;
        if (!byUser(m) || looksContentless(m)) continue;
        if (needle && !messageText(m).toLowerCase().includes(needle)) continue;
        if (m.type !== 0 && m.type !== 19) continue; // skip joins/pins/system messages
        const key = m.author.id;
        if (!people.has(key)) people.set(key, { person: authorName(m), user_id: key, username: m.author.username, updates: [] });
        const f = formatMessage(m, { guildId: src.guildId, tz, maxChars: config.maxContentChars });
        people.get(key).updates.push({ time: f.time, content: f.content, embeds: f.embeds, attachments: f.attachments, link: f.link });
        count++;
      }
      const list = [...people.values()].map((p) => ({ ...p, count: p.updates.length })).sort((a, b) => a.person.localeCompare(b.person));
      return ok({
        source: { id: src.id, name: src.name, alias: src.alias },
        range: range.label,
        total_updates: count,
        people_count: list.length,
        truncated: truncated || undefined,
        warning: contentWarning(messages),
        people: list,
      });
    }),
  );

  server.registerTool(
    'analyze_notifications',
    {
      title: 'Analyze deployment / backup / CI notifications',
      description: 'Count success vs failure of bot notifications in a channel (deployments, database backups, CI builds, cron jobs…) over a period, with per-day and per-sender breakdowns and the list of failures. Classifies using embed title/text keywords and embed colour (red=failure, green=success).',
      inputSchema: {
        source: sourceArg.describe('Notification channel: alias (e.g. "deployments", "db-backups"), ID, link or name.'),
        ...timeShape,
        contains: z.string().optional().describe('Only notifications mentioning this text, e.g. a project/service/environment name like "production".'),
        include_humans: z.boolean().optional().describe('Also count messages from humans (default false: only bots/webhooks).'),
        all_events: z.boolean().optional().describe('Count every notification in the channel, ignoring the source\'s only_matching filter (e.g. include Coolify container/server alerts, not just deployments).'),
        include_items: z.enum(['failures', 'non_success', 'all', 'none']).optional().describe('Which individual notifications to list (default "failures").'),
        success_patterns: z.array(z.string()).optional().describe('Custom regex/keywords that mean success (replace defaults).'),
        failure_patterns: z.array(z.string()).optional().describe('Custom regex/keywords that mean failure (replace defaults).'),
        guild_id: guildArg,
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const tz = ctx.tz(args);
      const src = await ctx.resolveSource(args.source, args.guild_id);
      const range = resolveRange(args, tz, 7);
      const { messages, truncated } = await ctx.fetchRange(src, range, { max: config.maxScanMessages });
      const srcCfg = src.config || {};
      const classify = buildClassifier({
        success: args.success_patterns || srcCfg.success_patterns,
        failure: args.failure_patterns || srcCfg.failure_patterns,
        in_progress: srcCfg.in_progress_patterns,
        cancelled: srcCfg.cancelled_patterns,
      });
      const needle = (args.contains || '').toLowerCase();
      // only_matching (sources.json) keeps just the relevant event type, e.g. "deploy" in a Coolify channel
      const onlyMatching = args.all_events ? [] : (srcCfg.only_matching || []).map((p) => new RegExp(p, 'i'));
      const relevant = explodeEmbeds(messages).filter((m) => {
        if (!(args.include_humans || m.author?.bot || m.webhook_id)) return false;
        const text = messageText(m);
        if (needle && !text.toLowerCase().includes(needle)) return false;
        return !onlyMatching.length || onlyMatching.some((re) => re.test(text));
      });
      const result = analyzeNotifications(relevant, {
        classify,
        tz,
        guildId: src.guildId,
        includeItems: args.include_items || 'failures',
        grouping: buildGrouping(srcCfg),
        trackDowntime: Boolean(srcCfg.track_downtime),
      });
      return ok({
        source: { id: src.id, name: src.name, alias: src.alias },
        range: range.label,
        scanned_messages: messages.length,
        notifications: relevant.length,
        filter: onlyMatching.length ? `only messages matching ${srcCfg.only_matching.join(' | ')} (pass all_events=true to count everything)` : undefined,
        truncated: truncated ? `Only the latest ${config.maxScanMessages} messages were scanned; narrow the range for exact totals.` : undefined,
        hint: relevant.length === 0 && messages.length ? 'No bot/webhook messages found. If notifications are posted by a user account, set include_humans=true.' : undefined,
        ...result,
      });
    }),
  );

  // ---------------- team daily status ----------------
  server.registerTool(
    'daily_status_report',
    {
      title: 'Daily status report',
      description:
        'Daily status compliance report for the team: for each working day, who posted their daily status, who was on leave (from the leaves channel, single day or date range), and who missed it; plus per-person totals and compliance %. Weekends/holidays are skipped. For a single day it also includes what each person wrote. Use for "who didn\'t post status today", "status report for this week/month", "how regular is <person>".',
      inputSchema: {
        date: z.string().optional().describe('One day: "today", "yesterday" or YYYY-MM-DD.'),
        from: z.string().optional().describe('First day (YYYY-MM-DD, "today", "yesterday").'),
        to: z.string().optional().describe('Last day, inclusive (default today).'),
        days_back: z.number().int().min(1).max(92).optional().describe('Last N days including today.'),
        user: z.string().optional().describe('Only show this person in the per-person summary.'),
        include_updates: z.boolean().optional().describe('Include the status text of every post (default: only for single-day reports).'),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const tz = config.timezone;
      const cutoff = config.team.day_starts_at_hour || 0;
      const today = statusDay(Date.now(), tz, cutoff);
      const toDay = (v) => {
        if (!v || v === 'today') return today;
        if (v === 'yesterday') return addDaysStr(today, -1);
        if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
        const r = resolveRange({ date: v }, tz);
        return r.label.from.slice(0, 10);
      };
      let from;
      let to;
      if (args.date) from = to = toDay(args.date);
      else if (args.from || args.to) { from = toDay(args.from || args.to); to = toDay(args.to); }
      else if (args.days_back) { to = today; from = addDaysStr(today, -(args.days_back - 1)); }
      else from = to = today;
      const { report } = await computeDailyStatus(ctx, { from, to, includeUpdates: args.include_updates });
      if (args.user) {
        const match = userMatcher(args.user);
        report.people = report.people.filter((p) => match({ author: { id: p.user_id, username: p.person, global_name: p.person } }));
      }
      return ok(report);
    }),
  );

  server.registerTool(
    'get_leaves',
    {
      title: 'Get leaves',
      description: 'List team leaves parsed from the leaves channel (who is on leave, from which date to which date), for a day or range. Each entry links to the original message.',
      inputSchema: {
        date: z.string().optional().describe('Leaves covering this day ("today", "tomorrow", YYYY-MM-DD).'),
        from: z.string().optional(),
        to: z.string().optional(),
        user: z.string().optional().describe('Only this person.'),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const tz = config.timezone;
      const src = await ctx.resolveSource(config.team.leave_source);
      const today = statusDay(Date.now(), tz, 0);
      const toDay = (v) => (v === 'tomorrow' ? addDaysStr(today, 1) : resolveRange({ date: v }, tz).label.from.slice(0, 10));
      let from;
      let to;
      if (args.date) from = to = toDay(args.date);
      else if (args.from || args.to) { from = toDay(args.from || args.to); to = toDay(args.to || args.from); }
      else { from = today; to = addDaysStr(today, 30); }
      const fromMs = resolveRange({ date: from }, tz).startMs;
      const { messages } = await discord.messagesInRange(src.id, fromMs - 60 * 86400e3, Date.now(), { max: config.maxScanMessages });
      const { leaves, ignored } = extractLeaves(messages, { tz, guildId: src.guildId });
      const match = userMatcher(args.user);
      const list = leaves
        .filter((l) => l.to >= from && l.from <= to)
        .filter((l) => match({ author: { id: l.user_id, username: l.user, global_name: l.user } }))
        .map(({ user, from: f, to: t, days, half_day, posted_by, posted_at, text, link }) => ({ person: user, from: f, to: t, days: days.length, half_day, posted_by, posted_at, text, link }));
      return ok({
        channel: `#${src.name}`,
        range: { from, to },
        leaves: list,
        unrecognised_messages: ignored.slice(-10),
        note: 'Dates are read from free text; check the link if something looks wrong.',
      });
    }),
  );

  server.registerTool(
    'search_messages',
    {
      title: 'Search messages',
      description: 'Search messages by text (and optionally author) across the server or specific sources. Uses Discord search when available, else scans the given sources (or all configured sources) in the time range (default last 7 days).',
      inputSchema: {
        query: z.string().min(1).describe('Text to look for.'),
        sources: z.array(z.string()).optional().describe('Limit to these sources (aliases, IDs, links or names).'),
        user: z.string().optional().describe('Only messages by this person.'),
        ...timeShape,
        limit: z.number().int().min(1).max(200).optional().describe('Max results (default 25).'),
        guild_id: guildArg,
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const tz = ctx.tz(args);
      const limit = args.limit || 25;
      const results = await searchImpl(ctx, { ...args, limit, tz });
      return ok(results);
    }),
  );

  server.registerTool(
    'get_message',
    {
      title: 'Get one message',
      description: 'Fetch a single message (full content) by Discord message link, or by channel + message ID.',
      inputSchema: {
        link: z.string().optional().describe('Discord message link https://discord.com/channels/<guild>/<channel>/<message>'),
        channel_id: z.string().optional(),
        message_id: z.string().optional(),
        timezone: z.string().optional(),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const tz = ctx.tz(args);
      let { channel_id, message_id } = args;
      const mt = args.link?.match(/channels\/(\d+|@me)\/(\d+)\/(\d+)/);
      if (mt) [channel_id, message_id] = [mt[2], mt[3]];
      if (!channel_id || !message_id) throw new Error('Give a message link, or channel_id and message_id.');
      const [m, ch] = await Promise.all([discord.message(channel_id, message_id), discord.channel(channel_id)]);
      return ok(formatMessage(m, { guildId: ch.guild_id, tz, maxChars: 20000, channelName: ch.name }));
    }),
  );

  // ---------------- ChatGPT connector / deep-research compatibility ----------------
  server.registerTool(
    'search',
    {
      title: 'Search (connector standard)',
      description: 'Search Discord messages. Returns a list of results with id, title and url; use `fetch` with a result id to read the full message. (Standard search tool for ChatGPT connectors / deep research.)',
      inputSchema: { query: z.string().describe('Search query text.') },
      annotations: READ_ONLY,
    },
    safe(async ({ query }) => {
      const res = await searchImpl(ctx, { query, days_back: 30, limit: 25, tz: config.timezone });
      const results = res.results.map((r) => ({
        id: `${r.channel_id}:${r.id}`,
        title: `${r.author} in #${r.channel || r.channel_id} — ${r.time}`,
        url: r.link,
        text: (r.content || r.embeds?.[0]?.title || r.embeds?.[0]?.description || '').slice(0, 300),
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ results }) }] };
    }),
  );

  server.registerTool(
    'fetch',
    {
      title: 'Fetch (connector standard)',
      description: 'Fetch the full content of a search result by its id ("<channel_id>:<message_id>"). (Standard fetch tool for ChatGPT connectors / deep research.)',
      inputSchema: { id: z.string().describe('Result id from `search`.') },
      annotations: READ_ONLY,
    },
    safe(async ({ id }) => {
      const [channelId, messageId] = String(id).split(':');
      if (!channelId || !messageId) throw new Error('id must look like "<channel_id>:<message_id>".');
      const [m, ch] = await Promise.all([discord.message(channelId, messageId), discord.channel(channelId)]);
      const f = formatMessage(m, { guildId: ch.guild_id, tz: config.timezone, maxChars: 20000, channelName: ch.name });
      const doc = {
        id,
        title: `${f.author} in #${ch.name} — ${f.time}`,
        text: messageText(m) || '(no text)',
        url: f.link,
        metadata: { author: f.author, author_id: f.author_id, channel: ch.name, channel_id: channelId, time: f.time, attachments: f.attachments },
      };
      return { content: [{ type: 'text', text: JSON.stringify(doc) }] };
    }),
  );

  // ---------------- writing (opt-in) ----------------
  if (config.allowWrite) {
    server.registerTool(
      'send_message',
      {
        title: 'Send a message',
        description: 'Post a message to a channel or thread as the bot. Only use when the user explicitly asks to post something.',
        inputSchema: {
          source: sourceArg,
          content: z.string().min(1).max(2000),
          reply_to_message_id: z.string().optional(),
          guild_id: guildArg,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      safe(async ({ source, content, reply_to_message_id, guild_id }) => {
        const src = await ctx.resolveSource(source, guild_id);
        const m = await discord.send(src.id, content, reply_to_message_id);
        return ok({ sent: true, link: messageLink(src.guildId, src.id, m.id) });
      }),
    );
  }

  return server;
}

function addDaysStr(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function defaultSource(config, names) {
  for (const n of names) if (config.sources[n]) return n;
  const typed = Object.values(config.sources).find((s) => ['tasks', 'updates', 'standup'].includes(String(s.type).toLowerCase()));
  return typed?.alias;
}

async function searchImpl(ctx, args) {
  const { config, discord } = ctx;
  const { tz, limit } = args;
  const range = resolveRange(args, tz, 7);
  const sources = await Promise.all((args.sources || []).map((s) => ctx.resolveSource(s, args.guild_id)));
  const userIsId = args.user && /^(<@!?)?\d{15,25}>?$/.test(args.user.trim());
  const channelNames = new Map(sources.map((s) => [s.id, s.name]));

  // 1) Discord native search (fast, whole server) when supported.
  const gid = sources[0]?.guildId || (await ctx.resolveGuild(args.guild_id));
  const native = await discord.searchGuild(gid, {
    content: args.query,
    author_id: userIsId ? args.user.replace(/\D/g, '') : undefined,
    channel_id: sources.length ? sources.map((s) => s.id) : undefined,
    min_id: snowflakeFromMs(range.startMs),
    max_id: snowflakeFromMs(range.endMs),
    sort_by: 'timestamp',
    sort_order: 'desc',
    limit: 25,
  }).catch(() => null);

  const byUser = userMatcher(args.user);
  const { startMs, endMs } = range;

  if (native) {
    const msgs = native.messages.filter((m) => byUser(m));
    return {
      method: 'discord_search',
      range: range.label,
      total_matches: userIsId || !args.user ? native.total : msgs.length,
      results: await decorate(ctx, msgs.slice(0, limit), gid, tz, channelNames),
    };
  }

  // 2) Fallback: scan sources in range.
  let scanList = sources;
  if (!scanList.length) {
    scanList = await Promise.all(Object.values(config.sources).map((s) => ctx.resolveSource(s.alias).catch(() => null)));
    scanList = scanList.filter(Boolean);
  }
  if (!scanList.length) {
    throw new Error('Discord search is not available for this bot and no sources are configured. Pass `sources` (channel names/IDs) to scan.');
  }
  const needle = args.query.toLowerCase();
  const hits = [];
  const perSourceMax = Math.max(500, Math.floor(config.maxScanMessages / scanList.length));
  for (const src of scanList) {
    channelNames.set(src.id, src.name);
    try {
      const { messages } = await discord.messagesInRange(src.id, startMs, endMs, { max: perSourceMax });
      for (const m of messages) if (byUser(m) && messageText(m).toLowerCase().includes(needle)) hits.push({ m, guildId: src.guildId });
    } catch { /* skip sources we cannot read */ }
  }
  hits.sort((a, b) => (BigInt(a.m.id) > BigInt(b.m.id) ? -1 : 1));
  return {
    method: 'scan',
    scanned_sources: scanList.map((s) => s.alias || s.name),
    range: range.label,
    total_matches: hits.length,
    results: hits.slice(0, limit).map(({ m, guildId }) => ({
      channel: channelNames.get(m.channel_id),
      channel_id: m.channel_id,
      ...formatMessage(m, { guildId, tz, maxChars: config.maxContentChars }),
    })),
  };
}

async function decorate(ctx, msgs, gid, tz, channelNames) {
  const out = [];
  for (const m of msgs) {
    if (!channelNames.has(m.channel_id)) {
      try {
        channelNames.set(m.channel_id, (await ctx.discord.channel(m.channel_id)).name);
      } catch {
        channelNames.set(m.channel_id, undefined);
      }
    }
    out.push({ channel: channelNames.get(m.channel_id), channel_id: m.channel_id, ...formatMessage(m, { guildId: gid, tz, maxChars: ctx.config.maxContentChars }) });
  }
  return out;
}
