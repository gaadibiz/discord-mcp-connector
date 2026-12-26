// End-to-end: real MCP client <-> our MCP server, with a fake Discord backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDiscordContext, createMcpServer } from '../src/server.js';
import { snowflakeFromMs, zonedToUtc } from '../src/time.js';

const TZ = 'Asia/Kolkata';
const GUILD = '900000000000000001';
const TASKS = '900000000000000010';
const DEPLOY = '900000000000000020';
const LEAVES = '900000000000000030';

let seq = 0;
function msg(channel_id, localTime, author, content, extra = {}) {
  const [d, t] = localTime.split(' ');
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi] = t.split(':').map(Number);
  const ms = zonedToUtc(y, mo, da, TZ, h, mi) + seq++; // unique ids
  return {
    id: snowflakeFromMs(ms), channel_id, type: 0, timestamp: new Date(ms).toISOString(),
    author: { id: author.id, username: author.username, global_name: author.name, bot: author.bot }, content, embeds: [], attachments: [], ...extra,
  };
}

const rahul = { id: '800000000000000001', username: 'rahul', name: 'Rahul' };
const priya = { id: '800000000000000002', username: 'priya', name: 'Priya' };
const amit = { id: '800000000000000003', username: 'amit', name: 'Amit' };
const ci = { id: '800000000000000009', username: 'GitHub', bot: true };

const store = {
  [TASKS]: [
    msg(TASKS, '2026-12-18 10:00', rahul, 'Fixed login bug'),
    msg(TASKS, '2026-12-18 19:00', amit, 'Banquet: menu API'),
    msg(TASKS, '2026-12-19 10:00', rahul, 'Worked on payments API'),
    msg(TASKS, '2026-12-19 11:00', priya, 'Designed onboarding screens'),
    msg(TASKS, '2026-12-19 18:00', rahul, 'Code review + deploy'),
  ],
  [DEPLOY]: [
    msg(DEPLOY, '2026-12-19 09:00', ci, '', { embeds: [{ title: 'Deploy api to production: success', color: 0x57f287 }] }),
    msg(DEPLOY, '2026-12-19 12:00', ci, '', { embeds: [{ title: 'Deploy web to production', description: 'Build failed at step test', color: 0xed4245 }] }),
    msg(DEPLOY, '2026-12-19 13:00', ci, '✅ Deploy web to production succeeded'),
    msg(DEPLOY, '2026-12-19 13:05', rahul, 'yay finally'),
    msg(DEPLOY, '2026-12-19 14:00', ci, '⚠️ Container api restarted'),
  ],
  [LEAVES]: [
    msg(LEAVES, '2026-12-16 09:00', priya, 'Leave on 18 Dec (family function)'),
    msg(LEAVES, '2026-12-16 09:30', rahul, 'Approved', { type: 19 }),
  ],
};
const sent = [];

const fakeDiscord = {
  me: async () => ({ id: '1', username: 'testbot' }),
  guilds: async () => [{ id: GUILD, name: 'EdgeNRoots' }],
  channels: async () => [
    { id: TASKS, name: 'daily-tasks', type: 0, guild_id: GUILD },
    { id: DEPLOY, name: 'deployments', type: 0, guild_id: GUILD },
    { id: LEAVES, name: 'leaves-details', type: 0, guild_id: GUILD },
  ],
  activeThreads: async () => [],
  archivedThreads: async () => [],
  channel: async (id) => ({ id, guild_id: GUILD, type: 0, name: { [TASKS]: 'daily-tasks', [DEPLOY]: 'deployments', [LEAVES]: 'leaves-details' }[id] }),
  message: async (cid, mid) => store[cid].find((m) => m.id === mid),
  messagesInRange: async (cid, s, e) => ({
    messages: store[cid].filter((m) => Date.parse(m.timestamp) >= s && Date.parse(m.timestamp) < e),
    truncated: false,
  }),
  searchGuild: async () => null, // force scan fallback
  searchMembers: async () => [],
  sendWithMentions: async (cid, text, ids) => { sent.push({ cid, text, ids }); return { id: '1' }; },
};

