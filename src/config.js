import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { isValidTimezone } from './time.js';
import { applyPreset } from './presets.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Where config files (.env, sources.json, team.json) live, first match wins:
 *   1. CONFIG_DIR env var   2. current working directory (if it has the file)   3. the project folder
 * AI apps often start the server from another directory, so (3) keeps a git-clone install working.
 */
export function configPath(file) {
  const dirs = [process.env.CONFIG_DIR, process.cwd(), PROJECT_ROOT].filter(Boolean);
  for (const d of dirs) {
    const p = path.resolve(d, file);
    if (fs.existsSync(p)) return p;
  }
  return path.resolve(dirs[0], file);
}

dotenv.config({ path: process.env.ENV_FILE || configPath('.env'), quiet: true });

function bool(v, def = false) {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function int(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

/** Read JSON from an inline env var, or from a file in the project folder. */
function readJson(envVar, fileEnvVar, defaultFile) {
  if (process.env[envVar]) {
    try {
      return { data: JSON.parse(process.env[envVar]), origin: envVar };
    } catch (e) {
      throw new Error(`Invalid JSON in ${envVar}: ${e.message}`);
    }
  }
  const file = configPath(process.env[fileEnvVar] || defaultFile);
  if (!fs.existsSync(file)) return { data: null, origin: file };
  try {
    return { data: JSON.parse(fs.readFileSync(file, 'utf8')), origin: file };
  } catch (e) {
    throw new Error(`Invalid JSON in ${file}: ${e.message}`);
  }
}

/**
 * Sources = friendly aliases for channels/threads, e.g.
 *   { "daily-status": { "name": "daily-team-status" } }      (looked up by channel name)
 *   { "deployments":  { "id": "1234567890123456789" } }       (exact channel/thread ID, faster)
 */
function loadSources() {
  const { data, origin } = readJson('SOURCES_JSON', 'SOURCES_FILE', 'sources.json');
  if (!data) return {};
  const out = {};
  for (const [alias, val] of Object.entries(data)) {
    if (alias.startsWith('$')) continue; // allow "$comment" keys
    const raw = typeof val === 'string' ? (/^\d{15,25}$/.test(val) ? { id: val } : { name: val }) : { ...val };
    const entry = applyPreset(alias, raw);
    if (entry.id) entry.id = String(entry.id);
    if (entry.id && !/^\d{15,25}$/.test(entry.id)) {
      throw new Error(`Source "${alias}" in ${origin}: "id" must be a numeric Discord ID (or remove it and use "name").`);
    }
    if (!entry.id && !entry.name) throw new Error(`Source "${alias}" in ${origin} needs an "id" or a channel "name".`);
    if (entry.name) entry.name = String(entry.name).replace(/^#/, '');
    out[alias.toLowerCase()] = { alias, ...entry };
  }
  return out;
}

const DEFAULT_TEAM = {
  status_source: 'daily-status',
  leave_source: 'leaves',
  work_days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
  holidays: [],
  members: [],
  exclude: [],
  auto_roster_days: 30,
  day_starts_at_hour: 4,
  backfill_days: 3,
  half_day_counts_as_leave: false,
  reminder: {
    enabled: false,
    time: '22:00',
    message: "{mentions} you haven't posted your daily status yet. Please update your today's tasks here. 🙏",
  },
};

function loadTeam() {
  const { data } = readJson('TEAM_JSON', 'TEAM_FILE', 'team.json');
  const team = { ...DEFAULT_TEAM, ...(data || {}) };
  team.reminder = { ...DEFAULT_TEAM.reminder, ...(data?.reminder || {}) };
  if (process.env.REMINDER_ENABLED !== undefined && process.env.REMINDER_ENABLED !== '') {
    team.reminder.enabled = bool(process.env.REMINDER_ENABLED);
  }
  if (process.env.REMINDER_TIME) team.reminder.time = process.env.REMINDER_TIME;
  if (!/^\d{1,2}:\d{2}$/.test(team.reminder.time)) throw new Error(`team.json reminder.time must look like "22:00".`);
  team.work_days = team.work_days.map((d) => String(d).slice(0, 3).toLowerCase());
  return team;
}

export function loadConfig() {
  const timezone = process.env.DEFAULT_TIMEZONE || 'UTC';
  if (!isValidTimezone(timezone)) throw new Error(`DEFAULT_TIMEZONE "${timezone}" is not a valid IANA timezone.`);

  return {
    discordToken: process.env.DISCORD_BOT_TOKEN || '',
    defaultGuildId: process.env.DISCORD_GUILD_ID || '',
    timezone,
    sources: loadSources(),
    team: loadTeam(),
    allowWrite: bool(process.env.ALLOW_WRITE, false),
    maxScanMessages: int(process.env.MAX_SCAN_MESSAGES, 5000),
    maxReturnMessages: int(process.env.MAX_RETURN_MESSAGES, 300),
    maxContentChars: int(process.env.MAX_CONTENT_CHARS, 1500),
    http: {
      port: int(process.env.PORT, 3000),
      host: process.env.HOST || '0.0.0.0',
      apiKeys: (process.env.MCP_API_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean),
      allowNoAuth: bool(process.env.ALLOW_NO_AUTH, false),
      corsOrigins: process.env.CORS_ORIGINS || '*',
    },
  };
}
