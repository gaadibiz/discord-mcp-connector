// Classify bot notifications (deployments, backups, CI, cron jobs...) into success / failure / etc.
import { messageText, authorName, messageLink } from './format.js';
import { formatLocal, localDay } from './time.js';

export const DEFAULT_PATTERNS = {
  failure: [
    '\\bfail(ed|ure|ing|s)?\\b', '\\berror(ed|s)?\\b', '\\bcrash(ed)?\\b', '\\bunsuccessful\\b',
    '\\brolled? ?back\\b', '\\brollback\\b', '\\btimed? ?out\\b', '\\bbroken\\b', '\\babort(ed)?\\b',
    '\\bunhealthy\\b', '\\bexception\\b', '❌', '🔴', '🚨', '⛔', ':x:', ':red_circle:',
  ],
  cancelled: ['\\bcancel(l)?ed\\b', '\\bskipped\\b', '\\bstopped\\b', '⚪', '⏹'],
  success: [
    '\\bsuccess(ful|fully)?\\b', '\\bsucceeded\\b', '\\bcompleted?\\b', '\\bpassed\\b', '\\bdeployed\\b',
    '\\bfinished\\b', '\\bdone\\b', '\\bhealthy\\b', '✅', '🟢', '✔', ':white_check_mark:', ':green_circle:',
  ],
  in_progress: [
    '\\bstart(ed|ing)\\b', '\\bin progress\\b', '\\brunning\\b', '\\bqueued\\b', '\\bpending\\b',
    '\\btriggered\\b', '\\bbuilding\\b', '\\bdeploying\\b', '\\binitiated\\b', '🟡', '⏳', '🚀',
  ],
};

// Phrases that contain "error"/"fail" words but mean success.
const NEGATED_FAILURE = /\b(0|no|zero|without)\s+(errors?|failures?|failed)\b/gi;

