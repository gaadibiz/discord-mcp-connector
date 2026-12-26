import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLeaveText } from '../src/leaves.js';

const REF = '2026-12-22'; // Tuesday
const days = (t) => parseLeaveText(t, REF)?.days;

test('single day formats', () => {
  assert.deepEqual(days('On leave today'), ['2026-12-22']);
  assert.deepEqual(days('Leave tomorrow'), ['2026-12-23']);
  assert.deepEqual(days('kal chutti hai'), ['2026-12-23']);
  assert.deepEqual(days('Leave on 24 Dec'), ['2026-12-24']);
  assert.deepEqual(days('leave on 24th December 2026'), ['2026-12-24']);
  assert.deepEqual(days('Leave on Dec 24'), ['2026-12-24']);
  assert.deepEqual(days('Leave 24/12/2026'), ['2026-12-24']);
  assert.deepEqual(days('leave on friday'), ['2026-12-25']);
  assert.deepEqual(days('Sick leave'), ['2026-12-22']);
});

test('ranges', () => {
  assert.deepEqual(days('Leave from 24/12/2026 to 26/12/2026'), ['2026-12-24', '2026-12-25', '2026-12-26']);
  assert.deepEqual(days('24-26 Dec leave'), ['2026-12-24', '2026-12-25', '2026-12-26']);
  assert.deepEqual(days('Leave 24th to 26th December'), ['2026-12-24', '2026-12-25', '2026-12-26']);
  assert.deepEqual(days('leave 30 Dec to 2 Jan'), ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  assert.deepEqual(days('leave for 3 days from 24 Dec'), ['2026-12-24', '2026-12-25', '2026-12-26']);
  assert.deepEqual(days('24 dec se 25 dec tak chutti'), ['2026-12-24', '2026-12-25']);
});

test('not leaves', () => {
  assert.equal(parseLeaveText('Leave cancelled for 24 Dec', REF), null);
  assert.equal(parseLeaveText('good morning team', REF), null);
  assert.equal(parseLeaveText('Half day leave today', REF).half_day, true);
  assert.deepEqual(days('leave for 1.5 days today'), ['2026-12-22']);
});

test('real examples from a team leaves channel', () => {
  const at = (t, ref) => parseLeaveText(t, ref)?.days;
  assert.deepEqual(at("@everyone I'm not available on 22 and 23 December I'm going out of station for some work.", '2026-12-20'), ['2026-12-22', '2026-12-23']);
  assert.deepEqual(at('hii team @everyone i am on leave tomorrow 22 december', '2026-12-21'), ['2026-12-22']);
  assert.deepEqual(at('@everyone I’m unavailable today due to hawan pooja.', '2026-12-18'), ['2026-12-18']);
  assert.deepEqual(at("Hello @everyone I will be unavailable on 10th and 11th December due to my cousin's wedding.", '2026-12-05'), ['2026-12-10', '2026-12-11']);
  assert.deepEqual(at('Leave on 22, 23 & 24 Dec', '2026-12-20'), ['2026-12-22', '2026-12-23', '2026-12-24']);
});
