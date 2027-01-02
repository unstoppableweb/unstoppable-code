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
export const CORE_PLAN_DETECTED_WRITE_CALLER_GRANTS = [
  PLAN_GRANTS.write,
] as const;

const CHAT_SENTINEL_REFUSALS: ReadonlyMap<string, string> = new Map([
  ['plan-explore-chat', 'Plan-explore chats do not have detected plans'],
  ['code-review-chat', 'Code-review chats do not have detected plans'],
  [STANDALONE_CHAT_PROJECT_ID, 'Standalone chats do not have detected plans'],
]);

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

export interface CorePlanDetectedWriteSources {
  rules(scope: WorktreeDataScope): Promise<ResolvedPlanDetectionRules>;
  checkout(
    scope: WorktreeDataScope,
  ): Promise<{ path: string; repos: DetectedPlanRepoRef[] }>;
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

async function unreadableFile(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return false;
  } catch (error) {
    return isErrnoException(error) && error.code !== 'ENOENT';
  }
}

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

export function admissionRefusal(cause: unknown): unknown {
  if (!(cause instanceof CanopyOperationError)) return cause;
  const { kind, message, retry } = cause.payload;
  return new CanopyOperationError({ kind, message, retry }, cause);
}

export interface CallEnd {
  signal: AbortSignal;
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

function portable(entries: readonly DetectedPlanEntry[]): DetectedPlan[] {
  const detected: DetectedPlan[] = [];
  for (const entry of entries) {
    const parsed = DetectedPlanSchema.safeParse(entry);
    if (parsed.success) detected.push(parsed.data);
  }
  return detected;
}

export function createCorePlanDetectedModule(options: {
  dataRoot: string;
  writes?: CorePlanDetectedWriteSources;
  rename?: DetectedPlansRename;
  assertDataCleanupHeld?: (key: string) => void;
}): RuntimeModule {
  const statePath = createDaemonDetectedPlansPathResolver(options.dataRoot);
  const writer = createDetectedPlansWriter(
    statePath,
    options.rename ? { rename: options.rename } : {},
  );
  const writes = options.writes;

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
      .map((match): DetectedPlanEntry => ({
        id: randomUUID(),
        sourceRepoId: match.sourceRepoId,
        sourceFilePath: match.sourceFilePath,
        status: 'detected',
        bannerSeen: false,
        detectedInChatId: chatId,
        detectedAt: now,
      }))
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
    const stored = new Set(entries.map((entry) => entry.id));
    return {
      detected: portable(entries),
      newlyDetected: portable(fresh.filter((entry) => stored.has(entry.id))),
    };
  }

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

  async function keepsFile(scope: WorktreeDataScope): Promise<boolean> {
    if (scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return false;
    try {
      statePath(scope.projectId, scope.worktreeId);
    } catch {
      return false;
    }
    return !(await isCoworkProject(options.dataRoot, scope.projectId));
  }

  async function clear(
    assertHeld: (key: string) => void,
    scope: WorktreeDataScope,
    storageKey: string,
    call: CallEnd,
  ): Promise<{ removed: boolean }> {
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
