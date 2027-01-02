import { randomUUID, createHash } from 'node:crypto';
import { createReadStream, createWriteStream, type BigIntStats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  ChatHistoryMigration,
  ChatHistorySelection,
} from '@canopy/protocol/canopy-core';
import {
  assertStorageWriteAllowed,
  type StorageOwnershipRow,
} from '../../storage';
import { isValidId, isWindowsDeviceName } from '../identifiers';
import { resolveContainedRealPath, withContainedFile } from '../path-safety';
import { isRecord } from '../type-guards';
import { readWorkspaceManifest } from '../workspace/read-formats';
import {
  isMissingFile,
  openMigratedStandaloneHistory,
} from './history-archive-open';
import { readHistoryArchiveListing } from './history-index';
import {
  pruneInstalledItemRefs,
  pruneMarketplacePluginRefsFromValue,
} from './history-selections';
import { assertBundleTreeHasNoLinks } from './storage/portable-chat-transfer';

type Confine = (
  segments: string[],
  kind: 'directory' | 'file',
) => Promise<boolean>;

function segment(id: string): string {
  if (!isValidId(id) || isWindowsDeviceName(id))
    throw new Error('Invalid history identifier');
  return id;
}

type Entry =
  | { readonly kind: 'directory' | 'file'; readonly identity: BigIntStats }
  | { readonly kind: 'missing' };

async function entryAt(path: string): Promise<Entry> {
  try {
    const identity = await lstat(path, { bigint: true });
    if (identity.isDirectory()) return { kind: 'directory', identity };
    if (identity.isFile() && identity.nlink === 1n)
      return { kind: 'file', identity };
    throw new Error('Unsafe archive entry');
  } catch (error) {
    if (isMissingFile(error)) return { kind: 'missing' };
    throw error;
  }
}

export function sameFileIdentity(
  left: Pick<BigIntStats, 'dev' | 'ino'>,
  right: Pick<BigIntStats, 'dev' | 'ino'>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

const workspaceQueues = new Map<string, Promise<void>>();

export async function withHistoryWorkspaceQueue<T>(
  root: string,
  workspaceId: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([resolve(root), workspaceId]);
  const run = (workspaceQueues.get(key) ?? Promise.resolve()).then(task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  workspaceQueues.set(key, settled);
  try {
    return await run;
  } finally {
    if (workspaceQueues.get(key) === settled) workspaceQueues.delete(key);
  }
}

type SyncDirectory = (path: string) => Promise<unknown>;

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+').catch((error: unknown) => {
    if (!isRecord(error) || (error.code !== 'EACCES' && error.code !== 'EPERM'))
      throw error;
    return open(path, 'r');
  });
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function replaceFile(
  path: string,
  prepare: (temp: string) => Promise<void>,
): Promise<void> {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await prepare(temp);
    await syncFile(temp);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function publishNewFile(
  path: string,
  prepare: (temp: string) => Promise<void>,
): Promise<BigIntStats | null> {
  const temp = path + '.' + randomUUID() + '.tmp';
  await (await open(temp, 'wx', 0o600)).close();
  try {
    await prepare(temp);
    await syncFile(temp);
    const made = await lstat(temp, { bigint: true });
    try {
      await link(temp, path);
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') return null;
      throw error;
    }
    return made;
  } finally {
    await rm(temp, { force: true });
  }
}

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const LEFT_OVER_NAME = new RegExp(`^\\.${UUID}\\.tmp$`);

async function endInterruptedPublish(path: string): Promise<void> {
  const stat = (at: string): Promise<BigIntStats | null> =>
    lstat(at, { bigint: true }).catch((error: unknown) => {
      if (isMissingFile(error)) return null;
      throw error;
    });
  const published = await stat(path);
  if (!published?.isFile() || published.nlink !== 2n) return;
  const file = basename(path);
  for (const name of await readdir(dirname(path))) {
    if (!name.startsWith(file) || !LEFT_OVER_NAME.test(name.slice(file.length)))
      continue;
    const other = join(dirname(path), name);
    const found = await stat(other);
    const still = await stat(path);
    if (
      found &&
      still &&
      sameFileIdentity(found, published) &&
      sameFileIdentity(still, published)
    )
      await rm(other);
  }
}

async function digest(stream: Readable): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Invalid archive data');
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function withSourceFile<T>(
  walkRoot: string,
  path: string,
  expected: BigIntStats,
  read: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  return withContainedFile(walkRoot, path, async (handle) => {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      !sameFileIdentity(opened, expected)
    )
      throw new Error('Unsafe archive entry');
    return read(handle);
  });
}

