import { createHash } from 'node:crypto';
import {
  CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES,
  CORE_WORKSPACE_ITEM_KINDS,
  CORE_WORKSPACE_ITEM_RESOURCE,
  CoworkFolderMissingSchema,
  type CanopyErrorKind,
  type CanopyInstructionHandler,
  type CanopyQueryHandler,
  type CoreWorkspaceItem,
  type CoreWorkspaceItemImportErrorCode,
  type CoreWorkspaceItemImportOutcome,
  type CoreWorkspaceItemImportParams,
  type CoreWorkspaceItemImportResult,
  type CoreWorkspaceItemImportSource,
  type CoreWorkspaceItemKind,
  type CoreWorkspaceItemListResult,
  type CoreWorkspaceItemReadErrorCode,
  type CoreWorkspaceItemSourceError,
  type CoreWorkspaceItemSourceErrorCode,
  type CoreWorkspaceItemDeleteParams,
  type CoreWorkspaceItemDeleteResult,
  type CoreWorkspaceItemUpsertErrorCode,
  type CoreWorkspaceItemUpsertParams,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  decodeWorkspaceItemId,
  encodeStoredWorkspaceItemId,
  isAddressableWorkspaceItemScope,
  workspaceItemRefMatches,
  type CoreWorkspaceItemExactBinding,
  type CoreWorkspaceItemRef,
  type CoreWorkspaceItemScope,
} from './workspace-item-ids';

/*
 * `core.workspace.item.*` on one handler set that routes by kind. CAN-4105
 * serves `attachment` and the import; CAN-4152 adds `note` and `prompt`
 * providers (and the upsert/delete instructions) to the same router, with no
 * change to the get or list contract.
 */

/** How the host classifies a scope's workspace; shared by every kind. */
export type CoreWorkspaceItemScopeClass =
  /** A single- or multi-repository workspace. */
  | 'code'
  /** A Cowork or App Advisor workspace. */
  | 'workEntry'
  /** The read-only shared-container viewer. */
  | 'viewer';

/** Host port that resolves and validates scopes for every item kind. */
export interface CoreWorkspaceItemScopeHost {
  /** Validates the scope's IDs (throwing) and classifies its workspace. */
  classify(scope: CoreWorkspaceItemScope): CoreWorkspaceItemScopeClass;
  /** Whether a classify error rejected an ID. */
  isInvalidScope(error: unknown): boolean;
}

/** An admitted scope: its IDs fit and the host accepted them. */
export interface CoreWorkspaceItemAdmittedScope extends CoreWorkspaceItemScope {
  readonly scopeClass: CoreWorkspaceItemScopeClass;
}

/** The read side of one item kind, behind the shared scope admission. */
export interface CoreWorkspaceItemProvider {
  /**
   * The store the scope keeps this kind in, or null when the scope holds
   * none. Stable per store, so it can key locks.
   */
  storeKey(scope: CoreWorkspaceItemAdmittedScope): string | null;
  /**
   * Prepare a read listing, resolving canonical workspace ID before store
   * access. `generation`, when set, names the workspace instance; list
   * cursors bind to it.
   */
  prepareRead?: (scope: CoreWorkspaceItemAdmittedScope) => Promise<{
    readonly workspaceId: string;
    readonly generation?: string;
    readonly read: () => Promise<readonly CoreWorkspaceItem[]>;
  }>;
  /** Every item of the kind in the scope, in its listing order. */
  list(
    scope: CoreWorkspaceItemAdmittedScope,
  ): Promise<readonly CoreWorkspaceItem[]>;
  /** The item a decoded ID names, or null when it does not exist. */
  get(
    ref: CoreWorkspaceItemRef,
    scope: CoreWorkspaceItemAdmittedScope,
  ): Promise<CoreWorkspaceItem | null>;
  /**
   * Create (`ref` null) or update an item at `expectedRevision`, returning it
   * as read back. Kinds without it answer `kindUnavailable` to `upsert`.
   * A call aborted before its write starts throws `cancelled`, writing nothing.
   * Once the write lands it calls `commit` with a read-back that writes
   * nothing, so a same-key repeat never writes twice.
   */
  upsert?(
    scope: CoreWorkspaceItemAdmittedScope,
    ref: CoreWorkspaceItemRef | null,
    expectedRevision: number | null,
    write: CoreWorkspaceItemWrite,
    signal: AbortSignal,
    commit: CoreWorkspaceItemReplayCommit<CoreWorkspaceItem>,
  ): Promise<CoreWorkspaceItem>;
  /**
   * Delete an item at `expectedRevision`; kinds without it answer
   * `kindUnavailable`. Aborts as `upsert` does.
   */
  delete?(
    ref: CoreWorkspaceItemRef,
    scope: CoreWorkspaceItemAdmittedScope,
    expectedRevision: number,
    signal: AbortSignal,
  ): Promise<void>;
  supportsDelete?(scope: CoreWorkspaceItemScope): boolean;
}

