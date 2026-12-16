import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { types } from 'node:util';
import {
  CORE_PLAN_DETECTED_STORE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  DetectedPlanSchema,
  PLAN_ERROR_CODES,
  PLAN_GRANTS,
  type DetectedPlan,
} from '@canopy/protocol/canopy-core';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { ResolvedPlanDetectionRules } from '@canopy/protocol/plan-detection';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyDeadlineExceededError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { worktreeDataFenceKey } from '../filesystem/worktree-fence-key';
import { validateId } from '../identifiers';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import { isErrnoException } from '../w5/maintenance-guards';
import {
  readEveryWorktreeRow,
  worktreeIdOfRow,
  worktreeStorageKey,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import type {
  WorktreeDataScope,
  WorktreeDataWrite,
} from '../worktree-data-admission';
import {
  readWorkspaceIndex,
  type WorkspaceFileRead,
} from '../workspace/read-formats';
import {
  matchCandidatePaths,
  type DetectedPlanRepoRef,
} from './detected-plan-matcher';
import {
  parseDetectedPlansFile,
  readDetectedPlans,
  type DetectedPlanEntry,
  type DetectedPlansPathResolver,
} from './detected-plans-read';
import {
  createDetectedPlansWriter,
  type DetectedPlansRename,
} from './detected-plans-write';
export {
  createDetectedPlansWriter,
  type DetectedPlansRename,
  type DetectedPlansWriter,
} from './detected-plans-write';

export const CORE_PLAN_DETECTED_CALLER_GRANTS = [PLAN_GRANTS.read] as const;
/**
 * The detected-plan writes' grant, given only to the launching desktop's
 * proven peer: Electron main sends every scan and update (CAN-9910).
 */
export const CORE_PLAN_DETECTED_WRITE_CALLER_GRANTS = [
  PLAN_GRANTS.write,
] as const;

/** Each chat sentinel's refusal, worded as Electron main words it. */
const CHAT_SENTINEL_REFUSALS: ReadonlyMap<string, string> = new Map([
  ['plan-explore-chat', 'Plan-explore chats do not have detected plans'],
  ['code-review-chat', 'Code-review chats do not have detected plans'],
  [STANDALONE_CHAT_PROJECT_ID, 'Standalone chats do not have detected plans'],
]);

/** Matches desktop main's `READ_ONLY_SCOPE_ERROR`. */
const READ_ONLY_SCOPE_MESSAGE =
  'Shared-container recipient workspaces are read-only';

async function readIndexFile(path: string): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFile(path, 'utf8') };
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'unreadable' };
  }
}

/** Whether the data root's workspace index lists `projectId` as cowork. */
export async function isCoworkProject(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  const index = readWorkspaceIndex(
    await readIndexFile(join(dataRoot, 'workspaces', 'index.json')),
    () => undefined,
  );
  return [...index.rawEntries, ...index.unreadableEntries].some(
    (entry) => entry.id === projectId && entry.type === 'cowork',
  );
}

/**
 * The daemon's detected-plans file for a scope: the same file the desktop
 * resolves, and the same refusal for the chat sentinels. The list refuses
 * cowork projects before it reads, from the workspace index.
 */
export function createDaemonDetectedPlansPathResolver(
  dataRoot: string,
): DetectedPlansPathResolver {
  return (projectId, worktreeId) => {
    const sentinel = CHAT_SENTINEL_REFUSALS.get(projectId);
    if (sentinel !== undefined) throw new Error(sentinel);
    return detectedPlansFile(
      dataRoot,
      projectId,
      worktreeStorageKey(projectId, worktreeId),
    );
  };
}

function detectedPlansFile(
  dataRoot: string,
  projectId: string,
  storageKey: string,
): string {
  return join(
    dataRoot,
    'workspaces',
    projectId,
    'detected-plans',
    `${storageKey}.json`,
  );
}

/**
 * A storage key another listed worktree of the workspace owns names that
 * worktree's file, not this one's: refused. A key no row lists, the row
 * being gone, is the caller's captured key. A list that can't be read, or
 * holds a row that doesn't decode, can't show whose key it is: refused too.
 */
