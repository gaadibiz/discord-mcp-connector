// Daily status compliance: who posted, who was on leave, who missed. Plus the 10 PM reminder.
import { zonedToUtc, localDay } from './time.js';
import { extractLeaves, addDays, weekdayOf, daysMentioned } from './leaves.js';
import { authorName, looksContentless, messageLink, userMatcher } from './format.js';

const WD = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function statusDay(ms, tz, cutoffH) {
  return localDay(ms - cutoffH * 3600e3, tz);
}

function dayStartMs(day, tz, cutoffH) {
  const [y, m, d] = day.split('-').map(Number);
  return zonedToUtc(y, m, d, tz, cutoffH);
}

/**
 * Which day(s) a status post is for. A date in the first lines ("Yesterday's update", "kal ka task",
 * "Status 22 Dec", "22-24 Dec") credits those past days (up to backfill_days back); otherwise the
 * day it was posted. Dates deeper in the text are ignored ("deadline 30 Dec").
 */
export function creditedDays(m, postedDay, backfillDays) {
  if (!backfillDays) return [postedDay];
  const header = (m.content || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 160);
  const earliest = addDays(postedDay, -backfillDays);
  const days = daysMentioned(header, postedDay, { kalMeans: 'yesterday' }).filter((d) => d <= postedDay && d >= earliest);
  return days.length ? days : [postedDay];
}

function isHumanPost(m) {
  return !m.author?.bot && !m.webhook_id && (m.type === 0 || m.type === 19) && !looksContentless(m);
}

function buildMatchers(list) {
  return (list || []).map((e) => {
    const v = typeof e === 'object' ? e.id || e.name : e;
    return userMatcher(String(v));
  });
}

/**
 * Compute daily-status compliance for days [from, to] (inclusive, "YYYY-MM-DD", server timezone).
 * Returns { report, raw } - report is AI-friendly, raw keeps user IDs (for the reminder).
 */