/** The written fields of a text item `upsert`. */
export interface CoreWorkspaceItemWrite {
  readonly title: string;
  readonly content: string;
  readonly originWorktreeId: string | null;
}

/** One top-level file of an attachments store, as its host lists it. */
export interface CoreWorkspaceAttachmentEntry {
  readonly name: string;
  readonly sizeBytes: number;
  /** RFC 3339; the file's creation time. */
  readonly createdAt: string;
}

export type CoreWorkspaceAttachmentImportSource =
  | { readonly kind: 'host'; readonly handle: string }
  | {
      readonly kind: 'item';
      readonly scope: CoreWorkspaceItemAdmittedScope;
      readonly name: string;
    }
  | {
      readonly kind: 'inline';
      readonly filename: string;
      readonly bytes: Uint8Array;
    };

/** Attachment host failures the core tells apart; anything else is by errno. */
export type CoreWorkspaceAttachmentHostFailure =
  | 'unknownHandle'
  | 'filenameInvalid';

/**
 * Host port for attachment stores. The host resolves each store from trusted
 * state and stays the writer; params never carry its paths.
 */
export interface CoreWorkspaceAttachmentsHost {
  /**
   * When true, `worktreeId: null` scopes are passed through to `host.storeKey`
   * even when synchronous `scopes.classify` returned `code` (used by the
   * daemon host, which resolves Cowork vs code workspaces asynchronously from
   * W5 records and `cowork-migration.json`).
   */
  readonly supportsWorkspaceLevelAttachments?: boolean;
  /**
   * Prepare a read-side listing, resolving workspace-level scopes and
   * canonical workspace ID. An exact-workspace store also names its
   * `generation`, which the read re-checks after enumeration.
   */
  prepareRead?: (
    scope: CoreWorkspaceItemAdmittedScope,
    exactOnly?: boolean,
  ) => Promise<{
    readonly workspaceId: string;
    readonly exactWorkspace?: true;
    readonly generation?: string;
    readonly read: () => Promise<readonly CoreWorkspaceAttachmentEntry[]>;
  }>;
  /** An opaque key for the scope's store (the core decides when one exists). */
  storeKey(scope: CoreWorkspaceItemAdmittedScope): string | null;
  /** The store's top-level files, newest first; a missing store is empty. */
  list(
    scope: CoreWorkspaceItemAdmittedScope,
  ): Promise<readonly CoreWorkspaceAttachmentEntry[]>;
  /** Copy one source into the scope's store under a fresh unique name. */
  importSource(
    scope: CoreWorkspaceItemAdmittedScope,
    source: CoreWorkspaceAttachmentImportSource,
    signal?: AbortSignal,
  ): Promise<CoreWorkspaceAttachmentEntry>;
  /** Delete one stored attachment by its exact file name. */
  delete?(scope: CoreWorkspaceItemAdmittedScope, name: string): Promise<void>;
  /**
   * Atomic lookup + revision check + delete under the host's own store lock.
   * Returns `true` when deleted, `false` when genuinely absent (after verifying
   * store/root integrity).
   */
  deleteByRef?(
    ref: CoreWorkspaceItemRef,
    scope: CoreWorkspaceItemAdmittedScope,
    expectedRevision: number,
    signal: AbortSignal,
  ): Promise<boolean>;
  classifyFailure(error: unknown): CoreWorkspaceAttachmentHostFailure | null;
  /**
   * Refuses an import the host's policy denies for the scope, before an
   * idempotent replay answers, so a replayed result reaches only a caller a
   * fresh import would serve. Absent, every admitted scope may import.
   */
  authorizeImport?(scope: CoreWorkspaceItemScope): Promise<void>;
  supportsDelete?(scope: CoreWorkspaceItemScope): boolean;
  deleteEntry?(
    scope: CoreWorkspaceItemAdmittedScope,
    name: string,
  ): Promise<boolean>;
}

