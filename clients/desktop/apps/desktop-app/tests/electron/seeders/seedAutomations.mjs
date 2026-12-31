import path from 'node:path';
import { writeJson, writeJsonl } from './fsHelpers.mjs';

export function seedAutomations(options) {
  const {
    userDataDir,
    activities = [],
    recentRuns = [],
    archivedRunsByActivity = {},
    updatedAt,
  } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedAutomations requires userDataDir');
  }
  if (!Array.isArray(activities)) {
    throw new Error('seedAutomations requires an activities array');
  }

  const file = {
    version: 1,
    updatedAt: updatedAt ?? new Date().toISOString(),
    activities,
    recentRuns,
  };

  const filePath = path.join(userDataDir, 'automations.json');
  writeJson(filePath, file);
  const archiveFilePaths = {};
  for (const [activityId, runs] of Object.entries(archivedRunsByActivity)) {
    if (!/^[A-Za-z0-9_-]+$/.test(activityId)) {
      throw new Error(`Invalid automation archive activity id: ${activityId}`);
    }
    if (!Array.isArray(runs)) {
      throw new Error(`Archive runs for ${activityId} must be an array`);
    }
    const archiveFilePath = path.join(
      userDataDir,
      'automation-runs',
      `${activityId}.jsonl`,
    );
    writeJsonl(archiveFilePath, runs);
    archiveFilePaths[activityId] = archiveFilePath;
  }
  return { filePath, file, archiveFilePaths };
}
