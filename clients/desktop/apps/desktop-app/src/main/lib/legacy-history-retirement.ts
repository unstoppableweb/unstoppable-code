import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import { migrateChatHistoryOnDaemon } from '../canopy-runtime/daemon-chat-history-route';
import { isErrnoException } from './type-guards';

const RETIRED_PREFIX = '.retired-';
const RETIRED_NAME = /^\.retired-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface LegacyHistoryFolder {
  readonly historyDir: string;
  readonly parents: readonly string[];
}

const folders = ({ parents, historyDir }: LegacyHistoryFolder): string[] => [
  ...parents,
  historyDir,
];

export async function assertRealFolders(
  paths: readonly string[],
): Promise<void> {
  for (const path of paths)
    if (!(await lstat(path)).isDirectory())
      throw new Error('Unsafe legacy history directory');
}

async function treeStamp(root: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (below: string): Promise<void> => {
    for (const name of (await readdir(join(root, below))).sort()) {
      const path = join(below, name);
      const info = await lstat(join(root, path), { bigint: true });
      if (info.isDirectory()) {
        lines.push(JSON.stringify([path]));
        await walk(path);
        continue;
      }
      const hash = createHash('sha256');
      if (info.isFile())
        await pipeline(createReadStream(join(root, path)), hash);
      lines.push(
        JSON.stringify([
          path,
          ...[info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(
            String,
          ),
          hash.digest('hex'),
        ]),
      );
    }
  };
  await walk('');
  return lines.join('\n');
}

function isRetiredHistoryName(name: string): boolean {
  return RETIRED_NAME.test(name);
}

async function putBack(
  legacy: LegacyHistoryFolder,
  aside: string,
  chatId: string,
): Promise<boolean> {
  await assertRealFolders([...folders(legacy), aside]);
  const place = join(legacy.historyDir, chatId);
  const there = await lstat(place).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  });
  if (there && !there.isDirectory()) return false;
  try {
    await rename(join(aside, chatId), place);
  } catch {
    return false;
  }
  await flushDirectory(legacy.historyDir);
  await flushDirectory(aside);
  await rmdir(aside).catch(() => undefined);
  return true;
}

export async function restoreRetiredHistory(
  legacy: LegacyHistoryFolder,
): Promise<readonly string[]> {
  await assertRealFolders(folders(legacy));
  const waiting: string[] = [];
  for (const name of await readdir(legacy.historyDir)) {
    const aside = join(legacy.historyDir, name);
    if (!isRetiredHistoryName(name) || !(await lstat(aside)).isDirectory())
      continue;
    const held = await readdir(aside);
    if (held.length === 0) await rmdir(aside);
    for (const chatId of held)
      if (
        isValidId(chatId) &&
        !isWindowsDeviceName(chatId) &&
        (await lstat(join(aside, chatId))).isDirectory() &&
        !(await putBack(legacy, aside, chatId))
      )
        waiting.push(chatId);
  }
  return waiting;
}

export async function moveHistoryChatToDaemon(
  target: { workspaceId: string; legacyId: string; chatId: string },
  legacy: LegacyHistoryFolder,
): Promise<void> {
  const source = join(legacy.historyDir, target.chatId);
  const before = await treeStamp(source);
  const { complete } = await migrateChatHistoryOnDaemon(target);
  if (!complete)
    throw new Error('A legacy archive differs from the copy already there');
  await assertRealFolders([...folders(legacy), source]);
  const aside = join(legacy.historyDir, `${RETIRED_PREFIX}${randomUUID()}`);
  await mkdir(aside);
  const retired = join(aside, target.chatId);
  await rename(source, retired);
  if ((await treeStamp(retired)) !== before) {
    await putBack(legacy, aside, target.chatId);
    throw new Error('A legacy archive changed while it was copied');
  }
  await rm(aside, { recursive: true, force: true });
}
