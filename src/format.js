import { formatLocal } from './time.js';

function truncate(s, n) {
  if (!s) return s;
  return s.length > n ? `${s.slice(0, n)}… [+${s.length - n} chars]` : s;
}

export function authorName(m) {
  const a = m.author || {};
  return a.global_name || a.username || 'unknown';
}

export function messageLink(guildId, channelId, messageId) {
  return `https://discord.com/channels/${guildId || '@me'}/${channelId}/${messageId}`;
}

/** Everything readable in a message (content + embeds), used for searching/classifying. */
export function messageText(m) {
  const parts = [m.content || ''];
  for (const e of m.embeds || []) {
    parts.push(e.author?.name, e.title, e.description);
    for (const f of e.fields || []) parts.push(`${f.name}: ${f.value}`);
    parts.push(e.footer?.text);
  }
  for (const c of m.components || []) collectComponentText(c, parts);
  return parts.filter(Boolean).join('\n');
}

function collectComponentText(c, parts) {
  if (c.content) parts.push(c.content); // text display components (components v2)
  if (c.label) parts.push(c.label);
  for (const child of c.components || []) collectComponentText(child, parts);
}

/** Compact, token-friendly representation of a Discord message. */
export function formatMessage(m, { guildId, tz, maxChars = 1500, channelName } = {}) {
  const out = {
    id: m.id,
    time: formatLocal(Date.parse(m.timestamp), tz),
    author: authorName(m),
    author_id: m.author?.id,
  };
  if (m.author?.bot || m.webhook_id) out.bot = true;
  if (channelName) out.channel = channelName;
  if (m.content) out.content = truncate(m.content, maxChars);
  if (m.embeds?.length) {
    out.embeds = m.embeds.map((e) => {
      const em = {};
      if (e.author?.name) em.author = e.author.name;
      if (e.title) em.title = truncate(e.title, 300);
      if (e.description) em.description = truncate(e.description, maxChars);
      if (e.fields?.length) em.fields = Object.fromEntries(e.fields.map((f) => [f.name, truncate(f.value, 500)]));
      if (e.footer?.text) em.footer = e.footer.text;
      if (e.url) em.url = e.url;
      if (e.color !== undefined && e.color !== null) em.color = `#${e.color.toString(16).padStart(6, '0')}`;
      return em;
    });
  }
  const compText = [];
  for (const c of m.components || []) collectComponentText(c, compText);
  if (compText.length) out.components_text = truncate(compText.join('\n'), maxChars);
  if (m.attachments?.length) out.attachments = m.attachments.map((a) => ({ name: a.filename, url: a.url }));
  if (m.referenced_message) out.reply_to = { id: m.referenced_message.id, author: authorName(m.referenced_message) };
  if (m.thread) out.started_thread = { id: m.thread.id, name: m.thread.name };
  if (m.edited_timestamp) out.edited = true;
  out.link = messageLink(guildId, m.channel_id, m.id);
  return out;
}

/** True when message looks like it was stripped by a missing MESSAGE_CONTENT intent. */
export function looksContentless(m) {
  return !m.content && !m.embeds?.length && !m.attachments?.length && !m.components?.length && !m.sticker_items?.length && (m.type === 0 || m.type === 19);
}

/**
 * Build a predicate for a user filter: Discord ID, <@mention>, @name, or a (partial) name.
 */
export function userMatcher(filter) {
  if (!filter) return () => true;
  let f = String(filter).trim();
  const mention = f.match(/^<@!?(\d+)>$/);
  if (mention) f = mention[1];
  f = f.replace(/^@/, '');
  if (/^\d{15,25}$/.test(f)) return (m) => m.author?.id === f;
  const needle = f.toLowerCase();
  return (m) => {
    const a = m.author || {};
    return [a.username, a.global_name].some((n) => n && n.toLowerCase().includes(needle));
  };
}
