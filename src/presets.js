// Ready-made settings for common notification bots, so users write {"preset": "coolify"}
// instead of regexes. Any key set in sources.json overrides the preset.

export const PRESETS = {
  // Coolify (https://coolify.io) Discord notifications:
  //   embed title "✅ New version successfully deployed" / "❌ Deployment failed"
  //   fields: Project, Environment, Name, Deployment logs, Time ; footer "Coolify v4.x"
  coolify: {
    type: 'notifications',
    description: 'Coolify deployment notifications (success / failure per application)',
    only_matching: ['deploy'],
    subject_fields: ['name', 'application', 'service'],
    breakdowns: { project: { field: 'project' }, environment: { field: 'environment' } },
  },

  // Databasus (formerly Postgresus) backup notifications, plain text:
  //   ✅ Backup completed for database "Banquet Prod DB" (workspace "Banquet_DB")
  //   Backup completed successfully in 9m 2s. Compressed backup size: 1.85 GB
  databasus: {
    type: 'notifications',
    description: 'Databasus database backup notifications (success / failure per database)',
    only_matching: ['backup'],
    subject_patterns: ['database\\s+["“]([^"”]+)["”]'],
    breakdowns: { workspace: { pattern: 'workspace\\s+["“]([^"”]+)["”]' } },
  },

  // Databasus availability checks in the same channel:
  //   ❌ [Talkvit Prod DB] DB is unavailable   /   ✅ [Talkvit Prod DB] DB is online
  'databasus-health': {
    type: 'notifications',
    description: 'Databasus database availability (DB went down / came back online), with downtime',
    only_matching: ['\\bDB is\\b', '\\b(unavailable|back online)\\b'],
    subject_patterns: ['\\[([^\\]]+)\\]'],
    failure_patterns: ['unavailable', '\\boffline\\b', '\\bdown\\b', 'unreachable', '❌'],
    success_patterns: ['\\bonline\\b', '\\bavailable\\b', '\\brecovered\\b', '✅'],
    track_downtime: true,
  },

  // GitHub webhook / Actions notifications: embed titles like "[owner/repo] ..."
  'github-actions': {
    type: 'notifications',
    description: 'GitHub Actions / CI notifications',
    subject_patterns: ['\\[([\\w.-]+/[\\w.-]+)'],
  },

  // Uptime monitors (Uptime Kuma, Better Stack...): "🔴 Down" / "🟢 Up"
  uptime: {
    type: 'notifications',
    description: 'Uptime monitor alerts (down / up), with downtime',
    subject_patterns: ['\\[([^\\]]+)\\]', 'monitor[:\\s]+["“]?([^"”\\n]+)'],
    failure_patterns: ['\\bdown\\b', '🔴', 'offline', 'unreachable', '❌'],
    success_patterns: ['\\bup\\b', '🟢', 'online', 'recovered', '✅'],
    track_downtime: true,
  },

  // Anything else: default success/failure keywords + embed colours.
  generic: { type: 'notifications' },

  tasks: { type: 'tasks', description: 'Daily status / task updates posted by team members' },
  leaves: { type: 'leaves', description: 'Leave announcements (single day or date range)' },
};

export function applyPreset(alias, entry) {
  if (!entry.preset) return entry;
  const preset = PRESETS[entry.preset];
  if (!preset) {
    throw new Error(`Source "${alias}": unknown preset "${entry.preset}". Available: ${Object.keys(PRESETS).join(', ')}`);
  }
  return { ...preset, ...entry };
}
