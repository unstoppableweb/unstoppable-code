import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  CORE_PLAN_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS,
  PLAN_ERROR_CODES,
  type PlanCreateParams,
  type PlanDeleteParams,
  type PlanRecord,
  type PlanRecordWriteParams,
  type PlanUpdateParams,
} from '@canopy/protocol/canopy-core';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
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
import {
  readablePlans,
  toPlanRecord,
  toTrackedPlan,
  withContentDerivedFields,
} from '../../plans';
import type { TrackedPlanData } from '../../plans';
import type { PlanDiagramArtifact } from '@canopy/protocol/plans';
import { worktreeDataFenceKey } from '../filesystem/worktree-fence-key';
import { validateId } from '../identifiers';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import { isErrnoException } from '../w5/maintenance-guards';
import { worktreeIdForSavedReference } from '../w5/worktree-storage-keys';
import {
  admissionRefusal,
  assertWritable,
  callEnd,
  isCoworkProject,
  keyReused,
  type CallEnd,
} from './daemon-detected-plans';
import {
  createPlanEngine,
  isStoredPlan,
  type PlanEngine,
  type PlanScopeIds,
  type StoredPlan,
} from './engine';
import { trackedPlansFileUnder } from './tracked-plans-path';

/**
 * The daemon's tracked-plans file for a scope: the file Electron main
 * resolves, with its refusals for the chat sentinels. Cowork projects are
 * refused by the reads before they resolve, from the workspace index.
 */
export function createDaemonTrackedPlansPathResolver(
  dataRoot: string,
): (scope: PlanScopeIds) => string {
  return ({ projectId, worktreeId }) => {
    if (projectId === 'plan-explore-chat') {
      throw new Error('Plan-explore chats do not have tracked plans');
    }
    if (projectId === 'code-review-chat') {
      throw new Error('Code-review chats do not have tracked plans');
    }
    if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      throw new Error('Standalone chats do not have tracked plans');
    }
    return trackedPlansFileUnder(dataRoot, projectId, worktreeId);
  };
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

function withCurrentOwner(plan: TrackedPlanData): TrackedPlanData {
  return {
    ...plan,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
  };
}

/**
 * What the tracked-plans writes need beside the file (CAN-9910): the mutation
 * fence, so no write lands while desktop holds the worktree's data for
 * deletion. Unlike the detected plans, a plan is created for any worktree a
 * chat runs in (a Bot's, App Advisor's, one the index doesn't name), as
 * Electron main always created it, so no worktree row is required.
 */
export interface CorePlanWriteSources {
  /** The fence's admission of one write to `key`; returns its release. */
  admitKey(key: string): () => void;
}

/**
 * A write whose call ended (its lease, deadline or cancel) writes nothing.
 * Checked under the file's lock right before the write, so Electron main,
 * which stops waiting at the deadline, never sees a write land after it.
 */
function assertCallLive(call: CallEnd): void {
  if (call.signal.aborted)
    throw canopyCancelledError(
      'The plans were left unchanged because the request ended first.',
    );
  if (call.deadlineAt !== undefined && call.deadlineAt <= Date.now())
    throw canopyDeadlineExceededError(
      'The plans were left unchanged because the request deadline passed first.',
    );
}

function invalidRecord(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'The plan record is not one the plans file can store.',
    retry: { kind: 'never' },
  });
}

function storedRecord(value: Record<string, unknown>): StoredPlan {
  if (!isStoredPlan(value)) throw invalidRecord();
  return value;
}

/** The tracked-plans writes as the daemon serves them. */
export interface TrackedPlanWriter {
  create(params: PlanCreateParams): Promise<{ plan: PlanRecord }>;
  update(params: PlanUpdateParams): Promise<{ plan: PlanRecord | null }>;
  delete(params: PlanDeleteParams): Promise<{ deleted: boolean }>;
  recordWrite(
    params: PlanRecordWriteParams,
  ): Promise<{ plan: Record<string, unknown> | null }>;
}

/** An engine admitted for one write by the fence, or, for a removal, not at all. */
export type PlanWriteAdmission = 'fence' | 'none';

/**
 * The tracked-plans writes over one file resolver, as the daemon serves them
 * (CAN-9910). `engineFor` gives the engine a write runs on, admitted as the
 * write needs: a removal, which never brings data back, is never refused.
 */
