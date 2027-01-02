import { cp, lstat, mkdir, readdir, rename } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { StorageOwnershipRow } from '../../../storage';
import type { ChatStorageWriterPrincipal } from '../../agent/hosting';
import { isValidId } from '../../identifiers';
import { migrateStandaloneHistorySnapshot } from '../history-archive-migration';
import { migrateLegacyChatScope } from '../state/lib/legacy-chat-migration';
import { ChatStateV2Backend } from '../state/services/chat-state-v2-backend';
import type { ChatScopeKey } from '../state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '../state/services/chat-state-v2-repository';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  releaseChatScopeWriterLock,
} from './chat-delta-journal/writer-lock';
import { ChatStorageV2 } from './chat-storage-v2';
import {
  assertPathConfined,
  confinedFsAt,
  rethrowConfinementError,
} from './confined-fs';
import {
  copyPortableChatScope,
  keepPortableEvidence,
} from './portable-chat-filter';

export interface PortableTransferAdmission {
  readonly writerPrincipal: ChatStorageWriterPrincipal;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

export class UnsafeBundleError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'UnsafeBundleError';
  }
}

export async function assertBundleTreeHasNoLinks(
  source: string,
): Promise<void> {
  const info = await lstat(source);
  if (info.isSymbolicLink())
    throw new UnsafeBundleError(
      'Imported project bundles cannot contain symlinks',
    );
  if (!info.isDirectory()) return;
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink())
      throw new UnsafeBundleError(
        'Imported project bundles cannot contain symlinks',
      );
    if (entry.isDirectory())
      await assertBundleTreeHasNoLinks(join(source, entry.name));
  }
}

export async function withPortableStaging<T>(
  parent: string,
  fn: (directory: string) => Promise<T>,
): Promise<T> {
  await mkdir(parent, { recursive: true });
  const files = confinedFsAt(parent);
  const directory = await files.mkdtemp(join(parent, 'transfer-'));
  try {
    return await fn(directory);
  } finally {
    await files.rm(directory, { recursive: true, force: true });
  }
}

export interface StagedPortableScope {
  readonly store: ChatStorageV2;
  state(): ReturnType<ChatStateV2Backend['state']>;
  legacyEvidenceCount(): Promise<number>;
}

export function openStagedPortableScope(
  folder: string,
  scopeId: string,
  admission: PortableTransferAdmission,
): StagedPortableScope {
  const store = new ChatStorageV2(join(folder, 'portable'), scopeId);
  return {
    store,
    state: () => new ChatStateV2Backend(store, admission).state(),
    legacyEvidenceCount: async () =>
      (await store.indexes()).recovery.legacyEvidence?.length ?? 0,
  };
}

export async function captureScopeForBundle(
  repository: ChatStateV2Repository,
  scope: ChatScopeKey,
  destinationPath: string,
): Promise<void> {
  await repository.captureScope(
    scope,
    new ChatStorageV2(destinationPath, scope.worktreeId),
    false,
    (source, destination) => copyPortableChatScope(source, destination),
  );
}

export async function assertRawBundleStorageFormats(
  raw: string,
): Promise<void> {
  const manifests = join(raw, 'chat-storage-manifests');
  const files = confinedFsAt(raw);
  const info = await files.lstat(manifests).catch((error: unknown) => {
    rethrowConfinementError(error);
    return undefined;
  });
  if (!info?.isDirectory()) return;
  const entries = await files.readdir(manifests, { withFileTypes: true });
  for (const entry of entries)
    if (
      entry.isFile() &&
      entry.name.endsWith('.json') &&
      !entry.name.includes('.backup')
    )
      await new ChatStorageV2(raw, entry.name.slice(0, -5)).format();
}

export async function stageRawBundleScope(
  raw: string,
  portable: string,
  scopeId: string,
  admission: PortableTransferAdmission,
): Promise<void> {
  const store = new ChatStorageV2(raw, scopeId);
  if (!(await store.journalFile()))
    await migrateLegacyChatScope(
      store,
      {
        tabs: join(raw, 'chats', `${scopeId}.json`),
        archives: join(raw, 'chat-archives', `${scopeId}.json`),
        journal: join(raw, 'chat-journals', `${scopeId}.jsonl`),
      },
      admission,
    );
  await flushStagedScope(store, admission);
  await copyPortableChatScope(store, new ChatStorageV2(portable, scopeId));
}