export async function computeDailyStatus(ctx, { from, to, includeUpdates = false }) {
  const { config, discord } = ctx;
  const { team } = config;
  const tz = config.timezone;
  const cutoff = team.day_starts_at_hour || 0;
  const warnings = [];

  if (!DAY_RE.test(from) || !DAY_RE.test(to)) throw new Error('from/to must be YYYY-MM-DD days.');
  const today = statusDay(Date.now(), tz, cutoff);
  const lastDay = to > today ? today : to;
  if (from > lastDay) throw new Error(`Nothing to report: ${from} is in the future (today is ${today}).`);

  const statusSrc = await ctx.resolveSource(team.status_source);
  const rangeStart = dayStartMs(from, tz, cutoff);
  const rangeEnd = Math.min(Date.now(), dayStartMs(addDays(lastDay, 1), tz, cutoff));
  const explicitRoster = Array.isArray(team.members) && team.members.length > 0;
  const fetchStart = explicitRoster ? rangeStart : rangeStart - team.auto_roster_days * 86400e3;
  const backfill = team.backfill_days ?? 3;
  // late posts for the last days of the range can arrive up to `backfill` days later
  const fetchEnd = Math.min(Date.now(), rangeEnd + backfill * 86400e3);
  const { messages, truncated } = await discord.messagesInRange(statusSrc.id, fetchStart, fetchEnd, { max: config.maxScanMessages * 4 });
  if (truncated) warnings.push('Too many messages to scan fully; use a shorter range for exact numbers.');

  // --- posts per day per person ---
  const people = new Map(); // id -> { id, name, username, firstDay }
  const posts = new Map(); // day -> Map(id -> [messages])
  const late = new Map(); // day -> Set(id): status for that day posted on a later day
  const onTime = new Map(); // day -> Set(id): status posted on the day itself
  for (const m of messages) {
    if (!isHumanPost(m)) continue;
    const ms = Date.parse(m.timestamp);
    const postedDay = statusDay(ms, tz, cutoff);
    const id = m.author.id;
    const days = creditedDays(m, postedDay, backfill);
    if (!people.has(id)) people.set(id, { id, name: authorName(m), username: m.author.username, firstDay: days[0] });
    for (const day of days) {
      if (day < from || day > lastDay) continue;
      if (!posts.has(day)) posts.set(day, new Map());
      const byUser = posts.get(day);
      if (!byUser.has(id)) byUser.set(id, []);
      byUser.get(id).push(m);
      const bucket = day < postedDay ? late : onTime;
      if (!bucket.has(day)) bucket.set(day, new Set());
      bucket.get(day).add(id);
    }
  }
  const isLate = (day, id) => Boolean(late.get(day)?.has(id) && !onTime.get(day)?.has(id));

  // --- roster ---
  let roster;
  if (explicitRoster) {
    roster = [];
    for (const entry of team.members) {
      const id = typeof entry === 'object' ? entry.id : /^\d{15,25}$/.test(String(entry)) ? String(entry) : null;
      const name = typeof entry === 'object' ? entry.name : id ? null : String(entry);
      let person = id ? people.get(id) : [...people.values()].find((p) => userMatcher(name)({ author: { id: p.id, username: p.username, global_name: p.name } }));
      if (!person && id) person = { id, name: name || id, username: name || id };
      if (!person) { warnings.push(`Member "${name}" from team.json has never posted in #${statusSrc.name}; add their user ID instead of name.`); continue; }
      roster.push({ ...person, firstDay: null });
    }
  } else {
    roster = [...people.values()];
  }
  const excluded = buildMatchers(team.exclude);
  roster = roster.filter((p) => !excluded.some((match) => match({ author: { id: p.id, username: p.username, global_name: p.name } })));
  roster.sort((a, b) => a.name.localeCompare(b.name));

  // --- leaves ---
  const leaveDays = new Map(); // id -> Map(day -> leave)
  let leavesInRange = [];
  let ignoredLeaveMsgs = [];
  if (team.leave_source) {
    try {
      const leaveSrc = await ctx.resolveSource(team.leave_source);
      const { messages: lm } = await discord.messagesInRange(leaveSrc.id, rangeStart - 60 * 86400e3, Date.now(), { max: config.maxScanMessages });
      const { leaves, ignored } = extractLeaves(lm, { tz, guildId: leaveSrc.guildId });
      ignoredLeaveMsgs = ignored.filter((x) => x.link);
      for (const l of leaves) {
        if (l.half_day && !team.half_day_counts_as_leave) continue;
        if (!leaveDays.has(l.user_id)) leaveDays.set(l.user_id, new Map());
        for (const d of l.days) leaveDays.get(l.user_id).set(d, l);
      }
      leavesInRange = leaves.filter((l) => l.to >= from && l.from <= lastDay);
    } catch (e) {
      warnings.push(`Could not read leaves channel (${team.leave_source}): ${e.message}. Leaves were not considered.`);
    }
  }

  // --- day by day ---
  const workDays = new Set(team.work_days);
  const holidays = new Set((team.holidays || []).map(String));
  const days = [];
  const nonWorking = [];
  const summary = new Map(roster.map((p) => [p.id, { person: p.name, user_id: p.id, working_days: 0, posted: 0, posted_late: 0, on_leave: 0, missed: 0, not_posted_yet: 0 }]));

  for (let day = from; day <= lastDay; day = addDays(day, 1)) {
    const wd = WD[weekdayOf(day)];
    if (holidays.has(day)) { nonWorking.push({ date: day, reason: 'holiday' }); continue; }
    if (!workDays.has(wd)) { nonWorking.push({ date: day, reason: `weekend (${wd})` }); continue; }
    const entry = { date: day, weekday: wd, posted: [], posted_late: [], on_leave: [], missed: [], not_posted_yet: [] };
    const dayPosts = posts.get(day) || new Map();
    for (const p of roster) {
      if (p.firstDay && p.firstDay > day) continue; // joined later (auto roster)
      const s = summary.get(p.id);
      s.working_days++;
      if (dayPosts.has(p.id)) {
        entry.posted.push(p);
        s.posted++;
        if (isLate(day, p.id)) { entry.posted_late.push(p); s.posted_late++; }
      } else if (leaveDays.get(p.id)?.has(day)) {
        entry.on_leave.push(p);
        s.on_leave++;
      } else if (day === today) {
        entry.not_posted_yet.push(p);
        s.not_posted_yet++;
      } else {
        entry.missed.push(p);
        s.missed++;
      }
    }
    days.push(entry);
  }

  const singleDay = from === lastDay;
  const names = (list) => list.map((p) => p.name);
  const report = {
    range: { from, to: lastDay, timezone: tz, day_starts_at: `${String(cutoff).padStart(2, '0')}:00` },
    status_channel: `#${statusSrc.name}`,
    roster: explicitRoster ? 'team.json members' : `auto: everyone who posted in #${statusSrc.name} in the last ${team.auto_roster_days} days`,
    team_size: roster.length,
    days: days.map((d) => ({
      date: d.date,
      weekday: d.weekday,
      posted_count: d.posted.length,
      posted: names(d.posted),
      posted_late: d.posted_late.length ? names(d.posted_late) : undefined,
      on_leave: names(d.on_leave),
      missed: names(d.missed),
      not_posted_yet: d.not_posted_yet.length ? names(d.not_posted_yet) : undefined,
      updates: includeUpdates || singleDay
        ? d.posted.map((p) => ({
            person: p.name,
            status: (posts.get(d.date).get(p.id) || []).map((m) => (m.content || '').slice(0, config.maxContentChars)).join('\n---\n'),
            link: messageLink(statusSrc.guildId, statusSrc.id, posts.get(d.date).get(p.id)[0].id),
          }))
        : undefined,
    })),
    non_working_days: nonWorking.length ? nonWorking : undefined,
    people: [...summary.values()].map((s) => {
      const expected = s.working_days - s.on_leave;
      return { ...s, posted_late: s.posted_late || undefined, not_posted_yet: s.not_posted_yet || undefined, compliance: expected > 0 ? `${Math.round((s.posted / expected) * 100)}%` : null };
    }),
    leaves: leavesInRange.map(({ user, from: f, to: t, half_day, text, link }) => ({ person: user, from: f, to: t, half_day, text, link })),
    unrecognised_leave_messages: ignoredLeaveMsgs.length ? ignoredLeaveMsgs.slice(-10) : undefined,
    warnings: warnings.length ? warnings : undefined,
  };
  return { report, raw: { days, today, statusSrc } };
}

