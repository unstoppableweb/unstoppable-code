import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedUsageLimitedChats(options) {
  const { userDataDir, entries = [] } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedUsageLimitedChats requires userDataDir');
  }

  const file = { version: 1, entries };
  const filePath = path.join(userDataDir, 'usage-limited-chats.json');

  writeJson(filePath, file);
  return { filePath, file };
}
