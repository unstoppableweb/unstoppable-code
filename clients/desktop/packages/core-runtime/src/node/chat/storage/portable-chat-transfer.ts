import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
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
  copyPortableChatScope,
  keepPortableEvidence,
} from './portable-chat-filter';

/*
 * CAN-6995 (boss rulings 2a-1, 2a-3): the chat storage steps of a project
 * bundle, run by core-daemon. Every private copy lives in a staging folder
 * the caller passes (the daemon's bundle staging area under its data root),
 * never in the OS temp folder or beside a workspace.
 */

/** Who writes: the daemon, under its rows. */
export interface PortableTransferAdmission {
  readonly writerPrincipal: ChatStorageWriterPrincipal;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

/** Thrown for a bundle that holds a link or an unsafe name. */
export class UnsafeBundleError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'UnsafeBundleError';
  }
}

/** Refuses a link anywhere under `source` (a bundle is plain files). */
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

/** A private folder under `parent`, removed when `fn` settles. */
export async function withPortableStaging<T>(
  parent: string,
  fn: (directory: string) => Promise<T>,
): Promise<T> {
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'transfer-'));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * A prepared bundle's staged portable scope, `<folder>/portable/{scopeId}`
 * (CAN-6995 S4: core-daemon reaches the chat store only through these
 * bundle steps, never by importing it). `store` is what the repository
 * imports from; `state` reads its chats under the daemon's admission.
 */
export interface StagedPortableScope {
  readonly store: ChatStorageV2;
  state(): ReturnType<ChatStateV2Backend['state']>;
  /** How many legacy evidence files the scope's recovery index keeps. */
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

/**
 * Captures a live scope's committed chats into an export's portable store,
 * `<destinationPath>/chat-storage-v2/{worktreeId}`, through the portable
 * filter. The caller flushes the scope first.
 */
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

/**
 * Refuses a raw bundle copy whose storage this build cannot open, before
 * anything else reads it: each scope manifest under
 * `<raw>/chat-storage-manifests` must name a format this build knows.
 */
export async function assertRawBundleStorageFormats(
  raw: string,
): Promise<void> {
  const manifests = join(raw, 'chat-storage-manifests');
  const info = await lstat(manifests).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink()) return;
  const entries = await readdir(manifests, { withFileTypes: true });
  for (const entry of entries)
    if (
      entry.isFile() &&
      entry.name.endsWith('.json') &&
      !entry.name.includes('.backup')
    )
      await new ChatStorageV2(raw, entry.name.slice(0, -5)).format();
}

/**
 * Stages one scope of a raw bundle copy as portable storage: a scope with
 * no journal is migrated from its legacy files first, its journal is
 * settled, then it is copied through the portable filter into
 * `<portable>/chat-storage-v2/{scopeId}`.
 */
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

/**
 * Settles a private copy's journal. Only for a copy nobody else writes:
 * live capture checkpoints under the repository's scope lease instead.
 */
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
    // A private copy: nobody else writes it, and its folder goes next.
    await releaseChatScopeWriterLock(store.directory);
  }
}

/**
 * The portable copy of a `chat-history` folder: each archived chat's store
 * (a legacy snapshot is migrated first, in a private copy) projected through
 * the portable filter, its summary, metadata and other sidecars kept, and
 * evidence that holds host-only data left behind. A corrupt snapshot fails
 * with `InvalidStandaloneArchiveSnapshotError` before `destination` holds
 * anything of it. `importing` also drops archived approval choices.
 */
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
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const src = join(source, entry.name);
    const dst = join(destination, entry.name);
    if (entry.isSymbolicLink())
      throw new UnsafeBundleError(
        'Imported project bundles cannot contain symlinks',
      );
    if (!entry.isDirectory()) {
      await cp(src, dst);
      continue;
    }
    const chatId = entry.name;
    if (!isValidId(chatId))
      throw new UnsafeBundleError('Invalid archived chat identifier');
    await withPortableStaging(options.stagingParent, async (staging) => {
      const stagedChat = join(staging, chatId);
      // Never copy a writer lock file: a lock means nothing in another root.
      await cp(src, stagedChat, {
        recursive: true,
        filter: (path) =>
          !path.split(sep).includes(CHAT_SCOPE_WRITER_LOCKS_DIRECTORY),
      });
      const snapshot = join(stagedChat, 'conversation.json');
      const candidate = new ChatStorageV2(stagedChat, chatId, [snapshot]);
      const store = (await candidate.journalFile())
        ? candidate
        : await migrateStandaloneHistorySnapshot(
            chatId,
            snapshot,
            options.admission,
          );
      await mkdir(dst, { recursive: true });
      if (store) {
        await flushStagedScope(store, options.admission);
        await copyPortableChatScope(
          store,
          new ChatStorageV2(dst, chatId),
          importing,
        );
        archived += 1;
      }
      // Ordinary summary, metadata and other sidecars. A legacy snapshot is
      // represented by the projected store, never copied.
      for (const sidecar of await readdir(stagedChat)) {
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
        await cp(path, join(dst, sidecar), { recursive: true });
      }
    });
  }
  return archived;
}

/**
 * Publishes a validated `chat-history` folder into a newly created
 * workspace: renamed into place from a sibling folder, so a reader sees the
 * whole folder or none of it. Only an empty scaffold is replaced.
 */
export async function installPreparedHistory(
  source: string,
  destination: string,
): Promise<void> {
  const local = await mkdtemp(join(dirname(destination), '.chat-history-'));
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
    // Windows requires the destination to be absent.
    try {
      await rmdir(destination);
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        Reflect.get(error, 'code') !== 'ENOENT'
      )
        throw error;
    }
    await rename(moved, destination);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
}