interface CopiedSource {
  readonly folders: Map<string, readonly string[]>;
  readonly files: Map<
    string,
    {
      readonly before: BigIntStats;
      readonly copy: { readonly path: string; readonly stamp: BigIntStats };
    }
  >;
}

const sameContentStamp = (left: BigIntStats, right: BigIntStats): boolean =>
  sameFileIdentity(left, right) &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;

async function copyStands(copied: CopiedSource): Promise<boolean> {
  for (const [path, names] of copied.folders) {
    const now = await readdir(path).catch((error: unknown) => {
      if (isMissingFile(error)) return null;
      throw error;
    });
    if (
      now?.length !== names.length ||
      !names.every((name) => now.includes(name))
    )
      return false;
  }
  for (const [path, { before, copy }] of copied.files)
    for (const [at, stamp] of [
      [path, before],
      [copy.path, copy.stamp],
    ] as const) {
      const now = await entryAt(at);
      if (now.kind !== 'file' || !sameContentStamp(now.identity, stamp))
        return false;
    }
  return true;
}

async function copyMissing(
  walkRoot: string,
  source: string,
  destination: string,
  syncDirectory: SyncDirectory,
  copied: CopiedSource,
): Promise<boolean> {
  const entry = await entryAt(source);
  await endInterruptedPublish(destination);
  const existing = await entryAt(destination);
  if (entry.kind === 'missing') throw new Error('Missing migration source');
  if (entry.kind === 'file') {
    if (existing.kind === 'missing') {
      const made = await publishNewFile(destination, (temp) =>
        withSourceFile(walkRoot, source, entry.identity, (handle) =>
          pipeline(
            handle.createReadStream({ autoClose: false }),
            createWriteStream(temp, { flags: 'r+' }),
          ),
        ),
      );
      if (made) {
        const now = await entryAt(destination);
        if (
          now.kind !== 'file' ||
          !sameFileIdentity(now.identity, made) ||
          now.identity.size !== made.size ||
          now.identity.mtimeNs !== made.mtimeNs
        )
          throw new Error('The published copy is gone or was changed');
        copied.files.set(source, {
          before: entry.identity,
          copy: { path: destination, stamp: now.identity },
        });
        return true;
      }
    }
    const there = await entryAt(destination);
    if (
      there.kind !== 'file' ||
      (await withSourceFile(walkRoot, source, entry.identity, (handle) =>
        digest(handle.createReadStream({ autoClose: false })),
      )) !== (await digest(createReadStream(destination)))
    )
      return false;
    await syncFile(destination);
    copied.files.set(source, {
      before: entry.identity,
      copy: { path: destination, stamp: there.identity },
    });
    return true;
  }
  if (existing.kind === 'file') return false;
  await resolveContainedRealPath(walkRoot, source);
  const names = await readdir(source);
  const listed = await entryAt(source);
  if (
    listed.kind !== 'directory' ||
    !sameFileIdentity(listed.identity, entry.identity)
  )
    throw new Error('Unsafe archive entry');
  copied.folders.set(source, names);
  if (existing.kind === 'missing') await mkdir(destination);
  let complete = true;
  for (const name of names) {
    if (
      !(await copyMissing(
        walkRoot,
        join(source, name),
        join(destination, name),
        syncDirectory,
        copied,
      ))
    )
      complete = false;
  }
  await syncDirectory(destination);
  return complete;
}

