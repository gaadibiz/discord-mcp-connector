// Interactive setup: verifies the bot token, lists your channels, and writes .env, sources.json, team.json.
//   npm run setup            (or: npx discord-mcp-connector setup)
//   npm run print-env        -> one-line SOURCES_JSON / TEAM_JSON for Coolify, Render, Railway...
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { REST } from '@discordjs/rest';
import { Routes, ChannelType } from 'discord-api-types/v10';
import { PRESETS } from './presets.js';
import { configPath, PROJECT_ROOT } from './config.js';

const PERMISSIONS = 1024 + 2048 + 65536; // View Channel + Send Messages + Read Message History
const out = (s = '') => process.stderr.write(`${s}\n`);
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs.readFileSync(file, 'utf8').split('\n')
      .map((l) => l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/))
      .filter(Boolean)
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, '')]),
  );
}

function writeEnvFile(file, values) {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
  const done = new Set();
  const lines = existing.map((l) => {
    const m = l.match(/^\s*([A-Z_]+)\s*=/);
    if (m && m[1] in values) { done.add(m[1]); return `${m[1]}=${values[m[1]]}`; }
    return l;
  });
  for (const [k, v] of Object.entries(values)) if (!done.has(k)) lines.push(`${k}=${v}`);
  fs.writeFileSync(file, `${lines.join('\n').replace(/\n+$/, '')}\n`, { mode: 0o600 });
}

async function printEnv() {
  for (const [name, file] of [['SOURCES_JSON', 'sources.json'], ['TEAM_JSON', 'team.json']]) {
    const p = configPath(file);
    if (!fs.existsSync(p)) { out(yellow(`# ${file} not found, run setup first`)); continue; }
    process.stdout.write(`${name}=${JSON.stringify(JSON.parse(fs.readFileSync(p, 'utf8')))}\n`);
  }
}

