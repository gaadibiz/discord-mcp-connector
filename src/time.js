// Timezone-aware date helpers + Discord snowflake conversion. No external deps.

const DISCORD_EPOCH = 1420070400000n;

export function snowflakeFromMs(ms) {
  const v = BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH;
  return (v < 0n ? 0n : v << 22n).toString();
}

export function msFromSnowflake(id) {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

export function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Offset (ms) of `tz` from UTC at instant `ms`. Positive east of UTC. */
function tzOffsetMs(ms, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** UTC ms of wall-clock time y-m-d h:mi:s in `tz`. Month is 1-based; overflow (d+1) is normalised. */
export function zonedToUtc(y, m, d, tz, h = 0, mi = 0, s = 0) {
  const guess = Date.UTC(y, m - 1, d, h, mi, s);
  const off1 = tzOffsetMs(guess, tz);
  let t = guess - off1;
  const off2 = tzOffsetMs(t, tz);
  if (off2 !== off1) t = guess - off2;
  return t;
}

/** "YYYY-MM-DD HH:mm" in tz */
export function formatLocal(ms, tz) {
  return new Date(ms).toLocaleString('sv-SE', { timeZone: tz, hour12: false }).slice(0, 16);
}

export function localDay(ms, tz) {
  return formatLocal(ms, tz).slice(0, 10);
}

function todayYmd(tz) {
  const [y, m, d] = localDay(Date.now(), tz).split('-').map(Number);
  return { y, m, d };
}

const DATE_ONLY = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const LOCAL_DATETIME = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Parse a user/AI supplied point in time.
 * Returns { ms, dateOnly, ymd? } or throws.
 */
export function parsePoint(input, tz) {
  const raw = String(input).trim();
  const s = raw.toLowerCase();
  if (s === 'now') return { ms: Date.now(), dateOnly: false };
  if (s === 'today' || s === 'yesterday' || s === 'tomorrow') {
    const t = todayYmd(tz);
    const shift = s === 'yesterday' ? -1 : s === 'tomorrow' ? 1 : 0;
    const ms = zonedToUtc(t.y, t.m, t.d + shift, tz);
    const [y, m, d] = localDay(ms + 12 * 3600e3, tz).split('-').map(Number);
    return { ms, dateOnly: true, ymd: { y, m, d } };
  }
  let mt = raw.match(DATE_ONLY);
  if (mt) {
    const [y, m, d] = [+mt[1], +mt[2], +mt[3]];
    return { ms: zonedToUtc(y, m, d, tz), dateOnly: true, ymd: { y, m, d } };
  }
  mt = raw.match(LOCAL_DATETIME);
  if (mt) {
    return { ms: zonedToUtc(+mt[1], +mt[2], +mt[3], tz, +mt[4], +mt[5], +(mt[6] || 0)), dateOnly: false };
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new Error(`Could not parse date "${raw}". Use YYYY-MM-DD, "today", "yesterday", or ISO-8601.`);
  }
  return { ms, dateOnly: false };
}

function endOfDay(point, tz) {
  const { y, m, d } = point.ymd;
  return zonedToUtc(y, m, d + 1, tz);
}

/**
 * Resolve { date, from, to, days_back } into a [startMs, endMs) range.
 * defaultDaysBack is used when nothing is given.
 */
export function resolveRange({ date, from, to, days_back } = {}, tz, defaultDaysBack = 1) {
  const now = Date.now();
  if (date) {
    const p = parsePoint(date, tz);
    if (!p.dateOnly) throw new Error('`date` must be a day (YYYY-MM-DD, today, yesterday). Use from/to for exact times.');
    return finish(p.ms, endOfDay(p, tz));
  }
  if (from || to) {
    let start;
    let end;
    if (from) start = parsePoint(from, tz).ms;
    if (to) {
      const p = parsePoint(to, tz);
      end = p.dateOnly ? endOfDay(p, tz) : p.ms;
    } else end = now;
    if (start === undefined) start = end - defaultDaysBack * 86400e3;
    return finish(start, end);
  }
  const n = days_back || defaultDaysBack;
  const t = todayYmd(tz);
  return finish(zonedToUtc(t.y, t.m, t.d - (n - 1), tz), now);

  function finish(startMs, endMs) {
    if (endMs <= startMs) throw new Error('Time range is empty: `to` must be after `from`.');
    return {
      startMs,
      endMs,
      label: { from: formatLocal(startMs, tz), to: formatLocal(endMs, tz), timezone: tz },
    };
  }
}
