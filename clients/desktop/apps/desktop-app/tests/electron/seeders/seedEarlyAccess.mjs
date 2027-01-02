import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedEarlyAccess(options) {
  const { userDataDir } = options ?? {};
  if (!userDataDir) {
    throw new Error('seedEarlyAccess requires userDataDir');
  }

  const filePath = path.join(userDataDir, 'labs-experiments', 'choices.json');
  const existing = existsSync(filePath)
    ? JSON.parse(readFileSync(filePath, 'utf8'))
    : { version: 1, accounts: {} };
  writeJson(filePath, {
    ...existing,
    version: 1,
    accounts: {
      ...existing.accounts,
      local: { ...existing.accounts?.local, 'early-access': true },
    },
  });
  return { filePath };
}