// ---------------- reminder ----------------

function chunkMentions(ids, template, limit = 1900) {
  const msgs = [];
  let batch = [];
  const render = (b) => template.replace('{mentions}', b.map((id) => `<@${id}>`).join(' '));
  for (const id of ids) {
    if (render([...batch, id]).length > limit && batch.length) {
      msgs.push({ text: render(batch), ids: batch });
      batch = [];
    }
    batch.push(id);
  }
  if (batch.length) msgs.push({ text: render(batch), ids: batch });
  return msgs;
}

/** Tag everyone who has not posted today's status (and is not on leave). */
export async function runReminder(ctx, { dryRun = false } = {}) {
  const { config, discord } = ctx;
  const { team } = config;
  const today = statusDay(Date.now(), config.timezone, team.day_starts_at_hour || 0);
  const { report, raw } = await computeDailyStatus(ctx, { from: today, to: today });
  const day = raw.days[0];
  if (!day) return { date: today, skipped: report.non_working_days?.[0]?.reason || 'not a working day', tagged: [] };
  const pending = day.not_posted_yet;
  if (!pending.length) return { date: today, tagged: [], note: 'Everyone has posted (or is on leave).' };

  const template = team.reminder.message.includes('{mentions}') ? team.reminder.message : `{mentions} ${team.reminder.message}`;
  const chunks = chunkMentions(pending.map((p) => p.id), template);
  if (!dryRun) {
    for (const c of chunks) await discord.sendWithMentions(raw.statusSrc.id, c.text, c.ids);
  }
  return { date: today, dry_run: dryRun || undefined, channel: `#${raw.statusSrc.name}`, tagged: pending.map((p) => p.name), on_leave: day.on_leave.map((p) => p.name), messages: chunks.map((c) => c.text) };
}

/** In-process daily scheduler: fires every day at team.reminder.time in the server timezone. */
export function startReminderScheduler(ctx, log = console.error) {
  const { config } = ctx;
  const [hh, mm] = config.team.reminder.time.split(':').map(Number);
  const tz = config.timezone;

  const nextFire = () => {
    const now = Date.now();
    let day = localDay(now, tz);
    for (let i = 0; i < 3; i++) {
      const [y, m, d] = day.split('-').map(Number);
      const t = zonedToUtc(y, m, d, tz, hh, mm);
      if (t > now + 1000) return t;
      day = addDays(day, 1);
    }
    return now + 86400e3;
  };

  const schedule = () => {
    const at = nextFire();
    log(`[reminder] next run ${new Date(at).toISOString()} (${config.team.reminder.time} ${tz})`);
    setTimeout(async () => {
      try {
        const r = await runReminder(ctx);
        log(`[reminder] ${r.date}: ${r.skipped ? `skipped (${r.skipped})` : r.tagged.length ? `tagged ${r.tagged.join(', ')}` : 'nobody to tag'}`);
      } catch (e) {
        log(`[reminder] failed: ${e.message}`);
      }
      schedule();
    }, at - Date.now());
  };
  schedule();
}