export function createTrackedPlanWriter(options: {
  statePath: (scope: PlanScopeIds) => string;
  engineFor: (admission: PlanWriteAdmission) => PlanEngine;
}): TrackedPlanWriter {
  const { statePath, engineFor } = options;
  /** The scope checks every write makes before it reads the file. */
  function writeScope(scope: PlanScopeIds): PlanScopeIds {
    validateId(scope.projectId, 'projectId');
    validateId(scope.worktreeId, 'worktreeId');
    assertWritable(scope.projectId);
    try {
      statePath(scope);
    } catch (cause) {
      throw unsupportedScope(cause);
    }
    return scope;
  }
  const record = (plan: StoredPlan | null): PlanRecord | null => {
    const tracked = toTrackedPlan(plan);
    return tracked && toPlanRecord(withCurrentOwner(tracked));
  };
  return {
    async create(params) {
      const scope = writeScope(params.scope);
      const plan = record(
        await engineFor('fence').create({
          ...scope,
          source: params.source,
          content: params.content,
          title: params.title,
          id: params.planId,
          proposalRequestId: params.proposalRequestId,
          reviewStatus: params.reviewStatus,
          linkedExecutionId: params.linkedExecutionId,
          chatId: params.chatId,
          sourceFilePath: params.sourceFilePath,
          sourceRepoId: params.sourceRepoId,
        }),
      );
      if (!plan) throw invalidRecord();
      return { plan };
    },
    async update(params) {
      const scope = writeScope(params.scope);
      validateId(params.planId, 'planId');
      return {
        plan: record(
          await engineFor('fence').update({
            ...scope,
            planId: params.planId,
            expectedRevision: params.expectedRevision,
            expectedSource: params.expectedSource,
            expectedReviewStatus: params.expectedReviewStatus,
            proposalRequestId: params.proposalRequestId,
            content: params.content,
            title: params.title,
            source: params.source,
            reviewStatus: params.reviewStatus,
            linkedExecutionId: params.linkedExecutionId,
            approvedAt: params.approvedAt,
            dismissedAt: params.dismissedAt,
            hidden: params.hidden,
            chatId: params.chatId,
            lastEditSource: params.lastEditSource,
          }),
        ),
      };
    },
    async delete(params) {
      const scope = writeScope(params.scope);
      validateId(params.planId, 'planId');
      return { deleted: await engineFor('fence').delete(scope, params.planId) };
    },
    async recordWrite(params) {
      const scope = writeScope(params.scope);
      const { write } = params;
      if (write.kind === 'clear') {
        await engineFor('none').clear(scope);
        return { plan: null };
      }
      if (write.kind === 'install') {
        await engineFor('fence').install(scope, write.plans.map(storedRecord));
        return { plan: null };
      }
      validateId(write.planId, 'planId');
      const engine = engineFor('fence');
      const plan =
        write.kind === 'replace'
          ? await engine.replace(
              scope,
              write.planId,
              write.expectedHash,
              storedRecord(write.plan),
            )
          : write.kind === 'diagram'
            ? await engine.writeDiagram(
                scope,
                write.planId,
                write.key,
                // Stored as sent, as the desktop store kept the generator's
                // values; the engine checks the diagram itself.
                write.artifact as PlanDiagramArtifact<unknown>,
              )
            : await engine.removeDataModelDiagram(
                scope,
                write.planId,
                write.expectedRevision,
              );
      return { plan };
    },
  };
}

/**
 * `core.plan.list` and `core.plan.get` over `dataRoot`'s tracked-plans files.
 * With `writes`, also `core.plan.create`, `update`, `delete` and
 * `core.plan.record.write`, this process being the file's only writer
 * (CAN-9910). Before its first write to a file, a copy of the file as it was
 * is kept under `<data>/backups/tracked-plans`.
 */
