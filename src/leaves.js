// Extract leave days from free-text messages like:
//   "On leave today" | "Leave tomorrow" | "kal chutti" | "Leave on 24 Dec"
//   "Leave from 24/12/2026 to 27/12/2026" | "24-27 Dec leave" | "Dec 24 to Jan 2"
//   "@Rahul is on sick leave for 3 days from 24 Dec" | "half day leave on Monday"
import { localDay, formatLocal } from './time.js';
import { authorName, messageLink } from './format.js';

const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const ORD = '(?:st|nd|rd|th)?';
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const LEAVE_WORDS = /\b(leaves?|off|sick|absent|vacation|chh?utti|holiday|not available|unavailable|not be available|out of station|pto)\b/i;
const CANCEL_WORDS = /\b(cancel+(?:ed|led)?|revoke[ds]?|withdraw[ns]?|not taking)\b/i;
const HALF_DAY = /\b(half[\s-]?day|1\/2 day|first half|second half)\b/i;
const RANGE_GLUE = /^\s*(?:-|–|—|to|till|until|through|thru|upto|up to|se|and till)\s*$/i;

export function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

export function weekdayOf(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function ymd(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCDate() !== d) return null; // e.g. 31 Feb
  return dt.toISOString().slice(0, 10);
}

function dayDiff(a, b) {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400e3);
}

/** Pick the year closest to the message date when none was written. */
function withYear(m, d, y, refDay) {
  if (y) return ymd(y < 100 ? 2000 + y : y, m, d);
  const refYear = Number(refDay.slice(0, 4));
  let best = null;
  for (const yr of [refYear - 1, refYear, refYear + 1]) {
    const c = ymd(yr, m, d);
    if (c && (best === null || Math.abs(dayDiff(c, refDay)) < Math.abs(dayDiff(best, refDay)))) best = c;
  }
  return best;
}