const config = {
  timezone: TZ,
  defaultGuildId: '',
  sources: {
    'daily-status': { alias: 'daily-status', id: TASKS, type: 'tasks' },
    leaves: { alias: 'leaves', name: 'leaves-details' },
    deployments: { alias: 'deployments', id: DEPLOY, type: 'notifications', only_matching: ['deploy'], subject_patterns: ['deploy\\s+(\\w+)'] },
  },
  team: {
    status_source: 'daily-status', leave_source: 'leaves', work_days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
    holidays: [], members: [], exclude: [], auto_roster_days: 30, day_starts_at_hour: 4, half_day_counts_as_leave: false,
    reminder: { enabled: false, time: '22:00', message: '{mentions} please post your status' },
  },
  allowWrite: false,
  maxScanMessages: 5000,
  maxReturnMessages: 300,
  maxContentChars: 1500,
};

async function connect(cfg = config) {
  const server = createMcpServer(createDiscordContext(cfg, fakeDiscord));
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const call = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(!res.isError, res.content[0].text);
  return JSON.parse(res.content[0].text);
};

test('lists tools', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['list_sources', 'get_messages', 'get_updates_by_person', 'analyze_notifications', 'search', 'fetch']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('send_message'));
});

test('updates by person for a day', async () => {
  const client = await connect();
  const r = await call(client, 'get_updates_by_person', { date: '2026-12-19' });
  assert.equal(r.total_updates, 3);
  assert.deepEqual(r.people.map((p) => [p.person, p.count]), [['Priya', 1], ['Rahul', 2]]);
});

test('one person logs via name source', async () => {
  const client = await connect();
  const r = await call(client, 'get_messages', { source: '#daily-tasks', from: '2026-12-17', to: '2026-12-19', user: 'rahul' });
  assert.equal(r.count, 3);
});

test('deployment analysis', async () => {
  const client = await connect();
  const r = await call(client, 'analyze_notifications', { source: 'deployments', date: '2026-12-19' });
  assert.equal(r.notifications, 3);
  assert.equal(r.totals.success, 2);
  assert.equal(r.totals.failure, 1);
  assert.equal(r.items.length, 1);
  assert.match(r.items[0].summary, /failed/);
  assert.deepEqual(r.by_subject.web, { success: 1, failure: 1, cancelled: 0, in_progress: 0, unknown: 0, total: 2 });
  const all = await call(client, 'analyze_notifications', { source: 'deployments', date: '2026-12-19', all_events: true });
  assert.equal(all.notifications, 4);
});

test('search + fetch (ChatGPT style)', async () => {
  const client = await connect();
  const res = await client.callTool({ name: 'search', arguments: { query: 'payments' } });
  const { results } = JSON.parse(res.content[0].text);
  // search uses last 30 days relative to "now"; fixtures are in Dec 2026 so may or may not be in range
  if (results.length) {
    const f = await client.callTool({ name: 'fetch', arguments: { id: results[0].id } });
    assert.match(JSON.parse(f.content[0].text).text, /payments/);
  }
  const s = await call(client, 'search_messages', { query: 'payments', from: '2026-12-01', to: '2026-12-31' });
  assert.equal(s.total_matches, 1);
  const f = await client.callTool({ name: 'fetch', arguments: { id: `${s.results[0].channel_id}:${s.results[0].id}` } });
  assert.match(JSON.parse(f.content[0].text).text, /payments/);
});

test('project search via get_updates_by_person contains', async () => {
  const client = await connect();
  const r = await call(client, 'get_updates_by_person', { from: '2026-12-01', to: '2026-12-31', contains: 'banquet' });
  assert.deepEqual(r.people.map((p) => p.person), ['Amit']);
});

test('daily status report respects leaves', async () => {
  const cfg = { ...config, team: { ...config.team, members: [rahul.id, priya.id, amit.id] } };
  const client = await connect(cfg);
  const r = await call(client, 'daily_status_report', { from: '2026-12-18', to: '2026-12-19' });
  const d18 = r.days.find((d) => d.date === '2026-12-18');
  const d19 = r.days.find((d) => d.date === '2026-12-19');
  assert.deepEqual(d18.on_leave, ['Priya']);
  assert.deepEqual(d18.missed, []);
  assert.deepEqual(d19.missed, ['Amit']);
  const priyaRow = r.people.find((p) => p.person === 'Priya');
  assert.equal(priyaRow.compliance, '100%');
  const l = await call(client, 'get_leaves', { date: '2026-12-18' });
  assert.equal(l.leaves.length, 1);
});
