import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  ensureFolderChainDurable,
  folderIdentityOf,
  type ConfirmedFolders,
  type FolderIdentity,
} from '../../../storage';

export interface W5DataRootOptions {
  readonly dataRoot?: string;
  readonly dbFolder?: string;
}

const confirmedFolders: ConfirmedFolders = new Map();

async function folderIdentity(folder: string): Promise<FolderIdentity> {
  const stats = await stat(folder, { bigint: true });
  if (!stats.isDirectory()) {
    throw Object.assign(new Error(`ENOTDIR: not a directory, ${folder}`), {
      code: 'ENOTDIR',
    });
  }
  return folderIdentityOf(stats);
}

export async function ensureW5DataRoot(
  root: string,
  sync: (folder: string) => Promise<void>,
  options: W5DataRootOptions = {},
): Promise<void> {
  const resolvedRoot = resolve(root);
  const dbFolder =
    options.dbFolder === undefined ? undefined : resolve(options.dbFolder);
  await ensureFolderChainDurable(
    dbFolder === undefined ? [resolvedRoot] : [resolvedRoot, dbFolder],
    {
      mkdir: (folder) => mkdir(folder, { recursive: true }),
      identity: folderIdentity,
      dirname,
      flush: sync,
    },
    {
      dataRoot: resolve(options.dataRoot ?? root),
      confirmed: confirmedFolders,
    },
  );
  if (dbFolder !== undefined) await sync(dbFolder);
}

export function w5CommitLogLocation(dataRoot: string): {
  readonly dbPath: string;
  readonly root: string;
} {
  return {
    dbPath: join(dataRoot, 'w5', 'commit-log.sqlite'),
    root: join(dataRoot, 'workspaces'),
  };
}

export async function anchorW5CaptureRoot(
  root: string,
  anchored: string | undefined,
): Promise<string | undefined> {
  if (anchored !== undefined) return anchored;
  try {
    return await realpath(root);
  } catch {
    return undefined;
  }
}
