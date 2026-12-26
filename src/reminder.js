#!/usr/bin/env node
// Run the daily-status reminder ONCE (for cron jobs / Coolify scheduled tasks / testing).
//   node src/reminder.js --dry-run   -> only prints who would be tagged, posts nothing
//   node src/reminder.js             -> tags everyone who has not posted today (and is not on leave)
import { loadConfig } from './config.js';
import { createDiscordContext } from './server.js';
import { runReminder } from './team.js';

const dryRun = process.argv.includes('--dry-run');

try {
  const ctx = createDiscordContext(loadConfig());
  const result = await runReminder(ctx, { dryRun });
  console.error(JSON.stringify(result, null, 2));
} catch (e) {
  console.error(`Reminder failed: ${e.message}`);
  process.exit(1);
}