/** Find date mentions in text. Returns tokens sorted by position: { start, end, day, endDay?, explicitYear } */
export function findDates(text, refDay, { kalMeans = 'tomorrow' } = {}) {
  let s = ` ${text.toLowerCase().replace(/[*_`~|]/g, ' ')} `;
  const tokens = [];
  const take = (re, fn) => {
    s = s.replace(re, (...args) => {
      const match = args[0];
      const offset = args[args.length - 2];
      const tok = fn(args.slice(1, -2));
      if (tok) tokens.push({ start: offset, end: offset + match.length, ...tok });
      return tok ? ' '.repeat(match.length) : match; // mask so later patterns don't re-match
    });
  };

  // 2026-12-24
  take(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, ([y, m, d]) => {
    const day = ymd(+y, +m, +d);
    return day && { day, explicitYear: true };
  });
  // 24-27 Dec / 24th to 27th December 2026
  take(new RegExp(`\\b(\\d{1,2})${ORD}\\s*(?:-|–|to|till|until|se)\\s*(\\d{1,2})${ORD}\\s+(?:of\\s+)?${MONTH}\\b\\.?(?:,?\\s*(\\d{4}))?`, 'g'), ([d1, d2, mon, y]) => {
    const m = MONTHS[mon.slice(0, 3)];
    const day = withYear(m, +d1, y && +y, refDay);
    const endDay = withYear(m, +d2, y && +y, refDay);
    return day && endDay && { day, endDay, explicitYear: Boolean(y) };
  });
  // 22 and 23 December / 10th, 11th & 12th Dec
  take(new RegExp(`\\b(\\d{1,2})${ORD}((?:\\s*(?:,|and|&|aur)\\s*\\d{1,2}${ORD})+)\\s+(?:of\\s+)?${MONTH}\\b\\.?(?:,?\\s*(\\d{4}))?`, 'g'), ([d1, rest, mon, y]) => {
    const m = MONTHS[mon.slice(0, 3)];
    const nums = [d1, ...rest.match(/\d{1,2}/g)].map(Number);
    const list = nums.map((d) => withYear(m, d, y && +y, refDay)).filter(Boolean);
    return list.length && { day: list[0], days: list, explicitYear: Boolean(y) };
  });
  // 24 Dec / 24th of December, 2026
  take(new RegExp(`\\b(\\d{1,2})${ORD}\\s*(?:of\\s+)?${MONTH}\\b\\.?(?:,?\\s*(\\d{4}))?`, 'g'), ([d, mon, y]) => {
    const day = withYear(MONTHS[mon.slice(0, 3)], +d, y && +y, refDay);
    return day && { day, explicitYear: Boolean(y) };
  });
  // Dec 24 / December 24th, 2026
  take(new RegExp(`\\b${MONTH}\\b\\.?\\s*(\\d{1,2})${ORD}\\b(?:,?\\s*(\\d{4}))?`, 'g'), ([mon, d, y]) => {
    const day = withYear(MONTHS[mon.slice(0, 3)], +d, y && +y, refDay);
    return day && { day, explicitYear: Boolean(y) };
  });
  // 24/12/2026, 24.12.26, 24-12, 24/12  (Indian day/month order)
  take(/\b(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?\b(?!\s*(?:days?|din|hrs?|hours?|pm|am))/g, ([d, m, y]) => {
    const day = withYear(+m, +d, y && +y, refDay);
    return day && { day, explicitYear: Boolean(y) };
  });
  // relative words
  // "kal" means both yesterday and tomorrow in Hindi: leaves look ahead, status updates look back.
  take(/\b(day before yesterday|day after tomorrow|parso|parson|yesterday|yday|today|aaj|tomorrow|tmrw|tmr|kal)\b/g, ([w]) => {
    const kal = kalMeans === 'yesterday' ? -1 : 1;
    const shift = { 'day before yesterday': -2, 'day after tomorrow': 2, parso: 2 * kal, parson: 2 * kal, yesterday: -1, yday: -1, today: 0, aaj: 0, kal }[w] ?? 1;
    return { day: addDays(refDay, shift), explicitYear: true };
  });
  // "on monday" -> next such weekday (today counts)
  take(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g, ([w]) => {
    const target = WEEKDAYS.indexOf(w);
    // leaves: the coming such weekday; status updates (looking back): the most recent one
    const shift = kalMeans === 'yesterday' ? -((weekdayOf(refDay) - target + 7) % 7) : (target - weekdayOf(refDay) + 7) % 7;
    return { day: addDays(refDay, shift), explicitYear: true };
  });

  tokens.sort((a, b) => a.start - b.start);
  return { tokens, masked: s };
}

/** All days mentioned in a text (single dates, lists, ranges, "for N days"), sorted. */
export function daysMentioned(text, refDay, opts = {}) {
  const { tokens, masked } = findDates(text, refDay, opts);
  const days = new Set();
  const addRange = (a, b, explicitYearOnEnd) => {
    let end = b;
    if (dayDiff(end, a) < 0 && !explicitYearOnEnd) end = addDays(end, 365); // "28 Dec to 3 Jan"
    if (dayDiff(end, a) < 0) [a, end] = [end, a];
    const n = Math.min(dayDiff(end, a), 62);
    for (let i = 0; i <= n; i++) days.add(addDays(a, i));
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.endDay) { addRange(t.day, t.endDay, t.explicitYear); continue; }
    if (t.days) { t.days.forEach((d) => days.add(d)); continue; }
    const next = tokens[i + 1];
    if (next && !next.endDay && RANGE_GLUE.test(masked.slice(t.end, next.start))) {
      addRange(t.day, next.day, next.explicitYear);
      i++;
      continue;
    }
    days.add(t.day);
  }

  // "for 3 days from 24 Dec"
  const forN = text.toLowerCase().match(/(?<![\d.])(\d{1,2})\s*(?:days?|din)\b/);
  if (forN && days.size === 1 && +forN[1] > 1) addRange([...days][0], addDays([...days][0], +forN[1] - 1), true);
  return [...days].sort();
}

/** Turn a message into leave days. Returns null if it is not a leave. */
export function parseLeaveText(text, refDay) {
  if (!text || CANCEL_WORDS.test(text)) return null;
  const days = daysMentioned(text, refDay);
  if (!days.length && !LEAVE_WORDS.test(text)) return null;
  if (!days.length) days.push(refDay); // "I'm on leave" with no date = the day it was posted
  return { days, half_day: HALF_DAY.test(text) };
}

/**
 * Parse leave messages from the leaves channel.
 * Leave is assigned to the @mentioned people if any (e.g. HR posting for someone), else to the author.
 */
export function extractLeaves(messages, { tz, guildId }) {
  const leaves = [];
  const ignored = [];
  for (const m of messages) {
    if (m.author?.bot || m.webhook_id) continue;
    if (m.type !== 0) { continue; } // replies (type 19) are usually "approved"/"ok" from managers
    const text = m.content || '';
    const ms = Date.parse(m.timestamp);
    const parsed = parseLeaveText(text, localDay(ms, tz));
    const link = messageLink(guildId, m.channel_id, m.id);
    if (!parsed) {
      if (text.trim()) ignored.push({ by: authorName(m), text: text.slice(0, 160), link });
      continue;
    }
    const mentioned = (m.mentions || []).filter((u) => !u.bot && u.id !== m.author.id);
    const people = mentioned.length ? mentioned : [m.author];
    for (const u of people) {
      leaves.push({
        user_id: u.id,
        user: u.global_name || u.username,
        days: parsed.days,
        from: parsed.days[0],
        to: parsed.days[parsed.days.length - 1],
        half_day: parsed.half_day || undefined,
        posted_by: mentioned.length ? authorName(m) : undefined,
        posted_at: formatLocal(ms, tz),
        text: text.slice(0, 300),
        link,
      });
    }
  }
  return { leaves, ignored };
}