export function createCorePlanReadModule(options: {
  dataRoot: string;
  writes?: CorePlanWriteSources;
}): RuntimeModule {
  const statePath = createDaemonTrackedPlansPathResolver(options.dataRoot);
  const engine = createPlanEngine({ statePath });
  const writes = options.writes;
  const supportedScope = async (scope: PlanScopeIds): Promise<void> => {
    if (await isCoworkProject(options.dataRoot, scope.projectId))
      throw unsupportedScope(
        new Error(
          `Tracked plans are not available for cowork project ${scope.projectId}`,
        ),
      );
    try {
      statePath(scope);
    } catch (cause) {
      throw unsupportedScope(cause);
    }
  };
  const queries = {
    'core.plan.list': async ({
      scope,
    }: {
      scope: PlanScopeIds;
    }): Promise<{ plans: PlanRecord[]; skipped?: number }> => {
      validateId(scope.projectId, 'projectId');
      validateId(scope.worktreeId, 'worktreeId');
      // Electron main lists nothing for a cowork project, and counts the
      // standalone chat sentinel as one.
      if (
        scope.projectId === STANDALONE_CHAT_PROJECT_ID ||
        (await isCoworkProject(options.dataRoot, scope.projectId))
      )
        return { plans: [] };
      await supportedScope(scope);
      const read = await engine.listWithSkipped(scope);
      const typed = readablePlans(read.plans);
      const plans: PlanRecord[] = [];
      for (const plan of typed) {
        const record = toPlanRecord(withCurrentOwner(plan));
        if (record) plans.push(record);
      }
      const skipped = read.skipped + read.plans.length - plans.length;
      return skipped > 0 ? { plans, skipped } : { plans };
    },
    'core.plan.get': async ({
      scope,
      planId,
    }: {
      scope: PlanScopeIds;
      planId: string;
    }): Promise<{ plan: PlanRecord | null }> => {
      validateId(scope.projectId, 'projectId');
      validateId(scope.worktreeId, 'worktreeId');
      validateId(planId, 'planId');
      await supportedScope(scope);
      const plan = toTrackedPlan(await engine.get(scope, planId));
      if (!plan) return { plan: null };
      return { plan: toPlanRecord(withCurrentOwner(plan)) };
    },
  };
  const definitions = {
    'core.plan.list': CORE_PLAN_QUERY_DEFINITIONS['core.plan.list'],
    'core.plan.get': CORE_PLAN_QUERY_DEFINITIONS['core.plan.get'],
  };
  if (!writes)
    return defineRuntimeModule({
      name: 'core.plan.read',
      plane: 'core',
      definitions: { queries: definitions, instructions: {}, streams: {} },
      handlers: { queries, instructions: {}, streams: {} },
    });

  // The first write to each file this process makes keeps the file as it
  // was: a person's plans are never lost to the owner change.
  const backedUp = new Set<string>();
  async function backUp(scope: PlanScopeIds): Promise<void> {
    const file = statePath(scope);
    if (backedUp.has(file)) return;
    const copy = join(
      options.dataRoot,
      'backups',
      'tracked-plans',
      scope.projectId,
      basename(file),
    );
    try {
      await mkdir(dirname(copy), { recursive: true });
      await copyFile(file, copy, constants.COPYFILE_EXCL);
    } catch (error) {
      if (
        !isErrnoException(error) ||
        (error.code !== 'ENOENT' && error.code !== 'EEXIST')
      )
        throw error;
    }
    backedUp.add(file);
  }

  /**
   * The engine one call writes through: its admission, the backup, and the
   * call's liveness, all under the file's lock.
   */
  function engineFor(
    context: CanopyHandlerContext,
    admission: PlanWriteAdmission,
  ): PlanEngine {
    const call = callEnd(context);
    return createPlanEngine({
      statePath,
      onContentChange: withContentDerivedFields,
      admit: async (scope) => {
        let release = (): void => undefined;
        if (admission === 'fence' && writes)
          try {
            release = writes.admitKey(
              worktreeDataFenceKey(scope.projectId, scope.worktreeId),
            );
          } catch (cause) {
            throw admissionRefusal(cause);
          }
        try {
          assertCallLive(call);
          await backUp(scope);
        } catch (error) {
          release();
          throw error;
        }
        return release;
      },
    });
  }

  const writer = (context: CanopyHandlerContext): TrackedPlanWriter =>
    createTrackedPlanWriter({
      statePath,
      engineFor: (admission) => engineFor(context, admission),
    });

  // A repeat under the same caller and key answers the first outcome without
  // writing again; a failed attempt may be retried under its key.
  const forget = (): boolean => true;
  const creates = new KeyedOutcomes<{ plan: PlanRecord }>({
    reusedError: keyReused,
    forget,
  });
  const updates = new KeyedOutcomes<{ plan: PlanRecord | null }>({
    reusedError: keyReused,
    forget,
  });
  const deletes = new KeyedOutcomes<{ deleted: boolean }>({
    reusedError: keyReused,
    forget,
  });
  // Restores carry whole plans files, so only recent outcomes are kept.
  const recordWrites = new KeyedOutcomes<{
    plan: Record<string, unknown> | null;
  }>({ reusedError: keyReused, forget, max: 64 });

  return defineRuntimeModule({
    name: 'core.plan.read',
    plane: 'core',
    definitions: {
      queries: definitions,
      instructions: {
        'core.plan.create':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.create'],
        'core.plan.update':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.update'],
        'core.plan.delete':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.delete'],
        'core.plan.record.write':
          CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS['core.plan.record.write'],
      },
      streams: {},
    },
    handlers: {
      queries,
      instructions: {
        'core.plan.create': (params, context) =>
          creates.run(context, params, () => writer(context).create(params)),
        'core.plan.update': (params, context) =>
          updates.run(context, params, () => writer(context).update(params)),
        'core.plan.delete': (params, context) =>
          deletes.run(context, params, () => writer(context).delete(params)),
        'core.plan.record.write': (params, context) =>
          recordWrites.run(context, params, () =>
            writer(context).recordWrite(params),
          ),
      },
      streams: {},
    },
  });
}
