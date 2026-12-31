import { randomUUID } from 'node:crypto';
import { open, readFile, rename, mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { damagedCopiesOf, pruneDamagedCopies } from '../damaged-copies';
import {
  normalizeSidebarItemGroups,
  parseSidebarItemGroupsFile,
  type SidebarItemGroup,
  type SidebarItemGroupInventory,
} from '@canopy/protocol/sidebar';
import { worktreeSavedReferences } from '../w5/worktree-storage-keys';
import { isErrnoException } from '../type-guards';
import { withBotRegistryFileLock } from '../bots/registry-store';

/** Defined by the desktop and daemon builds; absent elsewhere, so read through `typeof`. */
declare const __CANOPY_E2E__: boolean | undefined;

/** What the process hosting the sidecar store supplies. */
export interface SidebarGroupSidecarStorePorts {
  /** The host's resolver for a workspace's sidecar file. */
  sidecarPath(workspaceId: string): string;
  /** The host's admitted atomic replace. */
  writeFileAtomically(
    path: string,
    text: string,
    options: { encoding: 'utf8'; beforeInstall?: () => Promise<void> },
  ): Promise<void>;
  warn(event: string): void;
}

let ports: SidebarGroupSidecarStorePorts | undefined;

/** Install the host ports once, before any read or write. */
export function configureSidebarGroupSidecarStore(
  next: SidebarGroupSidecarStorePorts,
): void {
  ports = next;
}

function host(): SidebarGroupSidecarStorePorts {
  if (!ports) throw new Error('Sidebar group sidecar store is not configured');
  return ports;
}

function getSidebarItemGroupsFilePath(workspaceId: string): string {
  return host().sidecarPath(workspaceId);
}

function writeFileAtomically(
  ...args: Parameters<SidebarGroupSidecarStorePorts['writeFileAtomically']>
): Promise<void> {
  return host().writeFileAtomically(...args);
}

// Registry owners serialize writes; read-only projections read without their
// lock. Cache the raw envelope only, keyed by its exact text: every use still
// reconciles against the complete current registry inventory.
const envelopes = new Map<string, { text: string; value: unknown }>();

// Main and core-daemon both write the sidecar (CAN-9912, Ruling 14:12 Q2 A):
// the text this process's writer last read or wrote (`null`: absent), which
// the file must still hold, under the lock, when it writes.
const writerReads = new Map<string, string | null>();

/** The sidecar's cross-process lockfile `.<file>.lock`, as the Bot stores'. */
export function withSidebarItemGroupsLock<T>(
  workspaceId: string,
  work: () => Promise<T>,
): Promise<T> {
  return withBotRegistryFileLock(
    getSidebarItemGroupsFilePath(workspaceId),
    work,
  );
}

async function currentText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

const pendingChanges = new Set<string>();
const changeListeners = new Set<(workspaceId: string) => void>();

/** The registry owner executes these phases inside its existing write lock. */
export interface SidebarGroupRegistryReconciliation<T> {
  rows: T[];
  beforeWrite?: () => Promise<void>;
  afterWrite?: () => Promise<void>;
  rollback?: () => Promise<void>;
}

/** Restore a creation prewrite when its owning registry cannot commit. */
export async function restoreSidebarItemGroupsEnvelope(
  workspaceId: string,
  envelope: unknown,
): Promise<void> {
  const path = getSidebarItemGroupsFilePath(workspaceId);
  await withSidebarItemGroupsLock(workspaceId, async () => {
    // External writers may have installed newer data since the prewrite.
    await readSidebarItemGroups(workspaceId, sidebarGroupInventory([]));
    if (envelope === undefined) await rm(path, { force: true });
    else
      await writeFileAtomically(path, JSON.stringify(envelope, null, 2), {
        encoding: 'utf8',
      });
  });
  envelopes.delete(path);
  writerReads.delete(path);
  pendingChanges.delete(workspaceId);
}

export function onSidebarItemGroupsChanged(
  listener: (workspaceId: string) => void,
): () => void {
  changeListeners.add(listener);
  return (): void => {
    changeListeners.delete(listener);
  };
}

/** A sidecar another process may have written (the daemon's reconcile): publish it. */
export function publishSidebarItemGroupsChangedElsewhere(
  workspaceId: string,
): void {
  pendingChanges.add(workspaceId);
  publishSidebarItemGroupsChanged(workspaceId);
}

/** Publish pending workspace invalidation, not a correlated command receipt. */
export function publishSidebarItemGroupsChanged(workspaceId: string): void {
  if (!pendingChanges.delete(workspaceId)) return;
  for (const listener of Array.from(changeListeners)) {
    try {
      listener(workspaceId);
    } catch {
      /* Observers cannot fail a durable write. */
    }
  }
}

export class SidebarItemGroupsVersionError extends Error {
  readonly version: number;

  constructor(version: number) {
    super(`Unsupported sidebar item groups version: ${version}`);
    this.name = 'SidebarItemGroupsVersionError';
    this.version = version;
  }
}

/** Upper bound for daemon query sidecar reads before buffering/parsing. */
export const MAX_SIDEBAR_GROUPS_FILE_BYTES = 16 * 1024 * 1024;

/** Raised when a byte-capped sidecar query read encounters a file above its cap. */
export class SidebarItemGroupsFileTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Sidebar item groups file exceeds ${maxBytes} bytes.`);
    this.name = 'SidebarItemGroupsFileTooLargeError';
    this.maxBytes = maxBytes;
  }
}

function createSidecarAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function awaitSidecarWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createSidecarAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void promise.catch(() => undefined);
      reject(createSidecarAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function openSidecarWithSignal(
  filePath: string,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof open>>> {
  signal?.throwIfAborted();
  const openPromise = open(filePath, 'r');
  if (!signal) return openPromise;
  let settled = false;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      // The `openPromise` fulfillment handler owns closing any late handle so
      // `handle.close()` is invoked exactly once.
      reject(createSidecarAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    openPromise.then(
      (handle) => {
        signal.removeEventListener('abort', onAbort);
        if (settled || signal.aborted) {
          void handle.close().catch(() => undefined);
          if (!settled) {
            settled = true;
            reject(createSidecarAbortError(signal));
          }
          return;
        }
        settled = true;
        resolve(handle);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function readUtf8FileCapped(
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const handle = await openSidecarWithSignal(filePath, signal);
  const chunkSize = 64 * 1024;
  let pendingRead: Promise<unknown> | undefined;
  try {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (;;) {
      signal?.throwIfAborted();
      const remaining = maxBytes - totalBytes + 1;
      const toRead = Math.min(chunkSize, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const readPromise = handle.read(buf, 0, toRead, null);
      pendingRead = readPromise;
      const { bytesRead } = await awaitSidecarWithSignal(readPromise, signal);
      pendingRead = undefined;
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new SidebarItemGroupsFileTooLargeError(maxBytes);
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    signal?.throwIfAborted();
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } finally {
    await handle.close().catch(() => {
      if (pendingRead) {
        void pendingRead.finally(() => handle.close().catch(() => undefined));
      }
    });
  }
}

/** `readOnly` skips quarantining an unreadable file; its owner does that. */
export interface SidebarItemGroupsReadOptions {
  readOnly?: boolean;
  /** Optional cancellation signal checked between I/O stages and passed to file reads. */
  signal?: AbortSignal;
  /**
   * Optional byte cap enforced on the actual bytes read from a single open file
   * handle (used by `core.sidebar.group.list`, never by writers).
   */
  maxBytes?: number;
  /**
   * Runs just before an unreadable file is set aside; throwing leaves it and
   * its recovery copies as they were (CAN-8380).
   */
  beforeQuarantine?: () => void;
}

export async function readSidebarItemGroupsEnvelope(
  workspaceId: string,
  options?: SidebarItemGroupsReadOptions,
): Promise<unknown> {
  options?.signal?.throwIfAborted();
  const path = getSidebarItemGroupsFilePath(workspaceId);
  let text: string;
  try {
    text =
      options?.maxBytes !== undefined
        ? await readUtf8FileCapped(path, options.maxBytes, options.signal)
        : await readFile(path, {
            encoding: 'utf8',
            ...(options?.signal ? { signal: options.signal } : {}),
          });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      envelopes.delete(path);
      if (!options?.readOnly) writerReads.set(path, null);
      return undefined;
    }
    throw error;
  }
  options?.signal?.throwIfAborted();
  if (!options?.readOnly) writerReads.set(path, text);
  const cached = envelopes.get(path);
  if (cached?.text === text) return cached.value;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = {};
  }
  const parsed = parseSidebarItemGroupsFile(value, { liveItemIds: [] });
  if (parsed.status === 'malformed' || parsed.status === 'missing') {
    if (options?.readOnly) return undefined;
    options?.beforeQuarantine?.();
    await rename(path, `${path}.corrupt-${Date.now()}-${randomUUID()}`);
    await pruneDamagedCopies(
      damagedCopiesOf(path, '.corrupt-', { uniqueTail: true }),
    );
    envelopes.delete(path);
    writerReads.set(path, null);
    host().warn('sidebar_item_groups_unreadable');
    return undefined;
  }
  envelopes.set(path, { text, value });
  return value;
}

export async function readSidebarItemGroups(
  workspaceId: string,
  inventory: SidebarGroupInventory,
  options?: SidebarItemGroupsReadOptions,
): Promise<SidebarItemGroup[]> {
  return (await readSidebarItemGroupsViews(workspaceId, inventory, options))
    .groups;
}

export async function readSidebarItemGroupsViews(
  workspaceId: string,
  inventory: SidebarGroupInventory,
  options?: SidebarItemGroupsReadOptions,
): Promise<SidebarItemGroupViews> {
  const parsed = parseSidebarItemGroupsFile(
    await readSidebarItemGroupsEnvelope(workspaceId, options),
    sidebarGroupSavedReferenceInventory(inventory),
  );
  if (parsed.status === 'unsupported-version')
    throw new SidebarItemGroupsVersionError(parsed.version);
  const savedGroups = parsed.status === 'ok' ? parsed.value.groups : [];
  return {
    savedGroups,
    groups: currentSidebarItemGroupViews(savedGroups, inventory),
  };
}

export interface SidebarItemGroupsWriteOptions {
  /**
   * Runs once the new file is staged, just before it is installed and again
   * before each install retry; throwing abandons the write.
   */
  beforeInstall?: () => void;
  /** The caller already holds {@link withSidebarItemGroupsLock}. */
  locked?: boolean;
}

export async function writeSidebarItemGroups(
  workspaceId: string,
  groups: readonly SidebarItemGroup[],
  inventory: SidebarGroupInventory,
  options?: SidebarItemGroupsWriteOptions,
): Promise<void> {
  const path = getSidebarItemGroupsFilePath(workspaceId);
  // What this process decided from, taken before waiting for the lock.
  const decidedFrom = writerReads.get(path);
  const write = async (): Promise<void> => {
    // The other process wrote since this one read: refuse, never overwrite.
    if (decidedFrom !== undefined && (await currentText(path)) !== decidedFrom)
      throw new Error('Sidebar groups changed in another process. Try again.');
    await writeLocked(workspaceId, path, groups, inventory, options);
  };
  return options?.locked
    ? write()
    : withSidebarItemGroupsLock(workspaceId, write);
}

async function writeLocked(
  workspaceId: string,
  path: string,
  groups: readonly SidebarItemGroup[],
  inventory: SidebarGroupInventory,
  options?: SidebarItemGroupsWriteOptions,
): Promise<void> {
  // Refuse to overwrite future data, including data installed externally since
  // the preceding read. Transient I/O failures also abort the mutation.
  await readSidebarItemGroups(workspaceId, inventory);
  const value = {
    version: 1,
    groups: normalizeSidebarItemGroups(
      groups,
      sidebarGroupSavedReferenceInventory(inventory),
    ),
  };
  const text = JSON.stringify(value, null, 2);
  await mkdir(dirname(path), { recursive: true });
  await waitForE2eGroupWriteFence(path);
  const beforeInstall = options?.beforeInstall;
  await writeFileAtomically(path, text, {
    encoding: 'utf8',
    ...(beforeInstall && {
      beforeInstall: (): Promise<void> => {
        beforeInstall();
        return Promise.resolve();
      },
    }),
  });
  envelopes.set(path, { text, value });
  writerReads.set(path, text);
  pendingChanges.add(workspaceId);
}

/** Test-only fence around the real writer, never an alternate persistence path. */
async function waitForE2eGroupWriteFence(path: string): Promise<void> {
  if (
    typeof __CANOPY_E2E__ === 'undefined' ||
    !__CANOPY_E2E__ ||
    process.env.CANOPY_E2E_SIDEBAR_ITEM_GROUP_HOLD_WRITES !== '1'
  )
    return;
  const hold = `${path}.e2e-hold`;
  const entered = `${path}.e2e-entered`;
  const deadline = Date.now() + 10_000;
  let observed = false;
  try {
    for (;;) {
      try {
        await readFile(hold, 'utf8');
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') return;
        throw error;
      }
      if (!observed) {
        await writeFile(entered, '1', 'utf8');
        observed = true;
      }
      if (Date.now() >= deadline)
        throw new Error('Sidebar item groups test fence timed out');
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    if (observed) await rm(entered, { force: true });
  }
}

export interface SidebarGroupRegistryItem {
  id: string;
  pinned?: boolean;
  hidden?: boolean;
}

export interface SidebarGroupInventory extends SidebarItemGroupInventory {
  /** Saved owner IDs mapped to the live worktree ID they name. */
  savedReferenceToCurrentId: ReadonlyMap<string, string>;
}

export function sidebarGroupInventory(
  items: readonly SidebarGroupRegistryItem[],
  childIds: readonly string[] = [],
  workspaceId?: string,
  additionalLiveItemIds: readonly string[] = [],
): SidebarGroupInventory {
  const savedReferenceToCurrentId = new Map<string, string>();
  if (workspaceId !== undefined) {
    const itemIds = new Set([
      ...items.map((item) => item.id),
      ...additionalLiveItemIds,
    ]);
    for (const itemId of itemIds) {
      for (const savedId of worktreeSavedReferences(workspaceId, itemId))
        savedReferenceToCurrentId.set(savedId, itemId);
    }
  }
  return {
    liveItemIds: [...items.map((item) => item.id), ...additionalLiveItemIds],
    ineligibleItemIds: [
      ...childIds,
      ...items
        .filter((item) => item.pinned || item.hidden)
        .map((item) => item.id),
    ],
    savedReferenceToCurrentId,
  };
}

/** Expand the live/ineligible inventory only for saved-form protocol parsing. */
export function sidebarGroupSavedReferenceInventory(
  inventory: SidebarGroupInventory,
  additionalLiveItemIds: readonly string[] = [],
): SidebarItemGroupInventory {
  const liveItemIds = new Set([
    ...inventory.liveItemIds,
    ...additionalLiveItemIds,
  ]);
  const ineligibleItemIds = new Set(inventory.ineligibleItemIds);
  for (const [savedId, currentId] of inventory.savedReferenceToCurrentId) {
    if (!liveItemIds.has(currentId)) continue;
    liveItemIds.add(savedId);
    if (ineligibleItemIds.has(currentId)) ineligibleItemIds.add(savedId);
  }
  return {
    liveItemIds: Array.from(liveItemIds),
    ineligibleItemIds: Array.from(ineligibleItemIds),
  };
}

/** Project parsed saved references without changing their durable source form. */
export function currentSidebarItemGroupViews(
  savedGroups: readonly SidebarItemGroup[],
  inventory: SidebarGroupInventory,
  additionalLiveItemIds: readonly string[] = [],
): SidebarItemGroup[] {
  const currentInventory =
    additionalLiveItemIds.length === 0
      ? inventory
      : {
          ...inventory,
          liveItemIds: [
            ...new Set([...inventory.liveItemIds, ...additionalLiveItemIds]),
          ],
        };
  const projected = savedGroups.map((group) => {
    const memberIds: string[] = [];
    const seen = new Set<string>();
    for (const savedId of group.memberIds) {
      const currentId =
        inventory.savedReferenceToCurrentId.get(savedId) ?? savedId;
      if (seen.has(currentId)) continue;
      seen.add(currentId);
      memberIds.push(currentId);
    }
    const emptyAnchorId =
      group.emptyAnchorId === undefined
        ? undefined
        : (inventory.savedReferenceToCurrentId.get(group.emptyAnchorId) ??
          group.emptyAnchorId);
    return {
      ...group,
      ...(emptyAnchorId === undefined ? {} : { emptyAnchorId }),
      memberIds,
    };
  });
  return normalizeSidebarItemGroups(projected, currentInventory);
}

/** Keep an unchanged group's saved owner form; new/moved memberships stay current. */
export function preserveSidebarItemGroupSavedReferences(
  currentGroups: readonly SidebarItemGroup[],
  savedGroups: readonly SidebarItemGroup[],
  inventory: SidebarGroupInventory,
): SidebarItemGroup[] {
  const savedGroupsById = new Map(
    savedGroups.map((group) => [group.id, group]),
  );
  return currentGroups.map((group) => {
    const savedGroup = savedGroupsById.get(group.id);
    const savedMemberByCurrentId = new Map<string, string>();
    for (const savedId of savedGroup?.memberIds ?? []) {
      const currentId =
        inventory.savedReferenceToCurrentId.get(savedId) ?? savedId;
      if (!savedMemberByCurrentId.has(currentId))
        savedMemberByCurrentId.set(currentId, savedId);
    }
    const memberIds = group.memberIds.map(
      (currentId) => savedMemberByCurrentId.get(currentId) ?? currentId,
    );
    const savedAnchorId = savedGroup?.emptyAnchorId;
    const currentAnchorId = group.emptyAnchorId;
    const emptyAnchorId =
      savedAnchorId !== undefined &&
      (inventory.savedReferenceToCurrentId.get(savedAnchorId) ??
        savedAnchorId) === currentAnchorId
        ? savedAnchorId
        : currentAnchorId;
    return {
      ...group,
      ...(emptyAnchorId === undefined ? {} : { emptyAnchorId }),
      memberIds,
    };
  });
}

export interface SidebarItemGroupViews {
  /** Normalized groups in the representation parsed from disk. */
  savedGroups: SidebarItemGroup[];
  /** The same groups projected through saved worktree references. */
  groups: SidebarItemGroup[];
}
