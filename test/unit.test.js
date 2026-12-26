import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRange, snowflakeFromMs, msFromSnowflake, formatLocal, zonedToUtc } from '../src/time.js';
import { buildClassifier } from '../src/analyze.js';
import { userMatcher } from '../src/format.js';

test('snowflake round-trip', () => {
  const ms = Date.UTC(2026, 11, 19, 10, 0, 0);
  assert.equal(msFromSnowflake(snowflakeFromMs(ms)), ms);
});

test('day range in Asia/Kolkata', () => {
  const r = resolveRange({ date: '2026-12-19' }, 'Asia/Kolkata');
  assert.equal(new Date(r.startMs).toISOString(), '2026-12-18T18:30:00.000Z');
  assert.equal(new Date(r.endMs).toISOString(), '2026-12-19T18:30:00.000Z');
});

test('to=date means end of that day; DST zone works', () => {
  const r = resolveRange({ from: '2026-03-07', to: '2026-03-08' }, 'America/New_York');
  assert.equal(formatLocal(r.startMs, 'America/New_York'), '2026-03-07 00:00');
  assert.equal(formatLocal(r.endMs, 'America/New_York'), '2026-03-09 00:00');
  assert.equal(r.endMs - r.startMs, 47 * 3600e3); // DST spring-forward day is 23h
});

test('local datetime parsing', () => {
  const r = resolveRange({ from: '2026-12-19 09:30', to: '2026-12-19 18:00' }, 'Asia/Kolkata');
  assert.equal(r.startMs, zonedToUtc(2026, 12, 19, 'Asia/Kolkata', 9, 30));
});

test('classifier', () => {
  const c = buildClassifier();
  const msg = (content, embeds = []) => ({ content, embeds });
  assert.equal(c(msg('✅ Deployment to production succeeded')), 'success');
  assert.equal(c(msg('Deployment FAILED for api-service')), 'failure');
  assert.equal(c(msg('Build completed with 0 errors')), 'success');
  assert.equal(c(msg('', [{ title: 'Backup job', color: 0xed4245 }])), 'failure');
  assert.equal(c(msg('', [{ title: 'Backup job', color: 0x57f287 }])), 'success');
  assert.equal(c(msg('Deployment started by rahul')), 'in_progress');
  assert.equal(c(msg('', [{ title: 'Workflow cancelled' }])), 'cancelled');
  assert.equal(c(msg('hello')), 'unknown');
});

test('user matcher', () => {
  const m = { author: { id: '123456789012345678', username: 'rahul.dev', global_name: 'Rahul Sharma' } };
  assert.ok(userMatcher('rahul')(m));
  assert.ok(userMatcher('<@123456789012345678>')(m));
  assert.ok(userMatcher('sharma')(m));
  assert.ok(!userMatcher('amit')(m));
});