export interface CoreWorkspaceItemHandlerOptions {
  readonly scopes: CoreWorkspaceItemScopeHost;
  readonly attachments: CoreWorkspaceAttachmentsHost;
  /** Providers for the other kinds (CAN-4152). */
  readonly providers?: Partial<
    Record<
      Exclude<CoreWorkspaceItemKind, 'attachment'>,
      CoreWorkspaceItemProvider
    >
  >;
  /** Import keys replayed in memory; defaults to 256. */
  readonly replayLimit?: number;
}

export interface CoreWorkspaceItemHandlers {
  queries: {
    'core.workspace.item.get': CanopyQueryHandler<
      'core.workspace.item.get',
      CanopyHandlerContext
    >;
    'core.workspace.item.list': CanopyQueryHandler<
      'core.workspace.item.list',
      CanopyHandlerContext
    >;
  };
  instructions: {
    'core.workspace.item.import': CanopyInstructionHandler<
      'core.workspace.item.import',
      CanopyHandlerContext
    >;
    'core.workspace.item.upsert': CanopyInstructionHandler<
      'core.workspace.item.upsert',
      CanopyHandlerContext
    >;
    'core.workspace.item.delete': CanopyInstructionHandler<
      'core.workspace.item.delete',
      CanopyHandlerContext
    >;
  };
}

const NEVER = { kind: 'never' } as const;
export const CORE_WORKSPACE_ITEM_REPLAY_LIMIT = 256;

export type CoreWorkspaceItemErrorCode =
  | CoreWorkspaceItemReadErrorCode
  | CoreWorkspaceItemImportErrorCode
  | CoreWorkspaceItemUpsertErrorCode;

export function workspaceItemError(
  kind: CanopyErrorKind,
  code: CoreWorkspaceItemErrorCode,
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError({ kind, code, message, retry: NEVER }, cause);
}

/**
 * Shared scope admission: the ID bound, the host's ID validation and the
 * viewer refusal (`scopeUnavailable` for reads, `readOnlyScope` for writes),
 * the same for every kind.
 */
export function admitWorkspaceItemScope(
  scopes: CoreWorkspaceItemScopeHost,
  scope: CoreWorkspaceItemScope,
  kind: CoreWorkspaceItemKind,
  access: 'read' | 'write',
): CoreWorkspaceItemAdmittedScope {
  if (!isAddressableWorkspaceItemScope(scope, kind))
    throw workspaceItemError(
      'invalid_argument',
      'core.workspace.item.invalidScope',
      'The workspace and worktree IDs are too long to address items.',
    );
  let scopeClass: CoreWorkspaceItemScopeClass;
  try {
    scopeClass = scopes.classify(scope);
  } catch (error) {
    if (!scopes.isInvalidScope(error)) throw error;
    const message =
      error instanceof Error && error.message
        ? error.message.slice(0, 4_096)
        : 'The workspace or worktree ID is invalid.';
    throw workspaceItemError(
      'invalid_argument',
      'core.workspace.item.invalidScope',
      message,
      error,
    );
  }
  if (scopeClass === 'viewer')
    throw access === 'read'
      ? workspaceItemError(
          'capability_unavailable',
          'core.workspace.item.scopeUnavailable',
          'Items in this workspace cannot be read through this operation.',
        )
      : workspaceItemError(
          'failed_precondition',
          'core.workspace.item.readOnlyScope',
          'This workspace is read-only.',
        );
  return {
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    scopeClass,
  };
}

export function workspaceItemNotFound(): CanopyOperationError {
  return workspaceItemError(
    'not_found',
    'core.workspace.item.notFound',
    'The workspace item does not exist.',
  );
}

export function workspaceItemRevisionConflict(
  currentRevision: number,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.workspace.item.revisionConflict',
    message: 'The workspace item changed. Refresh it and try again.',
    details: { currentRevision },
    retry: { kind: 'after_refresh', resource: CORE_WORKSPACE_ITEM_RESOURCE },
  });
}

function kindUnavailable(kind: CoreWorkspaceItemKind): CanopyOperationError {
  return workspaceItemError(
    'capability_unavailable',
    'core.workspace.item.kindUnavailable',
    `Workspace items of kind ${kind} are not available.`,
  );
}

