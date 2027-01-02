import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedWatchers(options) {
  const { userDataDir, watchers = [], updatedAt } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedWatchers requires userDataDir');
  }
  if (!Array.isArray(watchers)) {
    throw new Error('seedWatchers requires a watchers array');
  }

  const normalizedWatchers = watchers.map((watcher, index) =>
    normalizeWatcher(watcher, index),
  );

  const file = {
    version: 1,
    updatedAt: updatedAt ?? new Date().toISOString(),
    watchers: normalizedWatchers,
  };

  const filePath = path.join(userDataDir, 'app-advisor-watchers.json');
  writeJson(filePath, file);
  return { filePath, file };
}

function normalizeWatcher(watcher, index) {
  if (!watcher.trigger) {
    throw new Error('seedWatchers: each watcher requires a trigger');
  }
  if (!watcher.target) {
    throw new Error('seedWatchers: each watcher requires a target');
  }
  if (!watcher.destination) {
    throw new Error('seedWatchers: each watcher requires a destination');
  }

  const id = watcher.id ?? `seeded-watcher-${index + 1}`;
  const createdAt = watcher.createdAt ?? '2026-04-10T12:00:00.000Z';

  return {
    version: 1,
    status: 'active',
    label: `Seeded Watcher ${index + 1}`,
    ...watcher,
    id,
    createdAt,
    updatedAt: watcher.updatedAt ?? createdAt,
    dedupeKey: watcher.dedupeKey ?? `seeded-dedupe-${id}`,
  };
}
