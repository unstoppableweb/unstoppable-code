import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function writeJson(filePath, value, { exclusive = false } = {}) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    flag: exclusive ? 'wx' : 'w',
  });
}

export function writeJsonl(filePath, values) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    `${values.map((value) => JSON.stringify(value)).join('\n')}\n`,
    'utf8',
  );
}

export function isoDay(value = Date.now()) {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().slice(0, 10);
}

export function worktreeCheckoutRootName(userDataDir, workspaceId) {
  let manifest;
  try {
    manifest = JSON.parse(
      readFileSync(
        path.join(userDataDir, 'workspaces', workspaceId, 'workspace.json'),
        'utf8',
      ),
    );
  } catch {
    return 'worktrees';
  }
  return manifest?.worktreeCheckoutRoot === 'worktrees.noindex'
    ? 'worktrees.noindex'
    : 'worktrees';
}