function attachmentItem(
  scope: CoreWorkspaceItemScope & CoreWorkspaceItemExactBinding,
  entry: CoreWorkspaceAttachmentEntry,
): CoreWorkspaceItem {
  const itemId = encodeStoredWorkspaceItemId({
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    kind: 'attachment',
    name: entry.name,
    exactWorkspace: scope.exactWorkspace,
    generation: scope.generation,
  });
  // Admission bounds the scope, and a listed file always has a name.
  if (itemId === null) throw new Error('Unaddressable attachment.');
  // Attachments are write-once: one revision, created when last updated.
  return {
    itemId,
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    kind: 'attachment',
    title: entry.name,
    content: null,
    artifactId: null,
    mediaType: null,
    sizeBytes: entry.sizeBytes,
    origin: {},
    revision: 0,
    createdAt: entry.createdAt,
    updatedAt: entry.createdAt,
  };
}

export interface CoreWorkspaceAttachmentProvider extends CoreWorkspaceItemProvider {
  findEntry(
    ref: CoreWorkspaceItemRef,
    scope: CoreWorkspaceItemAdmittedScope,
  ): Promise<CoreWorkspaceAttachmentEntry | null>;
}

/** The `attachment` provider over the host's stores. */
export function createAttachmentItemProvider(
  host: CoreWorkspaceAttachmentsHost,
): CoreWorkspaceAttachmentProvider {
  // A code workspace keeps attachments per worktree only unless the host
  // resolves workspace-level Cowork scopes asynchronously.
  const storeKey = (scope: CoreWorkspaceItemAdmittedScope): string | null =>
    scope.worktreeId === null &&
    scope.scopeClass !== 'workEntry' &&
    !host.supportsWorkspaceLevelAttachments
      ? null
      : host.storeKey(scope);
  const findEntry = async (
    ref: CoreWorkspaceItemRef,
    scope: CoreWorkspaceItemAdmittedScope,
  ): Promise<CoreWorkspaceAttachmentEntry | null> => {
    // FU-L6-S21A-6: an exact ID binds one workspace instance, which only a
    // host's prepared read can verify; the legacy store lookup may follow a
    // migration alias, so it names no item here.
    if (ref.exactWorkspace || storeKey(scope) === null) return null;
    const entries = await host.list(scope);
    return (
      entries.find((entry) => workspaceItemRefMatches(ref, entry.name)) ?? null
    );
  };
  const hostPrepareRead = host.prepareRead;
  return {
    storeKey,
    findEntry,
    supportsDelete: (scope) =>
      Boolean(
        host.deleteByRef !== undefined ||
        host.delete !== undefined ||
        (host.deleteEntry !== undefined && host.supportsDelete?.(scope)),
      ),
    async delete(ref, scope, expectedRevision, signal) {
      if (
        !host.deleteByRef &&
        !host.delete &&
        (!host.deleteEntry || !host.supportsDelete?.(scope))
      )
        throw kindUnavailable('attachment');
      if (signal.aborted) throw canopyCancelledError();
      if (host.deleteByRef) {
        if (!(await host.deleteByRef(ref, scope, expectedRevision, signal))) {
          throw workspaceItemNotFound();
        }
        return;
      }
      const entry = await findEntry(ref, scope);
      if (!entry) throw workspaceItemNotFound();
      if (expectedRevision !== 0) throw workspaceItemRevisionConflict(0);
      if (signal.aborted) throw canopyCancelledError();
      if (host.deleteEntry && host.supportsDelete?.(scope)) {
        if (!(await host.deleteEntry(scope, entry.name)))
          throw workspaceItemNotFound();
      } else {
        await host.delete?.(scope, entry.name);
      }
    },
    ...(hostPrepareRead
      ? {
          async prepareRead(scope) {
            const res = await hostPrepareRead(scope);
            const s = { ...scope, ...res };
            return {
              workspaceId: res.workspaceId,
              ...(res.exactWorkspace ? { generation: res.generation } : {}),
              read: async () =>
                (await res.read()).map((e) => attachmentItem(s, e)),
            };
          },
        }
      : {}),
    async list(scope) {
      if (storeKey(scope) === null) return [];
      return (await host.list(scope)).map((entry) =>
        attachmentItem(scope, entry),
      );
    },
    async get(ref, scope) {
      if (hostPrepareRead) {
        const res = await hostPrepareRead(scope, ref.exactWorkspace);
        // FU-L6-S21A-5: an exact ID names only the instance it was listed from.
        if (
          ref.exactWorkspace &&
          (!res.exactWorkspace || res.generation !== ref.generation)
        )
          return null;
        const e = (await res.read()).find((x) =>
          workspaceItemRefMatches(ref, x.name),
        );
        return e ? attachmentItem({ ...scope, ...res }, e) : null;
      }
      const entry = await findEntry(ref, scope);
      return entry ? attachmentItem(scope, entry) : null;
    },
  };
}