function assertOwnStorageKey(
  scope: WorktreeDataScope,
  storageKey: string,
): void {
  const rows = readEveryWorktreeRow(scope.projectId);
  if (rows === undefined)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: PLAN_ERROR_CODES.DAMAGED_STATE,
      message:
        "This workspace's worktree list could not be read, so this worktree's detected plans were left unchanged.",
      details: { reason: 'DAMAGED_STATE' },
      retry: { kind: 'never' },
    });
  const other = rows.find(
    (row) =>
      worktreeStorageKeyOfRow(row) === storageKey &&
      worktreeIdOfRow(row) !== scope.worktreeId,
  );
  if (other === undefined) return;
  throw new CanopyOperationError({
    kind: 'invalid_argument',
    message:
      'This storage key belongs to another worktree, so its detected plans were left unchanged.',
    retry: { kind: 'never' },
  });
}

/** What the detected-plan writes read beside the detected-plans file. */
export interface CorePlanDetectedWriteSources {
  /** The worktree's effective plan detection rules. */
  rules(scope: WorktreeDataScope): Promise<ResolvedPlanDetectionRules>;
  /**
   * The worktree's checkout and the repositories in it; an empty list when
   * none can be listed.
   */
  checkout(
    scope: WorktreeDataScope,
  ): Promise<{ path: string; repos: DetectedPlanRepoRef[] }>;
  /**
   * Admits one write to the worktree's data: refused while desktop holds the
   * data for deletion, and refused to create the file of a worktree that is
   * gone. The returned release runs once the write settles.
   */
  admit(
    scope: WorktreeDataScope,
    write: WorktreeDataWrite,
  ): Promise<() => void>;
}

export function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

/** Shared-container recipient scopes stay read-only for every caller. */
export function assertWritable(projectId: string): void {
  if (projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID) return;
  throw new CanopyOperationError(
    {
      kind: 'permission_denied',
      code: PLAN_ERROR_CODES.READ_ONLY_SCOPE,
      message: READ_ONLY_SCOPE_MESSAGE,
      retry: { kind: 'never' },
    },
    new Error(READ_ONLY_SCOPE_MESSAGE),
  );
}

function unsupportedScope(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: PLAN_ERROR_CODES.UNSUPPORTED_SCOPE,
      message:
        cause instanceof Error
          ? cause.message
          : 'This scope does not have tracked plans.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * Whether an errno failure was the writer's read: read the file once more. A
 * file that reads, even one that won't decode, failed on its save.
 */
async function unreadableFile(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return false;
  } catch (error) {
    return isErrnoException(error) && error.code !== 'ENOENT';
  }
}

/**
 * The writer refuses a file it can't decode with a plain Error (CAN-5833),
 * and fails with an errno one on a file it can't read; it leaves either as it
 * is. Any other errno or typed failure, a save's among them, passes as it is.
 * The refusal names none of the file.
 */