function compile(list) {
  return (list || []).map((p) => {
    try {
      return new RegExp(p, 'i');
    } catch {
      return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
  });
}

function colorStatus(color) {
  if (color === undefined || color === null) return null;
  const r = (color >> 16) & 255;
  const g = (color >> 8) & 255;
  const b = color & 255;
  if (r >= 150 && g < 110 && b < 110) return 'failure';
  if (g >= 140 && r < 130 && b < 160) return 'success';
  if (r >= 200 && g >= 140 && b < 90) return 'in_progress'; // yellow/orange
  return null;
}

export function buildClassifier(custom = {}) {
  const pats = {};
  for (const k of Object.keys(DEFAULT_PATTERNS)) {
    const extra = custom[k];
    // custom patterns given for a status REPLACE the defaults for that status
    pats[k] = compile(extra && extra.length ? extra : DEFAULT_PATTERNS[k]);
  }
  const order = ['failure', 'cancelled', 'success', 'in_progress'];

  return function classify(m) {
    const text = messageText(m).replace(NEGATED_FAILURE, ' ');
    // Embed title is usually the most decisive part, check it first.
    const titles = (m.embeds || []).map((e) => e.title).filter(Boolean).join('\n').replace(NEGATED_FAILURE, ' ');
    for (const scope of [titles, text]) {
      if (!scope) continue;
      for (const status of order) {
        if (pats[status].some((re) => re.test(scope))) return status;
      }
    }
    for (const e of m.embeds || []) {
      const c = colorStatus(e.color);
      if (c) return c;
    }
    return 'unknown';
  };
}

function summarize(m, n = 240) {
  const t = messageText(m).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function normField(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
}

/** Value extractor: from an embed field (by name, in priority order) or a regex capture group. */
function valueExtractor({ fields = [], patterns = [] }) {
  const wanted = fields.map(normField);
  const pats = compile(patterns);
  return (m) => {
    for (const name of wanted) {
      for (const e of m.embeds || []) {
        const f = (e.fields || []).find((x) => normField(x.name) === name);
        const v = f && String(f.value).replace(/[`*_~]/g, '').trim();
        if (v) return v.slice(0, 80);
      }
    }
    const text = messageText(m);
    for (const re of pats) {
      const mt = text.match(re);
      if (mt?.[1]) return mt[1].replace(/[`*_~.,:;]+$/g, '').trim().slice(0, 80);
    }
    return null;
  };
}

/**
 * From a source config build:
 *   subjectOf(m)  -> what the notification is about (application / database name)
 *   breakdowns    -> extra groupings, e.g. { project: fn, environment: fn }
 */
export function buildGrouping(cfg = {}) {
  const hasSubject = cfg.subject_fields?.length || cfg.subject_patterns?.length;
  const subjectOf = hasSubject ? valueExtractor({ fields: cfg.subject_fields, patterns: cfg.subject_patterns }) : null;
  const breakdowns = Object.entries(cfg.breakdowns || {}).map(([label, def]) => [
    label,
    valueExtractor({ fields: def.field ? [def.field] : def.fields, patterns: def.pattern ? [def.pattern] : def.patterns }),
  ]);
  return { subjectOf, breakdowns };
}

/** A message carrying several notification embeds is counted once per embed. */
export function explodeEmbeds(messages) {
  const out = [];
  for (const m of messages) {
    const cards = (m.embeds || []).filter((e) => e.title || e.description);
    if (cards.length > 1) cards.forEach((e) => out.push({ ...m, content: '', embeds: [e] }));
    else out.push(m);
  }
  return out;
}

function fmtDuration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h}h ${min % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function analyzeNotifications(messages, { classify, tz, guildId, includeItems = 'failures', maxItems = 100, grouping = {}, trackDowntime = false }) {
  const { subjectOf = null, breakdowns = [] } = grouping;
  const empty = () => ({ success: 0, failure: 0, cancelled: 0, in_progress: 0, unknown: 0, total: 0 });
  const totals = empty();
  const byDay = {};
  const bySender = {};
  const bySubject = {};
  const byBreakdown = Object.fromEntries(breakdowns.map(([label]) => [label, {}]));
  const items = [];
  const open = new Map(); // subject -> outage start (ms) for downtime tracking
  const incidents = [];

  for (const m of messages) {
    const status = classify(m);
    const ms = Date.parse(m.timestamp);
    const day = localDay(ms, tz);
    const sender = authorName(m);
    const subject = subjectOf ? subjectOf(m) || '(other)' : null;
    const buckets = [totals, (byDay[day] ||= empty()), (bySender[sender] ||= empty())];
    if (subject) buckets.push((bySubject[subject] ||= empty()));
    for (const [label, fn] of breakdowns) buckets.push((byBreakdown[label][fn(m) || '(other)'] ||= empty()));
    for (const bucket of buckets) {
      bucket[status]++;
      bucket.total++;
    }

    if (trackDowntime) {
      const key = subject || '(all)';
      if (status === 'failure' && !open.has(key)) open.set(key, { start: ms, link: messageLink(guildId, m.channel_id, m.id) });
      if (status === 'success' && open.has(key)) {
        const o = open.get(key);
        incidents.push({ subject: key, down_at: formatLocal(o.start, tz), back_at: formatLocal(ms, tz), duration: fmtDuration(ms - o.start), duration_min: Math.round((ms - o.start) / 60000), link: o.link });
        open.delete(key);
      }
    }

    const want = includeItems === 'all' || (includeItems === 'failures' && status === 'failure') || (includeItems === 'non_success' && status !== 'success');
    if (want && items.length < maxItems) {
      items.push({
        status,
        time: formatLocal(ms, tz),
        sender,
        subject: subject || undefined,
        summary: summarize(m),
        link: messageLink(guildId, m.channel_id, m.id),
      });
    }
  }
  const decided = totals.success + totals.failure;
  const result = {
    totals,
    success_rate: decided ? `${((totals.success / decided) * 100).toFixed(1)}%` : null,
    by_subject: subjectOf ? bySubject : undefined,
    ...Object.fromEntries(Object.entries(byBreakdown).map(([label, v]) => [`by_${label}`, v])),
    by_day: byDay,
    by_sender: bySender,
    items,
    items_truncated: items.length >= maxItems || undefined,
  };
  if (trackDowntime) {
    const minutes = {};
    for (const i of incidents) minutes[i.subject] = (minutes[i.subject] || 0) + i.duration_min;
    result.downtime = {
      incidents,
      still_down: [...open.entries()].map(([subject, o]) => ({ subject, since: formatLocal(o.start, tz), for: fmtDuration(Date.now() - o.start), link: o.link })),
      total_by_subject: Object.fromEntries(Object.entries(minutes).map(([k, v]) => [k, fmtDuration(v * 60000)])),
    };
  }
  return result;
}
