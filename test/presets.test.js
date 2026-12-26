import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS, applyPreset } from '../src/presets.js';
import { buildClassifier, buildGrouping, analyzeNotifications } from '../src/analyze.js';

const TZ = 'Asia/Kolkata';
let n = 0;
const msg = (content, embeds = [], minutesFromStart = n++) => ({
  id: String(1000 + n), channel_id: '1', type: 0, author: { id: '9', username: 'Captain Hook', bot: true },
  timestamp: new Date(Date.UTC(2026, 11, 20, 0, 0) + minutesFromStart * 60000).toISOString(), content, embeds,
});
const run = (presetName, messages) => {
  const cfg = applyPreset('x', { preset: presetName });
  const only = (cfg.only_matching || []).map((p) => new RegExp(p, 'i'));
  const text = (m) => [m.content, ...m.embeds.map((e) => `${e.title}\n${(e.fields || []).map((f) => `${f.name}: ${f.value}`).join('\n')}`)].join('\n');
  const relevant = messages.filter((m) => !only.length || only.some((re) => re.test(text(m))));
  return analyzeNotifications(relevant, {
    classify: buildClassifier({ success: cfg.success_patterns, failure: cfg.failure_patterns }),
    tz: TZ, guildId: 'g', grouping: buildGrouping(cfg), trackDowntime: Boolean(cfg.track_downtime),
  });
};

const coolify = (title, name, project = 'Banquet_Chaselead_Talkvit') => msg('', [{
  title, color: title.includes('✅') ? 0x57f287 : 0xed4245,
  fields: [{ name: 'Project', value: project }, { name: 'Environment', value: 'production' }, { name: 'Name', value: name }, { name: 'Deployment logs', value: '[Link](https://x)' }],
  footer: { text: 'Coolify v4.7.13' },
}]);

test('coolify preset', () => {
  const r = run('coolify', [
    coolify('✅ New version successfully deployed', 'ChaseLead API'),
    coolify('✅ New version successfully deployed', 'Banquet API'),
    coolify('❌ Deployment failed', 'Talkvit API'),
    msg('', [{ title: 'Container stopped', fields: [{ name: 'Name', value: 'redis' }] }]),
  ]);
  assert.deepEqual([r.totals.success, r.totals.failure, r.totals.total], [2, 1, 3]);
  assert.equal(r.by_subject['Talkvit API'].failure, 1);
  assert.equal(r.by_project.Banquet_Chaselead_Talkvit.total, 3);
  assert.equal(r.by_environment.production.total, 3);
});

test('databasus backup + health presets', () => {
  const all = [
    msg('✅ Backup completed for database "Banquet Prod DB" (workspace "Banquet_DB")\n\nBackup completed successfully in 9m 2s.\nCompressed backup size: 1.85 GB'),
    msg('❌ Backup failed for database "Crossroad B2B" (workspace "red_DB")\n\nError: connection refused'),
    msg('❌ [Talkvit Prod DB] DB is unavailable\n\n❌ [Talkvit Prod DB] DB is currently unavailable', [], 60),
    msg('✅ [Talkvit Prod DB] DB is online\n\n✅ [Talkvit Prod DB] DB is back online', [], 60 + 525),
  ];
  const b = run('databasus', all);
  assert.deepEqual([b.totals.success, b.totals.failure, b.totals.total], [1, 1, 2]);
  assert.equal(b.by_subject['Crossroad B2B'].failure, 1);
  assert.equal(b.by_workspace.Banquet_DB.success, 1);

  const h = run('databasus-health', all);
  assert.deepEqual([h.totals.success, h.totals.failure], [1, 1]);
  assert.equal(h.downtime.incidents[0].subject, 'Talkvit Prod DB');
  assert.equal(h.downtime.incidents[0].duration, '8h 45m');
});

test('all presets are valid', () => {
  for (const name of Object.keys(PRESETS)) assert.ok(applyPreset('x', { preset: name }).type);
  assert.throws(() => applyPreset('x', { preset: 'nope' }));
});
