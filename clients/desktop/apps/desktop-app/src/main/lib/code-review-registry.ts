import { mkdir, readFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { randomUUID } from 'node:crypto';
import { parseCodeReviewScopeKey } from '@canopy/desktop-shared/types';
import { getCodeReviewRegistryFilePath } from './paths';
import { isErrnoException, isRecord } from './type-guards';
import { writeFileAtomically } from './atomic-file';
import {
  assertCodeReviewStorageWriter,
  withCodeReviewTargetLifecycle,
} from './code-review-storage-admission';

/**
 * The real project/worktree (logical target) a code-review chat scope runs
 * against. The sentinel scope uses `projectId = CODE_REVIEW_CHAT_PROJECT_ID`
 * and `worktreeId = <scopeKey>`, the chat-storage identity. The registry maps
 * `scopeKey -> ref`, so lookups never parse the key and accept every key
 * version (see `buildCodeReviewScopeKey`).
 */
export interface CodeReviewTargetRef {
  projectId: string;
  worktreeId: string;
}

export interface CodeReviewTargetEntry extends CodeReviewTargetRef {
  incarnation?: string;
  state?: 'active' | 'retiring';
  /**
   * Leaked, unattributable chats whose recorded owner was deleted (see
   * `detachCodeReviewTarget`). Never resolves, retires or re-attaches.
   * Builds before CAN-6848 PR 4 ignore it.
   */
  detached?: true;
}

export class CodeReviewTargetOwnershipError extends Error {
  public constructor(public readonly reason: 'owner_changed' | 'retiring') {
    super(`Code review target refused: ${reason}`);
    this.name = 'CodeReviewTargetOwnershipError';
  }
}

interface CodeReviewRegistryFile {
  version: 1;
  targets: Record<string, CodeReviewTargetEntry>;
}

function isCodeReviewTargetRef(value: unknown): value is CodeReviewTargetRef {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    (value.incarnation === undefined ||
      (typeof value.incarnation === 'string' &&
        value.incarnation.length > 0)) &&
    (value.state === undefined ||
      value.state === 'active' ||
      value.state === 'retiring') &&
    (value.detached === undefined || value.detached === true)
  );
}

function isCodeReviewRegistryFile(
  value: unknown,
): value is CodeReviewRegistryFile {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.targets)) {
    return false;
  }
  return Object.values(value.targets).every(isCodeReviewTargetRef);
}

function emptyRegistry(): CodeReviewRegistryFile {
  return { version: 1, targets: {} };
}

function parseRegistry(raw: string): CodeReviewRegistryFile {
  const parsed: unknown = JSON.parse(raw);
  if (isRecord(parsed) && parsed.version !== 1) {
    throw new Error('Code review registry has an unsupported version.');
  }
  if (!isCodeReviewRegistryFile(parsed)) {
    throw new Error('Code review registry contains invalid data.');
  }
  return parsed;
}

/**
 * Cache keyed by resolved path and last-modified time (ms).
 * `resolveWorktreeCwd` is synchronous and may be called per turn, so
 * the synchronous read below avoids re-parsing the (tiny) registry file unless
 * it has actually changed on disk.
 */
let cachedRegistry: {
  filePath: string;
  mtimeMs: number;
  file: CodeReviewRegistryFile;
} | null = null;

async function readRegistryText(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return JSON.stringify(emptyRegistry());
    }
    throw error;
  }
}

async function readRegistry(filePath: string): Promise<CodeReviewRegistryFile> {
  return parseRegistry(await readRegistryText(filePath));
}

let mutationQueue: Promise<void> = Promise.resolve();

function mutateRegistry(
  filePath: string,
  update: (
    current: CodeReviewRegistryFile,
    raw: string,
  ) => CodeReviewRegistryFile | string,
): Promise<void> {
  const operation = mutationQueue.then(async () => {
    try {
      assertCodeReviewStorageWriter(
        'code_review_registry',
        'main/lib/code-review-registry',
      );
      assertCodeReviewStorageWriter(
        'code_review_chats_dir',
        'main/lib/code-review-registry',
      );
      const raw = await readRegistryText(filePath);
      const next = update(parseRegistry(raw), raw);
      await mkdir(dirname(filePath), { recursive: true });
      await writeFileAtomically(
        filePath,
        typeof next === 'string' ? next : JSON.stringify(next, null, 2),
        {
          encoding: 'utf8',
          durable: true,
          admittedWriter: {
            namespace: 'code_review_registry',
            writer: 'electron_main',
            module: 'main/lib/code-review-registry',
          },
        },
      );
    } finally {
      // A failed post-install sync can leave the new file visible, not rolled back.
      cachedRegistry = null;
    }
  });
  mutationQueue = operation.catch(() => undefined);
  return operation;
}