async function main() {
  if (process.argv.includes('--print-env')) return printEnv();

  const dir = process.env.CONFIG_DIR || process.cwd();
  const envFile = path.join(dir, '.env');
  const rl = readline.createInterface({ input: stdin, output: process.stderr });
  const ask = async (q, def = '') => (await rl.question(`${q}${def ? ` [${def}]` : ''}: `)).trim() || def;
  const yes = async (q, def = true) => /^y/i.test(await ask(`${q} (y/n)`, def ? 'y' : 'n'));

  out(bold('\n🤖 Discord MCP Connector — setup\n'));
  out(`Config files will be written to: ${dir}\n`);

  // 1. Token
  const env = readEnvFile(envFile);
  let token = env.DISCORD_BOT_TOKEN;
  let me;
  const rest = new REST({ version: '10' });
  for (;;) {
    if (!token) {
      out('Create a bot: https://discord.com/developers/applications → New Application → Bot → Reset Token');
      out('On the Bot page also turn ON "Message Content Intent" and "Server Members Intent".\n');
      token = await ask('Paste the bot token');
    }
    try {
      rest.setToken(token);
      me = await rest.get(Routes.user('@me'));
      out(green(`✔ Token OK — bot "${me.username}"\n`));
      break;
    } catch {
      out(yellow('✖ Discord rejected this token. Copy it again from the Bot tab (Reset Token).\n'));
      token = '';
    }
  }

  // 2. Server
  const invite = `https://discord.com/oauth2/authorize?client_id=${me.id}&scope=bot&permissions=${PERMISSIONS}`;
  let guilds = await rest.get(Routes.userGuilds());
  while (!guilds.length) {
    out(`The bot is not in any server yet. Open this link (as a server admin) to add it:\n  ${bold(invite)}\n`);
    await ask('Press Enter when done');
    guilds = await rest.get(Routes.userGuilds());
  }
  let guild = guilds[0];
  if (guilds.length > 1) {
    guilds.forEach((g, i) => out(`  ${i + 1}. ${g.name}`));
    guild = guilds[Number(await ask('Which server?', '1')) - 1] || guilds[0];
  }
  out(green(`✔ Server: ${guild.name}\n`));

  // 3. Channels
  const all = await rest.get(Routes.guildChannels(guild.id));
  const cats = Object.fromEntries(all.filter((c) => c.type === ChannelType.GuildCategory).map((c) => [c.id, c.name]));
  const channels = all
    .filter((c) => [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum].includes(c.type))
    .sort((a, b) => (cats[a.parent_id] || '').localeCompare(cats[b.parent_id] || '') || a.position - b.position);
  out(bold('Channels the bot can see:'));
  channels.forEach((c, i) => out(`  ${String(i + 1).padStart(2)}. #${c.name}${cats[c.parent_id] ? `  (${cats[c.parent_id]})` : ''}`));
  out(yellow('\nA private channel missing from this list? Add the bot to that channel (Edit Channel → Permissions), then rerun setup.\n'));

  const pick = async (q) => {
    const v = await ask(`${q} — number, or Enter to skip`);
    const c = channels[Number(v) - 1];
    if (v && !c) out(yellow('  (not a valid number, skipped)'));
    return c;
  };

  const sources = {};
  const statusCh = await pick('Daily status / task updates channel');
  if (statusCh) sources['daily-status'] = { name: statusCh.name, id: statusCh.id, preset: 'tasks' };
  const leaveCh = await pick('Leaves channel');
  if (leaveCh) sources.leaves = { name: leaveCh.name, id: leaveCh.id, preset: 'leaves' };

  const notifPresets = Object.entries(PRESETS).filter(([, p]) => p.type === 'notifications');
  out(bold('\nNotification channels (deployments, backups, CI, uptime...)'));
  for (;;) {
    const ch = await pick('Add a notification channel');
    if (!ch) break;
    notifPresets.forEach(([k, p], i) => out(`    ${i + 1}. ${k.padEnd(18)} ${p.description || 'default keywords + embed colours'}`));
    const presetName = notifPresets[Number(await ask('  Which kind?', String(notifPresets.length))) - 1]?.[0] || 'generic';
    const suggested = { coolify: 'deployments', databasus: 'db-backups', 'databasus-health': 'db-health', 'github-actions': 'ci', uptime: 'uptime' }[presetName] || ch.name;
    const alias = (await ask('  Short name the AI should use', suggested)).toLowerCase().replace(/\s+/g, '-');
    sources[alias] = { name: ch.name, id: ch.id, preset: presetName };
    if (presetName === 'databasus' && (await yes('  Also track DB online/offline (downtime) from this channel?'))) {
      sources['db-health'] = { name: ch.name, id: ch.id, preset: 'databasus-health' };
    }
  }

  // 4. Team rules
  const tz = await ask('\nTimezone', env.DEFAULT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  let team = null;
  if (statusCh) {
    const days = await ask('Working days (comma separated)', 'Mon,Tue,Wed,Thu,Fri');
    const time = await ask('Daily reminder time (tags people who have not posted; runs on the deployed server)', '22:00');
    team = {
      status_source: 'daily-status',
      leave_source: leaveCh ? 'leaves' : null,
      work_days: days.split(',').map((d) => d.trim()).filter(Boolean),
      holidays: [],
      members: [],
      exclude: [],
      auto_roster_days: 30,
      day_starts_at_hour: 4,
      backfill_days: 3,
      half_day_counts_as_leave: false,
      reminder: { enabled: false, time, message: "{mentions} you haven't posted your daily status yet. Please update your today's tasks here. 🙏" },
    };
  }

  // 5. Write files
  const write = async (file, data) => {
    const p = path.join(dir, file);
    if (fs.existsSync(p) && !(await yes(`${file} exists. Overwrite?`, false))) return out(`  kept existing ${file}`);
    fs.writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`);
    out(green(`✔ wrote ${p}`));
  };
  out('');
  writeEnvFile(envFile, { DISCORD_BOT_TOKEN: token, DISCORD_GUILD_ID: guild.id, DEFAULT_TIMEZONE: tz });
  out(green(`✔ wrote ${envFile}  (contains your token, keep it private)`));
  await write('sources.json', sources);
  if (team) await write('team.json', team);
  rl.close();

  // 6. Next steps
  const entry = path.join(PROJECT_ROOT, 'src', 'index.js');
  const usesNpx = !dir.startsWith(PROJECT_ROOT);
  const serverCfg = { command: 'node', args: [entry], ...(usesNpx ? { env: { CONFIG_DIR: dir } } : {}) };
  out(bold('\n🎉 Done! Next steps:\n'));
  out(`${bold('Claude Desktop / Cursor')} — add to the MCP config:`);
  out(JSON.stringify({ mcpServers: { discord: serverCfg } }, null, 2));
  out(`\n${bold('Claude Code')}:  claude mcp add discord -- node ${entry}`);
  out(`\n${bold('ChatGPT / Claude.ai web')}: deploy with Docker (see README → Deploy) and use https://<your-domain>/mcp/<MCP_API_KEY>`);
  out(`For hosting, put the config in env vars:  ${bold('npm run print-env')}`);
  out(`\nTry the tools in a browser:  ${bold('npm run inspect')}\n`);
}

main().catch((e) => {
  out(`Setup failed: ${e.message}`);
  process.exit(1);
});