export function workspaceItemListCursorDigest(
  scope: CoreWorkspaceItemScope & { readonly generation?: string },
  kinds: readonly CoreWorkspaceItemKind[],
): string {
  const bound: unknown[] = [scope.workspaceId, scope.worktreeId, kinds];
  // A Cowork list binds its workspace instance too (FU-L6-S21A-5).
  if (scope.generation !== undefined) bound.push(scope.generation);
  return createHash('sha256')
    .update(JSON.stringify(bound))
    .digest('hex')
    .slice(0, 16);
}

export function readWorkspaceItemListCursor(
  cursor: string | null,
  digest?: string,
): number {
  if (cursor === null) return 0;
  const match = /^c1\.([0-9a-f]{16})\.(0|[1-9][0-9]{0,8})$/.exec(cursor);
  if (!match || (digest !== undefined && match[1] !== digest))
    throw workspaceItemError(
      'invalid_argument',
      'core.workspace.item.invalidCursor',
      'The cursor does not belong to this list.',
    );
  return Number(match[2]);
}

const SOURCE_FAILURES: Record<
  CoreWorkspaceItemSourceErrorCode,
  { kind: CanopyErrorKind; message: string }
> = {
  'core.workspace.item.invalidItemId': {
    kind: 'invalid_argument',
    message: 'The source item ID is malformed.',
  },
  'core.workspace.item.kindUnavailable': {
    kind: 'capability_unavailable',
    message: 'Only attachment items can be imported.',
  },
  'core.workspace.item.sourceNotFound': {
    kind: 'not_found',
    message: 'The import source does not exist.',
  },
  'core.workspace.item.sourceNotFile': {
    kind: 'invalid_argument',
    message: 'The import source is not a regular file.',
  },
  'core.workspace.item.sourceAccessDenied': {
    kind: 'permission_denied',
    message: 'The import source cannot be read.',
  },
  'core.workspace.item.filenameInvalid': {
    kind: 'invalid_argument',
    message: 'The source file name cannot be stored.',
  },
  'core.workspace.item.writeFailed': {
    kind: 'internal',
    message: 'The attachment could not be written.',
  },
};

function failed(
  code: CoreWorkspaceItemSourceErrorCode,
): CoreWorkspaceItemImportOutcome {
  const error: CoreWorkspaceItemSourceError = {
    code,
    ...SOURCE_FAILURES[code],
  };
  return { status: 'failed', error };
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

// By errno; the copy reports source and target failures alike, so a
// target-side EACCES also reads as an unreadable source.
function sourceFailureCode(
  error: unknown,
  host: CoreWorkspaceAttachmentsHost,
): CoreWorkspaceItemSourceErrorCode {
  const failure = host.classifyFailure(error);
  if (failure === 'unknownHandle') return 'core.workspace.item.sourceNotFound';
  if (failure === 'filenameInvalid')
    return 'core.workspace.item.filenameInvalid';
  switch (errnoCode(error)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'core.workspace.item.sourceNotFound';
    // macOS copyfile reports a directory source as ENOTSUP.
    case 'EISDIR':
    case 'ENOTSUP':
      return 'core.workspace.item.sourceNotFile';
    case 'EACCES':
    case 'EPERM':
      return 'core.workspace.item.sourceAccessDenied';
    default:
      return 'core.workspace.item.writeFailed';
  }
}

/**
 * Marks a keyed call's effect as landed. `finish` completes the call without
 * repeating the effect, for a same-key repeat after the call still failed.
 */
export type CoreWorkspaceItemReplayCommit<Result> = (
  finish: () => Promise<Result>,
) => void;

export interface CoreWorkspaceItemReplayCache<Result> {
  /**
   * Run a keyed instruction once per principal and key: a repeat with the
   * same params returns the first result, other params fail with
   * `conflict` / `idempotencyKeyReused`. A refused call frees its key; one
   * that failed after `commit` keeps it, and a repeat runs only `finish`.
   */
  run(
    context: Pick<CanopyHandlerContext, 'caller' | 'metadata'>,
    params: unknown,
    execute: (commit: CoreWorkspaceItemReplayCommit<Result>) => Promise<Result>,
  ): Promise<Result>;
}

interface ReplayEntry<Result> {
  readonly fingerprint: string;
  /** Null after a committed call failed, until a repeat runs `finish`. */
  result: Promise<Result> | null;
  finish: (() => Promise<Result>) | null;
}

/** A partial write whose failure must replay without repeating the effect. */
export class WorkspaceItemAppliedError extends CanopyOperationError {}

/** The in-memory replay rule shared by the item instructions. */
export function createWorkspaceItemReplayCache<Result>(
  limit = CORE_WORKSPACE_ITEM_REPLAY_LIMIT,
): CoreWorkspaceItemReplayCache<Result> {
  const entries = new Map<string, ReplayEntry<Result>>();
  const track = (
    key: string,
    entry: ReplayEntry<Result>,
    result: Promise<Result>,
  ): Promise<Result> => {
    entry.result = result;
    result.catch((error: unknown) => {
      if (error instanceof WorkspaceItemAppliedError) return;
      if (entries.get(key) !== entry || entry.result !== result) return;
      if (entry.finish) entry.result = null;
      else entries.delete(key);
    });
    return result;
  };
  return {
    run(context, params, execute) {
      const idempotencyKey = context.metadata.idempotencyKey;
      // The dispatcher refuses a keyed instruction without a key first.
      if (typeof idempotencyKey !== 'string') return execute(() => undefined);
      const key = JSON.stringify([context.caller.principalId, idempotencyKey]);
      // A digest, so an entry never keeps a second copy of large params.
      const fingerprint = createHash('sha256')
        .update(JSON.stringify(params))
        .digest('base64url');
      const existing = entries.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint)
          return Promise.reject(
            workspaceItemError(
              'conflict',
              'core.workspace.item.idempotencyKeyReused',
              'This idempotency key was used with different params.',
            ),
          );
        if (existing.result) return existing.result;
        if (existing.finish) return track(key, existing, existing.finish());
      }
      const entry: ReplayEntry<Result> = {
        fingerprint,
        result: null,
        finish: null,
      };
      const result = execute((finish) => {
        entry.finish = finish;
      });
      entries.set(key, entry);
      while (entries.size > limit) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      return track(key, entry, result);
    },
  };
}