export async function flushStagedScope(
  store: ChatStorageV2,
  admission: PortableTransferAdmission,
): Promise<void> {
  const backend = new ChatStateV2Backend(store, {
    writerPrincipal: admission.writerPrincipal,
    ...(admission.ownershipRows
      ? { ownershipRows: admission.ownershipRows }
      : {}),
    ...((await store.journalFile()) ? { deltaJournal: {} } : {}),
  });
  try {
    await backend.flush();
  } finally {
    backend.releaseJournal();
    await releaseChatScopeWriterLock(store.directory);
  }
}

async function copyConfined(
  source: { readonly root: string; readonly path: string },
  target: { readonly root: string; readonly path: string },
  options?: Parameters<typeof cp>[2],
): Promise<void> {
  await assertPathConfined(source.path, source.root);
  await assertPathConfined(target.path, target.root);
  await cp(source.path, target.path, options);
}

export async function copyPortableHistory(
  source: string,
  destination: string,
  importing: boolean,
  options: {
    readonly stagingParent: string;
    readonly admission: PortableTransferAdmission;
  },
): Promise<number> {
  let archived = 0;
  const sourceRoot = dirname(source);
  const targetRoot = dirname(destination);
  const target = confinedFsAt(targetRoot);
  await target.mkdir(destination, { recursive: true });
  for (const entry of await confinedFsAt(sourceRoot).readdir(source, {
    withFileTypes: true,
  })) {
    const src = join(source, entry.name);
    const dst = join(destination, entry.name);
    if (entry.isSymbolicLink())
      throw new UnsafeBundleError(
        'Imported project bundles cannot contain symlinks',
      );
    if (!entry.isDirectory()) {
      await copyConfined(
        { root: sourceRoot, path: src },
        { root: targetRoot, path: dst },
      );
      continue;
    }
    const chatId = entry.name;
    if (!isValidId(chatId))
      throw new UnsafeBundleError('Invalid archived chat identifier');
    await withPortableStaging(options.stagingParent, async (staging) => {
      const stagedChat = join(staging, chatId);
      await copyConfined(
        { root: sourceRoot, path: src },
        { root: staging, path: stagedChat },
        {
          recursive: true,
          filter: (path) =>
            !path.split(sep).includes(CHAT_SCOPE_WRITER_LOCKS_DIRECTORY),
        },
      );
      const snapshot = join(stagedChat, 'conversation.json');
      const candidate = new ChatStorageV2(stagedChat, chatId, [snapshot]);
      const store = (await candidate.journalFile())
        ? candidate
        : await migrateStandaloneHistorySnapshot(
            chatId,
            snapshot,
            options.admission,
          );
      await target.mkdir(dst, { recursive: true });
      if (store) {
        await flushStagedScope(store, options.admission);
        await copyPortableChatScope(
          store,
          new ChatStorageV2(dst, chatId),
          importing,
        );
        archived += 1;
      }
      for (const sidecar of await confinedFsAt(staging).readdir(stagedChat)) {
        if (
          [
            'conversation.json',
            'chat-storage-v2',
            'chat-storage-manifests',
            CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
          ].includes(sidecar)
        )
          continue;
        const path = join(stagedChat, sidecar);
        if (
          sidecar.startsWith('conversation.json.') &&
          !(await keepPortableEvidence(path))
        )
          continue;
        await copyConfined(
          { root: staging, path },
          { root: targetRoot, path: join(dst, sidecar) },
          { recursive: true },
        );
      }
    });
  }
  return archived;
}

export async function installPreparedHistory(
  source: string,
  destination: string,
): Promise<void> {
  const files = confinedFsAt(dirname(destination));
  await assertPathConfined(source, dirname(source));
  const local = await files.mkdtemp(
    join(dirname(destination), '.chat-history-'),
  );
  try {
    const moved = join(local, 'chat-history');
    try {
      await rename(source, moved);
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        Reflect.get(error, 'code') !== 'EXDEV'
      )
        throw error;
      await cp(source, moved, { recursive: true });
    }
    try {
      await files.rmdir(destination);
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        Reflect.get(error, 'code') !== 'ENOENT'
      )
        throw error;
    }
    await files.rename(moved, destination);
  } finally {
    await files.rm(local, { recursive: true, force: true });
  }
}