async function damagedError(cause: unknown, file: string): Promise<unknown> {
  if (cause instanceof CanopyOperationError || !types.isNativeError(cause))
    return cause;
  if (
    'code' in cause &&
    (cause.code === 'ENOENT' || !(await unreadableFile(file)))
  )
    return cause;
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: PLAN_ERROR_CODES.DAMAGED_STATE,
      message:
        "This worktree's detected plans could not be read, so they were left unchanged.",
      details: { reason: 'DAMAGED_STATE' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * The fence's refusal as a plan error: its kind, words and retry, without
 * the fence's own details, which the plan operations' error schema does not
 * carry (the dispatcher would answer them as an internal failure).
 */
export function admissionRefusal(cause: unknown): unknown {
  if (!(cause instanceof CanopyOperationError)) return cause;
  const { kind, message, retry } = cause.payload;
  return new CanopyOperationError({ kind, message, retry }, cause);
}

/** What ends a write's call: its abort signal and its absolute deadline. */
export interface CallEnd {
  signal: AbortSignal;
  /** Epoch milliseconds; absent when the caller set no deadline. */
  deadlineAt: number | undefined;
}

export function callEnd(context: CanopyHandlerContext): CallEnd {
  const parsed =
    context.metadata.deadlineAt === undefined
      ? undefined
      : Date.parse(context.metadata.deadlineAt);
  return {
    signal: context.signal,
    deadlineAt:
      parsed === undefined || Number.isNaN(parsed) ? undefined : parsed,
  };
}

/**
 * A write whose call ended (its lease, deadline or cancel) while it read its
 * rules, checkout or admission writes nothing. Checked again under the file's
 * lock and right before each rename attempt or removal, so an older update
 * can't overwrite a newer one that ran meanwhile. The deadline is read from
 * the clock, not only from the signal, whose timer can run late.
 */
function assertCallLive(call: CallEnd): void {
  if (call.signal.aborted)
    throw canopyCancelledError(
      'The detected plans were left unchanged because the request ended first.',
    );
  if (call.deadlineAt !== undefined && call.deadlineAt <= Date.now())
    throw canopyDeadlineExceededError(
      'The detected plans were left unchanged because the request deadline passed first.',
    );
}

/** Stored entries as portable records; one that doesn't fit is left out. */
function portable(entries: readonly DetectedPlanEntry[]): DetectedPlan[] {
  const detected: DetectedPlan[] = [];
  for (const entry of entries) {
    const parsed = DetectedPlanSchema.safeParse(entry);
    if (parsed.success) detected.push(parsed.data);
  }
  return detected;
}

/**
 * `core.plan.detected.list` over `dataRoot`; cowork projects have none. With
 * `writes`, also `core.plan.detected.scan` and `core.plan.detected.update`,
 * this process being the detected-plans file's only writer (CAN-9910); with
 * `assertDataCleanupHeld` as well, `core.plan.detected.clear` (CAN-4494).
 */
export function createCorePlanDetectedModule(options: {
  dataRoot: string;
  writes?: CorePlanDetectedWriteSources;
  /** The host's file replace; without one a rename runs once. */
  rename?: DetectedPlansRename;
  /**
   * Throws unless desktop holds the data behind this data fence key for
   * deletion (the fence's dataCleanup hold) and nothing else fences it.
   */
  assertDataCleanupHeld?: (key: string) => void;
}): RuntimeModule {
  const statePath = createDaemonDetectedPlansPathResolver(options.dataRoot);
  const writer = createDetectedPlansWriter(
    statePath,
    options.rename ? { rename: options.rename } : {},
  );
  const writes = options.writes;

  /** The scope checks, before any rule, file or checkout is read. */
  async function assertWriteScope(scope: WorktreeDataScope): Promise<void> {
    assertWritable(scope.projectId);
    try {
      statePath(scope.projectId, scope.worktreeId);
    } catch (cause) {
      throw unsupportedScope(cause);
    }
    if (await isCoworkProject(options.dataRoot, scope.projectId))
      throw unsupportedScope(
        new Error(
          `Detected plans are not available for cowork project ${scope.projectId}`,
        ),
      );
  }

  /** The file's entries for display; a file that can't be read has none. */
  async function displayed(
    scope: WorktreeDataScope,
  ): Promise<DetectedPlanEntry[]> {
    try {
      return parseDetectedPlansFile(
        await readFile(statePath(scope.projectId, scope.worktreeId), 'utf8'),
      ).entries;
    } catch {
      return [];
    }
  }

  /** One admitted write; a damaged file refuses it and stays as it is. */
  async function write<T>(
    sources: CorePlanDetectedWriteSources,
    scope: WorktreeDataScope,
    call: CallEnd,
    creates: () => Promise<boolean>,
    run: (guard: () => void) => Promise<T>,
  ): Promise<T> {
    let release: () => void;
    try {
      release = await sources.admit(scope, { creates });
    } catch (cause) {
      throw admissionRefusal(cause);
    }
    try {
      assertCallLive(call);
      return await run(() => assertCallLive(call));
    } catch (cause) {
      throw await damagedError(
        cause,
        statePath(scope.projectId, scope.worktreeId),
      );
    } finally {
      release();
    }
  }

  async function scan(
    sources: CorePlanDetectedWriteSources,
    scope: WorktreeDataScope,
    chatId: string,
    candidatePaths: readonly string[],
    call: CallEnd,
  ): Promise<{ detected: DetectedPlan[]; newlyDetected: DetectedPlan[] }> {
    const rules = await sources.rules(scope);
    const existing = await displayed(scope);
    if (rules.includes.length === 0)
      return { detected: portable(existing), newlyDetected: [] };
    const checkout = await sources.checkout(scope);
    const repos =
      checkout.repos.length > 0
        ? checkout.repos
        : [{ repoId: WORKSPACE_ROOT_REPO_ID, repoPath: checkout.path }];
    const existingKeys = new Set(
      existing.map((entry) => `${entry.sourceRepoId}::${entry.sourceFilePath}`),
    );
    const now = new Date().toISOString();
    const fresh = matchCandidatePaths({
      candidatePaths: [...candidatePaths],
      repos,
      rules,
    })
      .filter(
        (match) =>
          !existingKeys.has(`${match.sourceRepoId}::${match.sourceFilePath}`),
      )
      .map(
        (match): DetectedPlanEntry => ({
          id: randomUUID(),
          sourceRepoId: match.sourceRepoId,
          sourceFilePath: match.sourceFilePath,
          status: 'detected',
          bannerSeen: false,
          detectedInChatId: chatId,
          detectedAt: now,
        }),
      )
      // A core record can't name every file a POSIX name can, such as
      // `C:notes/plan.md` or `Q1\Review.md`, so those aren't detected.
      .filter((entry) => DetectedPlanSchema.safeParse(entry).success);
    if (fresh.length === 0)
      return { detected: portable(existing), newlyDetected: [] };
    const entries = await write(
      sources,
      scope,
      call,
      async () => !(await writer.exists(scope.projectId, scope.worktreeId)),
      (guard) => writer.append(scope.projectId, scope.worktreeId, fresh, guard),
    );
    // A concurrent scan may have stored the same file first.
    const stored = new Set(entries.map((entry) => entry.id));
    return {
      detected: portable(entries),
      newlyDetected: portable(fresh.filter((entry) => stored.has(entry.id))),
    };
  }

  // A repeat under the same caller and key answers the first outcome without
  // writing again; a failed attempt may be retried under its key. Each
  // answers the whole detected list, so only the recent outcomes a retry
  // could replay are kept (256, as Electron main kept them).
  const forget = (): boolean => true;
  const scans = new KeyedOutcomes<{
    detected: DetectedPlan[];
    newlyDetected: DetectedPlan[];
  }>({ reusedError: keyReused, forget, max: 256 });
  const updates = new KeyedOutcomes<{ detected: DetectedPlan[] }>({
    reusedError: keyReused,
    forget,
    max: 256,
  });
  const clears = new KeyedOutcomes<{ removed: boolean }>({
    reusedError: keyReused,
    forget,
    max: 256,
  });

  /** Whether the scope keeps a detected-plans file a clear could remove. */
  async function keepsFile(scope: WorktreeDataScope): Promise<boolean> {
    if (scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return false;
    try {
      statePath(scope.projectId, scope.worktreeId);
    } catch {
      return false;
    }
    return !(await isCoworkProject(options.dataRoot, scope.projectId));
  }

  /**
   * Removes a deleted worktree's whole file, named by the storage key desktop
   * captured from its row (the row may be gone). Only while desktop holds the
   * worktree's data for deletion and no other listed worktree owns the key:
   * checked before the read and again right before the removal.
   */
  async function clear(
    assertHeld: (key: string) => void,
    scope: WorktreeDataScope,
    storageKey: string,
    call: CallEnd,
  ): Promise<{ removed: boolean }> {
    // Cowork, chat sentinel and read-only scopes keep no file, and the fence
    // can hold none of them.
    if (!(await keepsFile(scope))) return { removed: false };
    const key = worktreeDataFenceKey(scope.projectId, scope.worktreeId);
    const guard = (): void => {
      assertCallLive(call);
      try {
        assertHeld(key);
      } catch (cause) {
        throw admissionRefusal(cause);
      }
      assertOwnStorageKey(scope, storageKey);
      // The list read is synchronous I/O: the deadline may pass during it.
      assertCallLive(call);
    };
    const file = detectedPlansFile(
      options.dataRoot,
      scope.projectId,
      storageKey,
    );
    try {
      return { removed: await writer.clear(file, guard) };
    } catch (cause) {
      throw await damagedError(cause, file);
    }
  }

  const listDetected = async ({
    scope,
  }: {
    scope: WorktreeDataScope;
  }): Promise<{ detected: DetectedPlan[] }> => {
    validateId(scope.projectId, 'projectId');
    validateId(scope.worktreeId, 'worktreeId');
    const detected: DetectedPlan[] = [];
    if (await isCoworkProject(options.dataRoot, scope.projectId))
      return { detected };
    for (const entry of await readDetectedPlans(
      scope.projectId,
      scope.worktreeId,
    )) {
      const parsed = DetectedPlanSchema.safeParse(entry);
      if (parsed.success) detected.push(parsed.data);
    }
    return { detected };
  };

  if (!writes)
    return defineRuntimeModule({
      name: 'core.plan.detected',
      plane: 'core',
      definitions: {
        queries: {
          'core.plan.detected.list':
            CORE_PLAN_QUERY_DEFINITIONS['core.plan.detected.list'],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: { 'core.plan.detected.list': listDetected },
        instructions: {},
        streams: {},
      },
    });

  const writesModule = defineRuntimeModule({
    name: 'core.plan.detected',
    plane: 'core',
    definitions: {
      queries: {
        'core.plan.detected.list':
          CORE_PLAN_QUERY_DEFINITIONS['core.plan.detected.list'],
      },
      instructions: {
        'core.plan.detected.scan':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.detected.scan'],
        'core.plan.detected.update':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.detected.update'],
      },
      streams: {},
    },
    handlers: {
      queries: { 'core.plan.detected.list': listDetected },
      instructions: {
        'core.plan.detected.scan': (params, context) =>
          scans.run(context, params, async () => {
            validateId(params.scope.projectId, 'projectId');
            validateId(params.scope.worktreeId, 'worktreeId');
            validateId(params.chatId, 'chatId');
            // Before the rules or the detected plans are read.
            await assertWriteScope(params.scope);
            return scan(
              writes,
              params.scope,
              params.chatId,
              params.candidatePaths,
              callEnd(context),
            );
          }),
        'core.plan.detected.update': (params, context) =>
          updates.run(context, params, async () => {
            validateId(params.scope.projectId, 'projectId');
            validateId(params.scope.worktreeId, 'worktreeId');
            validateId(params.entryId, 'entryId');
            if (params.importedPlanId !== undefined)
              validateId(params.importedPlanId, 'importedPlanId');
            await assertWriteScope(params.scope);
            const { projectId, worktreeId } = params.scope;
            const entries = await write(
              writes,
              params.scope,
              callEnd(context),
              // An update never creates the file: an empty list removes it.
              () => Promise.resolve(false),
              (guard) =>
                writer.update(
                  projectId,
                  worktreeId,
                  params.entryId,
                  {
                    ...(params.status !== undefined && {
                      status: params.status,
                    }),
                    ...(params.bannerSeen !== undefined && {
                      bannerSeen: params.bannerSeen,
                    }),
                    ...(params.importedPlanId !== undefined && {
                      importedPlanId: params.importedPlanId,
                    }),
                  },
                  guard,
                ),
            );
            return { detected: portable(entries) };
          }),
      },
      streams: {},
    },
  });

  const assertHeld = options.assertDataCleanupHeld;
  if (!assertHeld) return writesModule;
  const clearModule = defineRuntimeModule({
    name: 'core.plan.detected',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_PLAN_DETECTED_STORE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.plan.detected.clear': (params, context) =>
          clears.run(context, params, async () => {
            validateId(params.scope.projectId, 'projectId');
            validateId(params.scope.worktreeId, 'worktreeId');
            validateId(params.storageKey, 'storageKey');
            return clear(
              assertHeld,
              params.scope,
              params.storageKey,
              callEnd(context),
            );
          }),
      },
      streams: {},
    },
  });
  return {
    ...writesModule,
    definitions: {
      ...writesModule.definitions,
      instructions: {
        ...writesModule.definitions.instructions,
        ...clearModule.definitions.instructions,
      },
    },
    handlers: {
      ...writesModule.handlers,
      instructions: {
        ...writesModule.handlers.instructions,
        ...clearModule.handlers.instructions,
      },
    },
  };
}