export function openHistoryWriter(
  root: string,
  workspaceId: string,
  rows: readonly StorageOwnershipRow[],
  exists: Confine,
  syncDirectory: SyncDirectory,
): {
  scaffold: () => Promise<{ ready: true }>;
  migrate: (params: ChatHistoryMigration) => Promise<{ complete: boolean }>;
  prune: () => Promise<{ removed: number }>;
  pruneSelections: (
    params: ChatHistorySelection,
  ) => Promise<{ changed: boolean }>;
} {
  assertStorageWriteAllowed('chat_history_legacy', 'daemon', rows);
  const workspace = ['workspaces', segment(workspaceId)];
  const history = [...workspace, 'chat-history'];
  const directory = join(root, ...history);

  async function scaffold(): Promise<{ ready: true }> {
    if (!(await exists(history, 'directory'))) {
      await mkdir(directory, { recursive: true });
      if (!(await exists(history, 'directory')))
        throw new Error('Missing history directory');
    }
    return { ready: true };
  }

  return {
    scaffold,
    async migrate({ legacyId, chatId }) {
      const project =
        legacyId === 'default' ? ['default'] : ['projects', segment(legacyId)];
      const source = [
        'standalone-chat',
        ...project,
        'history',
        segment(chatId),
      ];
      if (!(await exists(source, 'directory')))
        throw new Error('Missing migration source');
      await assertBundleTreeHasNoLinks(join(root, ...source));
      await scaffold();
      const snapshot = join(directory, chatId, 'conversation.json');
      await endInterruptedPublish(snapshot);
      if (
        (await entryAt(join(root, ...source, 'conversation.json'))).kind ===
          'file' &&
        (await entryAt(snapshot)).kind === 'missing' &&
        (await openMigratedStandaloneHistory(chatId, snapshot)).kind ===
          'migrated'
      )
        return { complete: false };
      const copied: CopiedSource = { folders: new Map(), files: new Map() };
      const complete = await copyMissing(
        root,
        join(root, ...source),
        join(directory, chatId),
        syncDirectory,
        copied,
      );
      if (complete) {
        for (let depth = history.length; depth >= 0; depth--)
          await syncDirectory(join(root, ...history.slice(0, depth)));
        if (!(await copyStands(copied)))
          throw new Error('The migration source or its copy changed meanwhile');
      }
      return { complete };
    },
    async prune() {
      const file = [...workspace, 'workspace.json'];
      if (
        !(await exists(file, 'file')) ||
        !(await exists(history, 'directory'))
      )
        return { removed: 0 };
      const manifest = readWorkspaceManifest({
        state: 'present',
        raw: await readFile(join(root, ...file), 'utf8'),
      });
      const cowork =
        manifest.authority === 'ok' ? manifest.document.cowork : undefined;
      const days = isRecord(cowork) ? cowork.archiveRetentionDays : undefined;
      if (typeof days !== 'number' || !Number.isSafeInteger(days) || days <= 0)
        return { removed: 0 };
      const cutoff = Date.now() - days * 86_400_000;
      let removed = 0;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (
          !entry.isDirectory() ||
          !isValidId(entry.name) ||
          isWindowsDeviceName(entry.name)
        )
          continue;
        const path = join(directory, entry.name);
        const listing = await assertBundleTreeHasNoLinks(path)
          .then(() =>
            readHistoryArchiveListing(
              entry.name,
              join(path, 'conversation.json'),
            ),
          )
          .catch(() => null);
        if (
          listing &&
          Date.parse(listing.archivedAt) < cutoff &&
          (await exists([...history, entry.name], 'directory'))
        ) {
          await rm(path, { recursive: true, force: true });
          removed++;
        }
      }
      return { removed };
    },
    async pruneSelections({ chatId, removal }) {
      const file = [...history, segment(chatId), 'meta.json'];
      if (!(await exists(file, 'file'))) return { changed: false };
      const path = join(root, ...file);
      if ((await entryAt(path)).kind !== 'file') return { changed: false };
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
      const changed =
        removal.kind === 'item'
          ? pruneInstalledItemRefs(parsed, removal.ref)
          : pruneMarketplacePluginRefsFromValue(parsed, removal.marketplaceId);
      if (changed)
        await replaceFile(path, (temp) =>
          writeFile(temp, JSON.stringify(parsed, null, 2) + '\n', {
            flag: 'wx',
            mode: 0o600,
          }),
        );
      return { changed };
    },
  };
}