/**
 * Holds registry mutations while namespace qualification captures and
 * republishes the registry. `operation` must not mutate the registry itself.
 */
export function withCodeReviewRegistryMutationsHeld<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const held = mutationQueue.then(operation);
  mutationQueue = held.then(
    () => undefined,
    () => undefined,
  );
  return held;
}

export async function registerCodeReviewTarget(
  scopeKey: string,
  ref: CodeReviewTargetRef,
): Promise<void> {
  const filePath = getCodeReviewRegistryFilePath();
  // Copy before waiting: callers cannot change ownership behind the lease.
  const owner = { projectId: ref.projectId, worktreeId: ref.worktreeId };
  const identity = parseCodeReviewScopeKey(scopeKey);
  if (identity.version === 2 && !sameOwner(identity.target, owner))
    throw new CodeReviewTargetOwnershipError('owner_changed');
  return withCodeReviewTargetLifecycle(filePath, scopeKey, async (waited) => {
    // Bounded lifecycle admission can precede reconciliation's row publication.
    const existing = await withCodeReviewRegistryMutationsHeld(async () =>
      ownTarget(await readRegistry(filePath), scopeKey),
    );
    if (existing && !sameOwner(existing, owner))
      throw new CodeReviewTargetOwnershipError('owner_changed');
    if (existing?.state === 'retiring') {
      if (waited) throw new CodeReviewTargetOwnershipError('retiring');
      // Approved q-18 policy: only the persisted retirement authorizes recovery.
      const { retireCodeReviewTarget } = await import('./code-review-cleanup');
      await retireCodeReviewTarget(filePath, scopeKey, existing);
    }
    await mutateRegistry(filePath, (current, raw) => {
      const target = ownTarget(current, scopeKey);
      if (target) {
        if (!sameOwner(target, owner))
          throw new CodeReviewTargetOwnershipError('owner_changed');
        if (target.state === 'retiring')
          throw new CodeReviewTargetOwnershipError('retiring');
        // Presence can follow an outcome-unknown flush. Reconfirm durability
        // without changing the incarnation, extensions or original bytes. A
        // detached row stays detached: this caller cannot attribute it either.
        return raw;
      }
      // Define an own key even when downlevel compilation would invoke __proto__.
      Object.defineProperty(current.targets, scopeKey, {
        value: { ...owner, incarnation: randomUUID(), state: 'active' },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return current;
    });
  });
}

function sameOwner(a: CodeReviewTargetRef, b: CodeReviewTargetRef): boolean {
  return a.projectId === b.projectId && a.worktreeId === b.worktreeId;
}

/**
 * A version 1 key that another target also builds. Registration replaced
 * these rows before CAN-6848, so the recorded owner alone does not attribute
 * the key's chats. A row whose owner is not one of the key's targets was not
 * written by the version 1 builder, so that collision does not apply to it.
 */
export function isAmbiguousHistoricalCodeReviewKey(
  scopeKey: string,
  owner: CodeReviewTargetRef,
): boolean {
  const identity = parseCodeReviewScopeKey(scopeKey);
  return (
    identity.version === 1 &&
    identity.candidates.length > 1 &&
    identity.candidates.some((candidate) => sameOwner(candidate, owner))
  );
}

function sameEntry(
  a: CodeReviewTargetEntry,
  b: CodeReviewTargetEntry,
): boolean {
  return (
    sameOwner(a, b) &&
    (a.incarnation ?? 'legacy') === (b.incarnation ?? 'legacy')
  );
}

/** Compare before any destructive effect, and again before retiring the row. */
export function markCodeReviewTargetRetiring(
  filePath: string,
  scopeKey: string,
  expected: CodeReviewTargetEntry,
): Promise<void> {
  return mutateRegistry(filePath, (current) => {
    const target = ownTarget(current, scopeKey);
    if (!target || !sameEntry(target, expected))
      throw new CodeReviewTargetOwnershipError('owner_changed');
    // A visible marker may follow an outcome-unknown flush. Reconfirm durability
    // on every retry before teardown, even if it already says retiring.
    target.state = 'retiring';
    target.incarnation ??= 'legacy';
    return current;
  });
}

/**
 * Keeps an ambiguous historical row and its chats when its recorded owner is
 * deleted, without letting it resolve: worktree ids are reused, so a later
 * worktree with the same ids would otherwise inherit them. Base removed the
 * row here, so lookups already found nothing.
 */
export function detachCodeReviewTarget(
  filePath: string,
  scopeKey: string,
  expected: CodeReviewTargetEntry,
): Promise<void> {
  return mutateRegistry(filePath, (current) => {
    const target = ownTarget(current, scopeKey);
    if (!target || !sameEntry(target, expected) || target.state === 'retiring')
      throw new CodeReviewTargetOwnershipError('owner_changed');
    // Rewritten on every retry to reconfirm an outcome-unknown flush.
    target.detached = true;
    return current;
  });
}

function ownTarget(
  file: CodeReviewRegistryFile,
  scopeKey: string,
): CodeReviewTargetEntry | null {
  return Object.prototype.hasOwnProperty.call(file.targets, scopeKey)
    ? file.targets[scopeKey]
    : null;
}

function withCurrentWorktreeId(ref: CodeReviewTargetRef): CodeReviewTargetRef {
  const worktreeId = worktreeIdForSavedReference(ref.projectId, ref.worktreeId);
  return worktreeId === ref.worktreeId ? ref : { ...ref, worktreeId };
}

function activeTarget(
  file: CodeReviewRegistryFile,
  scopeKey: string,
): CodeReviewTargetRef | null {
  const target = ownTarget(file, scopeKey);
  return target && target.state !== 'retiring' && target.detached !== true
    ? { projectId: target.projectId, worktreeId: target.worktreeId }
    : null;
}

export async function getCodeReviewTarget(
  scopeKey: string,
): Promise<CodeReviewTargetRef | null> {
  try {
    const target = activeTarget(
      await readRegistry(getCodeReviewRegistryFilePath()),
      scopeKey,
    );
    return target ? withCurrentWorktreeId(target) : null;
  } catch {
    // Lookup compatibility is permissive; mutation and cleanup reads are not.
    return null;
  }
}

/**
 * Synchronous registry read for `resolveWorktreeCwd`, which is synchronous.
 * Reads the tiny registry file via `readFileSync` and caches the parsed result
 * keyed by path and mtime so repeated cwd resolutions avoid re-reading and
 * re-parsing unless the registry changed.
 */
export function getCodeReviewTargetSync(
  scopeKey: string,
): CodeReviewTargetRef | null {
  const filePath = getCodeReviewRegistryFilePath();
  let mtimeMs: number;
  try {
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    cachedRegistry = null;
    return null;
  }

  if (
    !cachedRegistry ||
    cachedRegistry.filePath !== filePath ||
    cachedRegistry.mtimeMs !== mtimeMs
  ) {
    try {
      const raw = readFileSync(filePath, 'utf8');
      cachedRegistry = { filePath, mtimeMs, file: parseRegistry(raw) };
    } catch {
      cachedRegistry = null;
      return null;
    }
  }

  const target = activeTarget(cachedRegistry.file, scopeKey);
  return target ? withCurrentWorktreeId(target) : null;
}

/**
 * Whether the registry holds a row for this exact key, in any state: the
 * daemon serves its chats (CAN-9909 8a-H SC-5a, chat-code-review-registry.ts),
 * retiring and detached rows included, so one owner keeps them throughout.
 */
export function hasCodeReviewTargetRowSync(scopeKey: string): boolean {
  getCodeReviewTargetSync(scopeKey);
  return (
    cachedRegistry !== null && ownTarget(cachedRegistry.file, scopeKey) !== null
  );
}

/** Keep service admission closed after a failed cleanup, including restart. */
export function isCodeReviewTargetRetiringSync(scopeKey: string): boolean {
  getCodeReviewTargetSync(scopeKey);
  return (
    cachedRegistry !== null &&
    ownTarget(cachedRegistry.file, scopeKey)?.state === 'retiring'
  );
}

/**
 * Unknown ownership must reject cleanup, not masquerade as an empty sweep.
 * Entries are returned unprojected: retirement compares an entry with the
 * stored one, so callers resolve a saved worktree reference themselves.
 */
export async function listCodeReviewTargets(
  filePath = getCodeReviewRegistryFilePath(),
): Promise<Record<string, CodeReviewTargetEntry>> {
  return (await readRegistry(filePath)).targets;
}

/**
 * Strictly confirms that `scopeKey` is absent from an existing, valid v1
 * code-review registry file (CAN-9905). A missing, unreadable, or invalid
 * registry returns `false` so deferred sweeps never authorize deletion on an
 * unverified registry.
 */
export async function isCodeReviewTargetConfirmedAbsent(
  scopeKey: string,
  filePath = getCodeReviewRegistryFilePath(),
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return false;
  }
  try {
    const file = parseRegistry(raw);
    return !Object.prototype.hasOwnProperty.call(file.targets, scopeKey);
  } catch {
    return false;
  }
}

export async function removeCodeReviewTarget(
  scopeKey: string,
  expected: CodeReviewTargetEntry,
  filePath: string,
): Promise<void> {
  return mutateRegistry(filePath, (current) => {
    const target = ownTarget(current, scopeKey);
    if (!target || !sameEntry(target, expected) || target.state !== 'retiring')
      throw new CodeReviewTargetOwnershipError('owner_changed');
    delete current.targets[scopeKey];
    return current;
  });
}