export function createCoreWorkspaceItemHandlers(
  options: CoreWorkspaceItemHandlerOptions,
): CoreWorkspaceItemHandlers {
  const { scopes, attachments: host } = options;
  const attachmentProvider = createAttachmentItemProvider(host);
  const provider = (
    kind: CoreWorkspaceItemKind,
  ): CoreWorkspaceItemProvider | undefined =>
    kind === 'attachment' ? attachmentProvider : options.providers?.[kind];
  const imports = createWorkspaceItemReplayCache<CoreWorkspaceItemImportResult>(
    options.replayLimit,
  );

  /** Resolves `null`, deciding nothing, when the call is already aborted. */
  const importOne = async (
    scope: CoreWorkspaceItemAdmittedScope,
    source: CoreWorkspaceItemImportSource,
    signal: AbortSignal,
    hasCommitted: boolean,
  ): Promise<CoreWorkspaceItemImportOutcome | null> => {
    if (signal.aborted) return null;
    let hostSource: CoreWorkspaceAttachmentImportSource;
    if (source.kind === 'host') hostSource = source;
    else if (source.kind === 'inline') {
      const bytes = Buffer.from(source.dataBase64, 'base64');
      if (bytes.byteLength > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES)
        return failed('core.workspace.item.writeFailed');
      hostSource = {
        kind: 'inline',
        filename: source.filename,
        bytes,
      };
    } else {
      const ref = decodeWorkspaceItemId(source.itemId);
      if (!ref) return failed('core.workspace.item.invalidItemId');
      if (ref.kind !== 'attachment')
        return failed('core.workspace.item.kindUnavailable');
      let entry: CoreWorkspaceAttachmentEntry | null = null;
      let sourceScope: CoreWorkspaceItemAdmittedScope | null = null;
      try {
        sourceScope = admitWorkspaceItemScope(
          scopes,
          ref,
          'attachment',
          'read',
        );
        entry = await attachmentProvider.findEntry(ref, sourceScope);
      } catch {
        // An unreadable or invalid source scope has no such item.
      }
      if (signal.aborted) return null;
      if (!entry || !sourceScope)
        return failed('core.workspace.item.sourceNotFound');
      hostSource = { kind: 'item', scope: sourceScope, name: entry.name };
    }
    try {
      const entry = await host.importSource(scope, hostSource, signal);
      return { status: 'imported', item: attachmentItem(scope, entry) };
    } catch (error) {
      if (error instanceof CanopyOperationError) {
        if (error.payload.kind === 'cancelled') {
          if (hasCommitted) return null;
          throw error;
        }
        // Before any source has landed, rethrow typed operation errors (such as
        // coworkFolderMissing or unsupportedScope) directly and free the key.
        // Once an earlier source has committed, record a typed failed outcome
        // so the remaining sources become `notAttempted` and the replay cache
        // retains the committed prefix.
        if (!hasCommitted) throw error;
        // A folder lost mid-batch keeps the `writeFailed` source code that
        // version 1 readers accept and carries its recovery details.
        const parsed =
          error.payload.code === 'core.workspace.item.coworkFolderMissing'
            ? CoworkFolderMissingSchema.safeParse(error.payload.details)
            : null;
        if (parsed?.success)
          return {
            status: 'failed',
            error: {
              kind: error.payload.kind,
              code: 'core.workspace.item.writeFailed',
              message:
                error.payload.message.slice(0, 2_048) ||
                SOURCE_FAILURES['core.workspace.item.writeFailed'].message,
              details: parsed.data,
            },
          };
        return {
          status: 'failed',
          error: {
            kind: error.payload.kind,
            code: 'core.workspace.item.writeFailed',
            message:
              error.payload.message.slice(0, 2_048) ||
              SOURCE_FAILURES['core.workspace.item.writeFailed'].message,
          },
        };
      }
      return failed(sourceFailureCode(error, host));
    }
  };

  const runImport = async (
    params: CoreWorkspaceItemImportParams,
    signal: AbortSignal,
  ): Promise<CoreWorkspaceItemImportResult> => {
    const scope = admitWorkspaceItemScope(
      scopes,
      { workspaceId: params.workspaceId, worktreeId: params.worktreeId },
      'attachment',
      'write',
    );
    if (attachmentProvider.storeKey(scope) === null)
      throw workspaceItemError(
        'failed_precondition',
        'core.workspace.item.unsupportedScope',
        'This scope does not hold attachments.',
      );
    const outcomes: CoreWorkspaceItemImportOutcome[] = [];
    let stopped = false;
    let hasCommitted = false;
    for (const source of params.sources) {
      // The copy in flight completes; the key replays what landed.
      const outcome: CoreWorkspaceItemImportOutcome | null = stopped
        ? null
        : await importOne(scope, source, signal, hasCommitted);
      if (outcome === null && outcomes.length === 0)
        throw canopyCancelledError();
      outcomes.push(outcome ?? { status: 'notAttempted' });
      if (outcome?.status === 'imported') hasCommitted = true;
      stopped ||= outcome === null || outcome.status === 'failed';
    }
    return { outcomes };
  };

  const upserts = createWorkspaceItemReplayCache<CoreWorkspaceItem>(
    options.replayLimit,
  );
  const deletes = createWorkspaceItemReplayCache<CoreWorkspaceItemDeleteResult>(
    options.replayLimit,
  );

  const runUpsert = async (
    params: CoreWorkspaceItemUpsertParams,
    signal: AbortSignal,
    commit: CoreWorkspaceItemReplayCommit<CoreWorkspaceItem>,
  ): Promise<CoreWorkspaceItem> => {
    const kindProvider = provider(params.kind);
    if (!kindProvider?.upsert) throw kindUnavailable(params.kind);
    const requested = {
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
    };
    const scope = admitWorkspaceItemScope(
      scopes,
      requested,
      params.kind,
      'write',
    );
    if (kindProvider.storeKey(scope) === null)
      throw workspaceItemError(
        'failed_precondition',
        'core.workspace.item.unsupportedScope',
        `This scope does not hold ${params.kind} items.`,
      );
    if (params.content === null || params.artifactId !== null)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'A note or prompt needs string content and no artifactId.',
        retry: NEVER,
      });
    if ((params.itemId === null) !== (params.expectedRevision === null))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message:
          'An update needs both itemId and expectedRevision; a create needs neither.',
        retry: NEVER,
      });
    let ref: CoreWorkspaceItemRef | null = null;
    if (params.itemId !== null) {
      ref = decodeWorkspaceItemId(params.itemId);
      if (
        !ref ||
        ref.kind !== params.kind ||
        ref.workspaceId !== requested.workspaceId ||
        ref.worktreeId !== requested.worktreeId
      )
        throw workspaceItemError(
          'invalid_argument',
          'core.workspace.item.invalidItemId',
          'The item ID is malformed or names another kind or scope.',
        );
    }
    return kindProvider.upsert(
      scope,
      ref,
      params.expectedRevision,
      {
        title: params.title,
        content: params.content,
        originWorktreeId: params.originWorktreeId,
      },
      signal,
      commit,
    );
  };

  const runDelete = async (
    { itemId, expectedRevision }: CoreWorkspaceItemDeleteParams,
    signal: AbortSignal,
  ): Promise<CoreWorkspaceItemDeleteResult> => {
    const ref = decodeWorkspaceItemId(itemId);
    if (!ref)
      throw workspaceItemError(
        'invalid_argument',
        'core.workspace.item.invalidItemId',
        'The item ID is malformed.',
      );
    const kindProvider = provider(ref.kind);
    if (!kindProvider?.delete || kindProvider.supportsDelete?.(ref) === false)
      throw kindUnavailable(ref.kind);
    const scope = admitWorkspaceItemScope(scopes, ref, ref.kind, 'write');
    if (kindProvider.storeKey(scope) === null) throw workspaceItemNotFound();
    await kindProvider.delete(ref, scope, expectedRevision, signal);
    return { deleted: true };
  };

  return {
    queries: {
      'core.workspace.item.get': async ({ itemId }) => {
        const ref = decodeWorkspaceItemId(itemId);
        if (!ref)
          throw workspaceItemError(
            'invalid_argument',
            'core.workspace.item.invalidItemId',
            'The item ID is malformed.',
          );
        const kindProvider = provider(ref.kind);
        if (!kindProvider) throw kindUnavailable(ref.kind);
        const scope = admitWorkspaceItemScope(scopes, ref, ref.kind, 'read');
        const item =
          kindProvider.prepareRead || kindProvider.storeKey(scope) !== null
            ? await kindProvider.get(ref, scope)
            : null;
        if (!item)
          throw workspaceItemError(
            'not_found',
            'core.workspace.item.notFound',
            'The workspace item does not exist.',
          );
        return item;
      },
      'core.workspace.item.list': async ({
        workspaceId,
        worktreeId,
        kinds,
        cursor,
        limit,
      }): Promise<CoreWorkspaceItemListResult> => {
        const requested = { workspaceId, worktreeId };
        const ordered = CORE_WORKSPACE_ITEM_KINDS.filter((kind) =>
          kinds.includes(kind),
        );
        const resolvesRead = ordered.some(
          (kind) => provider(kind)?.prepareRead !== undefined,
        );
        let digest = workspaceItemListCursorDigest(requested, ordered);
        let offset = resolvesRead
          ? readWorkspaceItemListCursor(cursor)
          : readWorkspaceItemListCursor(cursor, digest);
        const providers = ordered.map((kind) => {
          const kindProvider = provider(kind);
          if (!kindProvider) throw kindUnavailable(kind);
          return kindProvider;
        });
        // `attachment` is the longest kind, so its bound covers every kind.
        const scope = admitWorkspaceItemScope(
          scopes,
          requested,
          'attachment',
          'read',
        );
        const prepared = new Map<
          CoreWorkspaceItemProvider,
          () => Promise<readonly CoreWorkspaceItem[]>
        >();
        if (resolvesRead) {
          let cursorScope: CoreWorkspaceItemScope & {
            readonly generation?: string;
          } = requested;
          for (const kindProvider of providers) {
            if (!kindProvider.prepareRead) continue;
            const res = await kindProvider.prepareRead(scope);
            cursorScope = {
              workspaceId: res.workspaceId,
              worktreeId,
              generation: res.generation,
            };
            prepared.set(kindProvider, res.read);
          }
          digest = workspaceItemListCursorDigest(cursorScope, ordered);
          offset = readWorkspaceItemListCursor(cursor, digest);
        }
        const items: CoreWorkspaceItem[] = [];
        for (const kindProvider of providers) {
          const readPrepared = prepared.get(kindProvider);
          if (readPrepared) items.push(...(await readPrepared()));
          else if (kindProvider.storeKey(scope) !== null)
            items.push(...(await kindProvider.list(scope)));
        }
        const end = offset + limit;
        return {
          items: items.slice(offset, end),
          nextCursor: end < items.length ? `c1.${digest}.${end}` : null,
        };
      },
    },
    instructions: {
      'core.workspace.item.import': async (params, context) => {
        await host.authorizeImport?.({
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
        });
        return imports.run(context, params, () =>
          runImport(params, context.signal),
        );
      },
      'core.workspace.item.upsert': (params, context) =>
        upserts.run(context, params, (commit) =>
          runUpsert(params, context.signal, commit),
        ),
      'core.workspace.item.delete': (params, context) =>
        deletes.run(context, params, () => runDelete(params, context.signal)),
    },
  };
}
