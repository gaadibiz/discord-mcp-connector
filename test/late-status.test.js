import { test } from 'node:test';
import assert from 'node:assert/strict';
import { creditedDays } from '../src/team.js';

const POSTED = '2026-12-23'; // posted on Wed
const credit = (content, backfill = 3) => creditedDays({ content }, POSTED, backfill);

test('normal status counts for the day it was posted', () => {
  assert.deepEqual(credit('Worked on Banquet API\nFixed login bug'), ['2026-12-23']);
  assert.deepEqual(credit("Today's update:\n- payments"), ['2026-12-23']);
});

test('late status counts for the day it is about', () => {
  assert.deepEqual(credit("Yesterday's update:\n- payments"), ['2026-12-22']);
  assert.deepEqual(credit('kal ka task:\n- payments'), ['2026-12-22']);
  assert.deepEqual(credit('Status 21 Dec\n- payments'), ['2026-12-21']);
  assert.deepEqual(credit('Update for 21/12\n- payments'), ['2026-12-21']);
});

test('several days in one post', () => {
  assert.deepEqual(credit('21-22 Dec update\n- payments'), ['2026-12-21', '2026-12-22']);
  assert.deepEqual(credit('Status of 20, 21 and 22 December'), ['2026-12-20', '2026-12-21', '2026-12-22']);
});

test('ignored dates', () => {
  assert.deepEqual(credit('Worked on X\nDeadline is 30 Dec, reported on 21 Dec'), ['2026-12-23']); // not in header
  assert.deepEqual(credit('Status 10 Dec'), ['2026-12-23']); // older than backfill_days
  assert.deepEqual(credit('Tomorrow plan: deploy'), ['2026-12-23']); // future
  assert.deepEqual(credit("Yesterday's update", 0), ['2026-12-23']); // backfill disabled
});
