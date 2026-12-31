import { randomUUID } from 'node:crypto';
import type { SyncModel } from '@canopy/memory-store/consolidation/index';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  untilCallAborted,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { createDaemonLocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import type { LocalMemoryImportPorts } from '@canopy/memory-store/import/destination';
import {
  ImportRestageRefusedError,
  prepareRestagedImportSource,
} from '@canopy/memory-store/import/restage';
import { deviceLocalImportScopeDir } from './memory-import';
import {
  CORE_MEMORY_CONSOLIDATION_RUN_CALLER_GRANTS,
  CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS,
  createCoreMemoryConsolidationRunModule,
  runManualConsolidation,
  type ConsolidationModelResolution,
  type ConsolidationRebuildExecutionOutcome,
  type ConsolidationRecordedOutcome,
  type ConsolidationReplicaScope,
  type ConsolidationRunTracker,
  type ConsolidationScheduler,
  type CoreMemoryConsolidationHostPort,
  type CoreMemoryConsolidationStorePort,
} from '@canopy/core-runtime/node/memory/consolidation';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import {
  registerCanopyDataRootResolver,
  registeredCanopyDataRootResolver,
} from '@canopy/execution-engine/node/lib/canopy-data-root-registration';
import { runWithMemoryDataDir } from '@canopy/memory-store/bot-memory-paths';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
  isLocalMemoryConsolidationRunning,
  isLocalMemoryRebuildRunning,
} from '@canopy/memory-store/sync/consolidation-run-tracker';
import {
  HelperNoBillingSourceSignalError,
  HelperRefusedSignalError,
  LocalMemoryScopeChangedError,
  REBUILD_IMPORTS_NOT_RESTAGED_REASON,
  REBUILD_SOURCES_NOT_RESTORED_REASON,
  REBUILD_SOURCES_UNREADABLE_REASON,
  RestageImportRefusedError,
  SourceRestoreError,
  clearConsolidatedMemory,
  collectConsolidationInput,
  consolidatedMemoryClearedState,
  consolidatedSourcesFullyRestored,
  consolidationRunOutcome,
  drainConsolidation,
  isConsolidationInputClean,
  localMemorySnapshotHoldsState,
  planConsolidatedSourceRestore,
  readConsolidationState,
  readConsolidationStatus,
  readLocalMemoryState,
  recordConsolidationRun,
  restoreConsolidatedSources,
  runDeviceLocalConsolidationPasses,
  type runDeviceLocalConsolidation,
  runVerifiedLocalMemoryWrite,
  saveLocalMemorySnapshot,
  stageImportOriginalsAgain,
  trackRebuildSources,
  writeLocalMemoryStateExactly,
  type ConsolidationTaskResult,
  type ImportRestorePlan,
  type RebuildSourceTracker,
  type RestoredSourcesHandle,
  type StagedImportOriginals,
} from '@canopy/memory-store/consolidation/index';
import {
  LocalMemoryPreconditionError,
  withMemoryRebuildLock,
} from '@canopy/memory-store/edit-coordination';
import {
  ensureOwnerOnlyMemoryDir,
  isNodeError,
  MemoryPathNotContainedError,
  writeNewMemoryFile,
} from '@canopy/memory-store/memory-files';
import {
  listMemoryReplacementFiles,
  memoryReplacementRevision,
} from '@canopy/memory-store/memory-replacement-files';
import type { LocalMemoryState } from '@canopy/memory-store/memory-snapshots';
import {
  LocalMemoryScopeLockCancelledError,
  LocalMemoryScopeLockLostError,
  LocalMemoryScopeLockTimeoutError,
} from '@canopy/memory-store/scope-lock';
import {
  WorkerPipelineOwnerRequestSchema,
  WorkerPipelineOwnerResultSchema,
  workerPipelineOwnerRequestRevision,
  type ExplorerMemoryTarget,
  type MemoryConsolidationStatus,
  type WorkerPipelineOwnerAction,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { MEMORY_REPLICA_ROOT_DIRNAME } from '@canopy/protocol/memory-sync';
import { workspaceListedBy } from './memory-maintenance-reads';
import { HELPER_ON_DEVICE_UNAVAILABLE_REASON } from '@canopy/core-runtime/node/agent/helpers';
import { LocalMemoryWriteAdmissionError } from '@canopy/memory-store/memory-files';
import {
  botGateCheck,
  createDaemonBotMemoryAdmission,
  runWhileBotOwnerAdmitted,
  type BotGateGenerationCheck,
  type BotsEnabledCheck,
} from './memory-explorer-module';

export {
  CORE_MEMORY_CONSOLIDATION_RUN_CALLER_GRANTS,
  CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS,
};

const MEMORY_CONSOLIDATION_OWNER_SCOPE = 'core:memory-consolidation';
const OWNER_METADATA_DEADLINE_MS = 30_000;
const OWNER_HELPER_DEADLINE_MS = 25 * 60_000;

const REBUILD_SNAPSHOT_FAILED_REASON =
  "the snapshot of current memories couldn't be saved, so nothing was changed";
const REBUILD_SNAPSHOT_UNVERIFIED_REASON =
  "the snapshot of current memories couldn't be checked, so nothing was changed";
const REBUILD_SOURCES_LEFT_PENDING_REASON =
  "some saved notes or imports couldn't be put back in their archive; memories weren't changed, and those sources will be consolidated again";
const REBUILD_CLEAR_ROLLED_BACK_REASON =
  "current memories couldn't be cleared, so they were put back as they were";
const REBUILD_CLEAR_NOT_ROLLED_BACK_REASON =
  "current memories couldn't be cleared; restore the snapshot saved before the rebuild to get them back";
const REBUILD_CLEAR_LEFT_AS_IS_REASON =
  "current memories couldn't be cleared and changed meanwhile, so they were left as they are";
const REBUILD_MEMORY_CHANGED_REASON =
  'memories changed while the rebuild was getting ready, so nothing was changed';
const REBUILD_IMPORTS_UNUSABLE_REASON =
  "some imports couldn't be read back, so they weren't rebuilt";

export interface DaemonMemoryConsolidationRunOptions {
  readonly dataRoot: string;
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly host?: CoreMemoryConsolidationHostPort;
  readonly runTracker?: ConsolidationRunTracker;
  readonly onScopeChanged?: (target: ExplorerMemoryTarget) => void;
  readonly replicas?: DaemonReplicaConsolidation;
  readonly metadataDeadlineMs?: number;
  readonly helperDeadlineMs?: number;
  readonly isBotsEnabled?: BotsEnabledCheck;
  readonly checkBotGateGeneration?: BotGateGenerationCheck;
  readonly scheduler?: Pick<ConsolidationScheduler, 'start' | 'stop'>;
}

export interface DaemonReplicaConsolidation {
  resolveScope(target: ExplorerMemoryTarget): { readonly dir: string } | null;
  consolidate(
    target: ExplorerMemoryTarget,
    dir: string,
    signal: AbortSignal,
  ): Promise<ConsolidationTaskResult>;
}

export interface DaemonMemoryConsolidationShared {
  readonly replicas: DaemonReplicaConsolidation;
  readonly runTracker: ConsolidationRunTracker;
  readonly scheduler?: Pick<ConsolidationScheduler, 'start' | 'stop'>;
}

export function localMemoryRunTracker(): ConsolidationRunTracker {
  const taken = new Set<string>();
  return {
    isRunning: isLocalMemoryConsolidationRunning,
    isRebuilding: isLocalMemoryRebuildRunning,
    begin(scopeDir, kind = 'consolidation') {
      if (!beginLocalMemoryConsolidationRun(scopeDir, kind)) return false;
      taken.add(resolve(scopeDir));
      return true;
    },
    end(scopeDir) {
      if (taken.delete(resolve(scopeDir)))
        endLocalMemoryConsolidationRun(scopeDir);
    },
    reset() {
      for (const scopeDir of taken) endLocalMemoryConsolidationRun(scopeDir);
      taken.clear();
    },
  };
}

export const daemonMemoryConsolidationShared = (
  replicas: DaemonReplicaConsolidation,
): DaemonMemoryConsolidationShared => ({
  replicas,
  runTracker: localMemoryRunTracker(),
});

const replicaScopeFor = (
  replicas: DaemonReplicaConsolidation,
): ConsolidationReplicaScope => ({
  dir: (target) => replicas.resolveScope(target)?.dir ?? null,
  runConsolidationOnce: async ({ scopeDir, target, signal }) =>
    consolidationRunOutcome(
      await replicas.consolidate(target, scopeDir, signal),
    ),
});

const OLLAMA_MODEL_PREFIX = 'ollama-';
const OLLAMA_CLOUD_MODEL = /(?:-cloud|:cloud)(?::|$)/iu;

function isOnDeviceModelId(model: string): boolean {
  return (
    model.startsWith(OLLAMA_MODEL_PREFIX) && !OLLAMA_CLOUD_MODEL.test(model)
  );
}

function onDeviceForBots(
  host: CoreMemoryConsolidationHostPort,
): CoreMemoryConsolidationHostPort {
  return {
    async resolveModel(target, signal) {
      const resolved = await host.resolveModel(target, signal);
      if (
        target.scope !== 'bot' ||
        resolved.status !== 'ready' ||
        isOnDeviceModelId(resolved.model)
      )
        return resolved;
      return {
        status: 'refused',
        result: 'skipped',
        reason: HELPER_ON_DEVICE_UNAVAILABLE_REASON,
      };
    },
    runHelper(call, signal) {
      if (call.target.scope === 'bot' && !isOnDeviceModelId(call.model))
        return Promise.resolve({
          status: 'refused',
          refusalResult: 'skipped',
          message: HELPER_ON_DEVICE_UNAVAILABLE_REASON,
        });
      return host.runHelper(call, signal);
    },
    restageImport: (target, sourcePath, previous, signal) =>
      host.restageImport(target, sourcePath, previous, signal),
  };
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function raiseMemoryOwnerRequest(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> | undefined,
  action: WorkerPipelineOwnerAction,
  request: WorkerPipelineOwnerRequest,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<WorkerPipelineOwnerResult> {
  const revision = workerPipelineOwnerRequestRevision(request);
  if (
    !owner ||
    !owner.ownerSubscribed() ||
    (revision !== undefined && !owner.broker.servesOwner(action, revision))
  ) {
    throw new PipelineHostUnavailableError();
  }
  const combinedSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(deadlineMs),
  ]);
  let settlement;
  try {
    settlement = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: MEMORY_CONSOLIDATION_OWNER_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request,
      },
      combinedSignal,
    );
  } catch (error) {
    if (!owner.ownerSubscribed()) throw new PipelineHostUnavailableError();
    throw error;
  }
  if (settlement.result.status !== 'owner') {
    const message =
      settlement.result.status === 'failure' && settlement.result.message
        ? settlement.result.message
        : `Desktop owner failed request ${action}.`;
    throw new Error(message);
  }
  return settlement.result.value;
}

function ownerServesBot(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> | undefined,
  action: WorkerPipelineOwnerAction,
): boolean {
  const revision = workerPipelineOwnerRequestRevision({
    action,
    target: { scope: 'bot' },
  });
  return (
    owner?.ownerSubscribed() === true &&
    owner.broker.servesOwner(action, revision ?? 1)
  );
}

function createOwnerHelperPort(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> | undefined,
  metadataDeadlineMs: number,
  helperDeadlineMs: number,
): Pick<CoreMemoryConsolidationHostPort, 'resolveModel' | 'runHelper'> {
  return {
    async resolveModel(target, signal) {
      if (
        target.scope === 'bot' &&
        !ownerServesBot(owner, 'owner.memory.consolidation.resolveModel')
      )
        return {
          status: 'refused',
          result: 'skipped',
          reason: HELPER_ON_DEVICE_UNAVAILABLE_REASON,
        };
      const answer = await raiseMemoryOwnerRequest(
        owner,
        'owner.memory.consolidation.resolveModel',
        { action: 'owner.memory.consolidation.resolveModel', target },
        metadataDeadlineMs,
        signal,
      );
      if (answer.kind !== 'memory.consolidation.resolveModel') {
        throw new Error(
          'Unexpected owner response for owner.memory.consolidation.resolveModel.',
        );
      }
      if (answer.status === 'ready') {
        if (!answer.model || !answer.thinkingLevel) {
          throw new Error(
            'Desktop owner returned an incomplete memory model selection.',
          );
        }
        return {
          status: 'ready',
          model: answer.model,
          thinkingLevel: answer.thinkingLevel,
          ...(answer.modelConfigJson !== undefined
            ? { modelConfigJson: answer.modelConfigJson }
            : {}),
          ...(answer.contextWindow !== undefined
            ? { contextWindowTokens: answer.contextWindow }
            : {}),
        };
      }
      return {
        status: 'refused',
        result: answer.refusalResult ?? 'skipped',
        reason: answer.refusalReason ?? 'model-unavailable',
      };
    },

    async runHelper(request, signal) {
      if (
        request.target.scope === 'bot' &&
        !ownerServesBot(owner, 'owner.memory.consolidation.runHelper')
      )
        return {
          status: 'refused',
          refusalResult: 'skipped',
          message: HELPER_ON_DEVICE_UNAVAILABLE_REASON,
        };
      const answer = await raiseMemoryOwnerRequest(
        owner,
        'owner.memory.consolidation.runHelper',
        {
          action: 'owner.memory.consolidation.runHelper',
          target: request.target,
          purpose: request.purpose,
          model: request.model,
          thinkingLevel: request.thinkingLevel,
          ...(request.modelConfigJson !== undefined
            ? { modelConfigJson: request.modelConfigJson }
            : {}),
          systemPrompt: request.systemPrompt,
          userMessage: request.userMessage,
          schemaJson: request.schemaJson,
          ...(request.resultValidationSchemaJson !== undefined
            ? {
                resultValidationSchemaJson: request.resultValidationSchemaJson,
              }
            : {}),
        },
        helperDeadlineMs,
        signal,
      );
      if (answer.kind !== 'memory.consolidation.runHelper') {
        throw new Error(
          'Unexpected owner response for owner.memory.consolidation.runHelper.',
        );
      }
      if (answer.status === 'ok') {
        if (answer.valueJson === undefined) {
          return {
            status: 'error',
            message: 'Desktop owner returned no helper payload.',
          };
        }
        return { status: 'ok', valueJson: answer.valueJson };
      }
      if (answer.status === 'no_billing_source') {
        return {
          status: 'no_billing_source',
          message:
            answer.message ??
            'Sign in to a provider to run memory consolidation.',
        };
      }
      if (answer.status === 'refused') {
        return {
          status: 'refused',
          refusalResult: answer.refusalResult ?? 'skipped',
          message: answer.message ?? 'Memory consolidation was refused.',
        };
      }
      return {
        status: 'error',
        message: answer.message ?? 'Memory consolidation helper failed.',
      };
    },
  };
}

export function createDaemonMemoryConsolidationHost(
  options: DaemonMemoryConsolidationRunOptions,
): CoreMemoryConsolidationHostPort {
  const {
    dataRoot,
    replicas,
    metadataDeadlineMs = OWNER_METADATA_DEADLINE_MS,
  } = options;
  const policy = createDaemonLocalMemoryPolicy({ dataRoot });
  const ports: LocalMemoryImportPorts = {
    policy: (location) => policy.policy(location),
    scopeDir: (scope) =>
      replicas?.resolveScope(scope)?.dir ??
      deviceLocalImportScopeDir(dataRoot, scope),
  };
  return {
    ...createOwnerHelperPort(
      options.owner,
      metadataDeadlineMs,
      options.helperDeadlineMs ?? OWNER_HELPER_DEADLINE_MS,
    ),
    async restageImport(target, sourcePath, previous, signal) {
      if (target.scope === 'bot')
        return {
          ok: false,
          refusalKind: 'error',
          message: 'Bot memory has no imports to restage.',
        };
      const aborted = {
        ok: false,
        refusalKind: 'error',
        message: 'aborted',
      } as const;
      const invalid = {
        ok: false,
        refusalKind: 'error',
        message: REBUILD_IMPORTS_NOT_RESTAGED_REASON,
      } as const;
      if (signal.aborted) return aborted;
      if (
        !WorkerPipelineOwnerRequestSchema.safeParse({
          action: 'owner.memory.consolidation.restageImport',
          target,
          sourcePath,
          previous: {
            fileHash: previous.fileHash,
            importedAt: previous.importedAt,
            stagedAs: previous.stagedAs,
            checkedAt: previous.checkedAt,
            consolidatedAt: previous.consolidatedAt,
            sourceTool: previous.sourceTool,
            repo: previous.repo,
            workspaceId: previous.workspaceId,
            modified: previous.modified,
            noteId: previous.noteId,
            retiredAt: previous.retiredAt,
          },
        }).success
      ) {
        return invalid;
      }
      const deadline = AbortSignal.any([
        signal,
        AbortSignal.timeout(metadataDeadlineMs),
      ]);
      try {
        const prepared = await untilCallAborted(
          prepareRestagedImportSource({
            ports,
            scopeDir: deviceLocalImportScopeDir(dataRoot, target),
            target,
            sourcePath,
            previous,
          }),
          deadline,
        );
        if (deadline.aborted) return aborted;
        if (
          !WorkerPipelineOwnerResultSchema.safeParse({
            kind: 'memory.consolidation.restageImport',
            ok: true,
            ...prepared,
          }).success
        ) {
          return invalid;
        }
        return { ok: true, ...prepared };
      } catch (error) {
        if (deadline.aborted) return aborted;
        return {
          ok: false,
          refusalKind:
            error instanceof ImportRestageRefusedError ? error.kind : 'error',
          message: failureReason(error),
        };
      }
    },
  };
}

interface RebuildPlan {
  readonly ok: true;
  readonly snapshotId: string | null;
  readonly prior: LocalMemoryState;
  readonly sources: ImportRestorePlan;
  readonly restaged: StagedImportOriginals | null;
}

interface RebuildRefusal {
  readonly ok: false;
  readonly status: 'skipped' | 'failed';
  readonly reason: string;
  readonly snapshotId: string | null;
}

type RebuildExecution =
  | {
      readonly ok: true;
      readonly restored: RestoredSourcesHandle;
      readonly tracker: RebuildSourceTracker;
    }
  | { readonly ok: false; readonly reason: string };

const runModelCall = (
  host: Pick<CoreMemoryConsolidationHostPort, 'runHelper'>,
  target: ExplorerMemoryTarget,
  model: Extract<ConsolidationModelResolution, { status: 'ready' }>,
  signal: AbortSignal,
): Parameters<typeof runDeviceLocalConsolidation>[0]['model'] => {
  return async (request) => {
    const answer = await host.runHelper(
      {
        target,
        purpose: request.purpose,
        model: model.model,
        thinkingLevel: model.thinkingLevel,
        ...(model.modelConfigJson !== undefined
          ? { modelConfigJson: model.modelConfigJson }
          : {}),
        systemPrompt: request.systemPrompt,
        userMessage: request.userMessage,
        schemaJson: JSON.stringify(request.schema),
        ...(request.resultValidationSchema !== undefined
          ? {
              resultValidationSchemaJson: JSON.stringify(
                request.resultValidationSchema,
              ),
            }
          : {}),
      },
      signal,
    );
    if (answer.status === 'no_billing_source') {
      throw new HelperNoBillingSourceSignalError(answer.message);
    }
    if (answer.status === 'refused') {
      throw new HelperRefusedSignalError(answer.refusalResult, answer.message);
    }
    if (answer.status === 'error') {
      throw new Error(answer.message);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(answer.valueJson);
    } catch {
      request.onResultRejected?.(answer.valueJson);
      return { value: null };
    }
    if (!request.isResult(parsed)) {
      request.onResultRejected?.(parsed);
      return { value: null };
    }
    return { value: parsed };
  };
};
export function memorySyncModel(
  owner: DaemonMemoryConsolidationRunOptions['owner'],
  target: ExplorerMemoryTarget,
  signal: AbortSignal,
): Promise<SyncModel | null> {
  const host = createOwnerHelperPort(
    owner,
    OWNER_METADATA_DEADLINE_MS,
    OWNER_HELPER_DEADLINE_MS,
  );
  return host.resolveModel(target, signal).then((model) =>
    model.status === 'ready'
      ? {
          model: model.model,
          thinkingLevel: model.thinkingLevel,
          ...(model.contextWindowTokens !== undefined
            ? { contextWindowTokens: model.contextWindowTokens }
            : {}),
          generate: runModelCall(host, target, model, signal),
          shouldContinue: () => !signal.aborted,
        }
      : null,
  );
}
function createMemoryStorePort(
  dataRoot: string,
): CoreMemoryConsolidationStorePort {
  const withDataRoot = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithMemoryDataDir(dataRoot, fn);

  async function planRebuild(
    target: ExplorerMemoryTarget,
    scopeDir: string,
    host: CoreMemoryConsolidationHostPort,
    signal: AbortSignal,
  ): Promise<RebuildPlan | RebuildRefusal> {
    const refuse = (
      reason: string,
      snapshotId: string | null = null,
      status: RebuildRefusal['status'] = 'failed',
    ): RebuildRefusal => ({ ok: false, status, reason, snapshotId });

    const run = await host.resolveModel(target, signal);
    if (run.status === 'refused') {
      return refuse(run.reason, null, run.result);
    }

    const planSources = async (): ReturnType<
      typeof planConsolidatedSourceRestore
    > => {
      try {
        return await planConsolidatedSourceRestore(scopeDir);
      } catch {
        return { ok: false, reason: REBUILD_SOURCES_UNREADABLE_REASON };
      }
    };
    let sources = await planSources();
    if (!sources.ok) return refuse(sources.reason);

    let restaged: StagedImportOriginals | null = null;
    const abandon = async (
      reason: string,
      snapshotId: string | null = null,
    ): Promise<RebuildRefusal> =>
      refuse(
        restaged === null || (await restaged.undo())
          ? reason
          : REBUILD_SOURCES_LEFT_PENDING_REASON,
        snapshotId,
      );

    if (sources.imports.restages.length > 0) {
      try {
        restaged = await stageImportOriginalsAgain(
          scopeDir,
          sources.imports,
          async ({ sourcePath, previous }) => {
            const answer = await host.restageImport(
              target,
              sourcePath,
              previous,
              signal,
            );
            if (answer.ok) {
              if (answer.stagedContent !== undefined) {
                const stagedPath = join(scopeDir, answer.entry.stagedAs);
                if (
                  !answer.entry.stagedAs.startsWith('imported/') ||
                  dirname(stagedPath) !== join(scopeDir, 'imported')
                ) {
                  throw new Error(
                    `Invalid restaged import path: ${answer.entry.stagedAs}`,
                  );
                }
                const alreadyExists = await stat(stagedPath).then(
                  () => true,
                  (error: unknown) => {
                    if (
                      typeof error === 'object' &&
                      error !== null &&
                      'code' in error &&
                      error.code === 'ENOENT'
                    ) {
                      return false;
                    }
                    throw error;
                  },
                );
                if (alreadyExists) {
                  throw new Error(`${answer.entry.stagedAs} already exists`);
                }
                await ensureOwnerOnlyMemoryDir(scopeDir, dirname(stagedPath));
                try {
                  await writeNewMemoryFile(
                    scopeDir,
                    stagedPath,
                    answer.stagedContent,
                  );
                } catch (error) {
                  if (isNodeError(error, 'EEXIST')) {
                    throw new Error(`${answer.entry.stagedAs} already exists`);
                  }
                  throw error;
                }
              }
              return answer;
            }
            if (
              answer.refusalKind === 'moved' ||
              answer.refusalKind === 'origin-unknown'
            ) {
              throw new RestageImportRefusedError(
                answer.refusalKind,
                answer.message,
              );
            }
            throw new Error(answer.message);
          },
        );
      } catch (error) {
        if (error instanceof PipelineHostUnavailableError) throw error;
        return refuse(
          error instanceof SourceRestoreError
            ? error.undone
              ? (error.reason ?? REBUILD_IMPORTS_NOT_RESTAGED_REASON)
              : REBUILD_SOURCES_LEFT_PENDING_REASON
            : REBUILD_IMPORTS_NOT_RESTAGED_REASON,
        );
      }
      sources = await planSources();
      if (!sources.ok) return abandon(sources.reason);
      if (
        sources.imports.originalLedger !== restaged.writtenLedger ||
        sources.imports.restages.length > 0
      ) {
        return abandon(REBUILD_IMPORTS_NOT_RESTAGED_REASON);
      }
    }

    let prior: LocalMemoryState;
    let snapshotId: string | null;
    try {
      prior = await readLocalMemoryState(scopeDir);
      snapshotId =
        (await saveLocalMemorySnapshot(scopeDir, prior, 'rebuild'))?.id ?? null;
    } catch {
      return abandon(REBUILD_SNAPSHOT_FAILED_REASON);
    }
    if (
      snapshotId !== null &&
      !(await localMemorySnapshotHoldsState(scopeDir, snapshotId, prior))
    ) {
      return abandon(REBUILD_SNAPSHOT_UNVERIFIED_REASON, snapshotId);
    }
    return { ok: true, snapshotId, prior, sources: sources.imports, restaged };
  }

  async function executeRebuildPlan(
    scopeDir: string,
    plan: RebuildPlan,
  ): Promise<RebuildExecution> {
    const undoRestaged = async (): Promise<boolean> =>
      plan.restaged === null ? true : plan.restaged.undo();

    let restored: RestoredSourcesHandle;
    try {
      restored = await restoreConsolidatedSources(scopeDir, plan.sources);
    } catch (error) {
      const restagedUndone = await undoRestaged();
      const sourcesUndone = !(
        error instanceof SourceRestoreError && !error.undone
      );
      return {
        ok: false,
        reason:
          sourcesUndone && restagedUndone
            ? REBUILD_SOURCES_NOT_RESTORED_REASON
            : REBUILD_SOURCES_LEFT_PENDING_REASON,
      };
    }

    const undoSources = async (): Promise<boolean> => {
      const sourcesUndone = await restored.undo();
      return (await undoRestaged()) && sourcesUndone;
    };

    let complete = false;
    try {
      complete = await consolidatedSourcesFullyRestored(scopeDir, restored);
    } catch {
      complete = false;
    }
    if (!complete) {
      return {
        ok: false,
        reason: (await undoSources())
          ? REBUILD_SOURCES_NOT_RESTORED_REASON
          : REBUILD_SOURCES_LEFT_PENDING_REASON,
      };
    }

    let tracker: RebuildSourceTracker;
    try {
      tracker = await trackRebuildSources(scopeDir, [
        ...plan.sources.staged,
        ...restored.restoredImports,
        ...(plan.restaged?.stagedImports ?? []),
      ]);
    } catch {
      return {
        ok: false,
        reason: (await undoSources())
          ? REBUILD_SOURCES_NOT_RESTORED_REASON
          : REBUILD_SOURCES_LEFT_PENDING_REASON,
      };
    }

    try {
      await runVerifiedLocalMemoryWrite(scopeDir, [plan.prior], (guard) =>
        clearConsolidatedMemory(scopeDir, guard),
      );
    } catch (error) {
      if (
        error instanceof LocalMemoryScopeChangedError &&
        !error.changedMemory
      ) {
        return {
          ok: false,
          reason: (await undoSources())
            ? REBUILD_MEMORY_CHANGED_REASON
            : REBUILD_SOURCES_LEFT_PENDING_REASON,
        };
      }
      let rollback: 'rolled-back' | 'changed' | 'failed' = 'rolled-back';
      try {
        await runVerifiedLocalMemoryWrite(
          scopeDir,
          [plan.prior, consolidatedMemoryClearedState(plan.prior)],
          (guard) => writeLocalMemoryStateExactly(scopeDir, plan.prior, guard),
        );
      } catch (rollbackError) {
        rollback =
          rollbackError instanceof LocalMemoryScopeChangedError
            ? 'changed'
            : 'failed';
      }
      const sourcesUndone = await undoSources();
      return {
        ok: false,
        reason:
          rollback === 'rolled-back'
            ? sourcesUndone
              ? REBUILD_CLEAR_ROLLED_BACK_REASON
              : REBUILD_SOURCES_LEFT_PENDING_REASON
            : rollback === 'changed' && plan.snapshotId === null
              ? REBUILD_CLEAR_LEFT_AS_IS_REASON
              : REBUILD_CLEAR_NOT_ROLLED_BACK_REASON,
      };
    }
    return { ok: true, restored, tracker };
  }

  return {
    readStatus: (scopeDir, running) =>
      withDataRoot(() => readConsolidationStatus(scopeDir, running)),

    recordOutcome: (scopeDir, outcome) =>
      withDataRoot(() =>
        recordConsolidationRun(scopeDir, {
          result: outcome.result,
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          ...(outcome.inputHash !== undefined
            ? { inputHash: outcome.inputHash }
            : {}),
          ...(outcome.at !== undefined ? { at: outcome.at } : {}),
          ...(outcome.metrics !== undefined
            ? { metrics: outcome.metrics }
            : {}),
          ...(outcome.unresolvedLinks !== undefined
            ? {
                unresolvedLinks: outcome.unresolvedLinks.map((link) => ({
                  source: link.source,
                  target: link.target,
                })),
              }
            : {}),
        }),
      ),

    runConsolidationOnce: ({
      scopeDir,
      target,
      model,
      host,
      snapshotBeforeWrite,
      shouldContinue,
      signal,
    }) =>
      withDataRoot(async () => {
        const result = await runDeviceLocalConsolidationPasses({
          scopeDir,
          model: runModelCall(host, target, model, signal),
          allowTopicPruning: false,
          ...(model.contextWindowTokens !== undefined
            ? { contextWindowTokens: model.contextWindowTokens }
            : {}),
          ...(shouldContinue !== undefined ? { shouldContinue } : {}),
          ...(snapshotBeforeWrite !== undefined ? { snapshotBeforeWrite } : {}),
        });
        const outcome = consolidationRunOutcome(result);
        return {
          result: outcome.result,
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          ...(outcome.inputHash !== undefined
            ? { inputHash: outcome.inputHash }
            : {}),
          ...(outcome.metrics !== undefined
            ? { metrics: outcome.metrics }
            : {}),
          ...(outcome.unresolvedLinks !== undefined
            ? { unresolvedLinks: outcome.unresolvedLinks }
            : {}),
        };
      }),

    executeRebuild: ({
      scopeDir,
      target,
      expectedRevision,
      host,
      onScopeChanged,
      signal,
    }) =>
      withDataRoot(async (): Promise<ConsolidationRebuildExecutionOutcome> => {
        const prepared = await withMemoryRebuildLock(
          scopeDir,
          async (recordEdit) => {
            const currentFiles = await listMemoryReplacementFiles(
              scopeDir,
              dataRoot,
            );
            if (memoryReplacementRevision(currentFiles) !== expectedRevision) {
              throw new LocalMemoryPreconditionError();
            }
            const plan = await planRebuild(target, scopeDir, host, signal);
            if (!plan.ok) return plan;
            try {
              await recordEdit(plan.sources.originalLedger !== null);
            } catch (error) {
              await plan.restaged?.undo();
              throw error;
            }
            const executed = await executeRebuildPlan(scopeDir, plan);
            return executed.ok
              ? {
                  ok: true as const,
                  plan,
                  restored: executed.restored,
                  tracker: executed.tracker,
                }
              : {
                  ok: false as const,
                  status: 'failed' as const,
                  reason: executed.reason,
                  snapshotId: plan.snapshotId,
                };
          },
        );

        if (!prepared.ok) {
          return {
            status: prepared.status,
            reason: prepared.reason,
            snapshotId: prepared.snapshotId,
            restoredInboxNotes: 0,
            restoredImports: 0,
            runs: 0,
          };
        }

        const { plan, restored, tracker } = prepared;
        const restagedImports = plan.restaged?.stagedImports ?? [];
        onScopeChanged?.(target);

        let unusableRebuildImports = 0;
        let refusal: ConsolidationRecordedOutcome | null = null;
        let pendingResolution: ConsolidationModelResolution | null = null;

        const drained = await drainConsolidation({
          countPending: async () => {
            const pending = await tracker.count();
            if ('stop' in pending) return pending;
            unusableRebuildImports = pending.unusableRebuildImports;
            return pending.total;
          },
          mayContinue: async () => {
            if (signal.aborted) return false;
            try {
              const resolved = await host.resolveModel(target, signal);
              if (
                resolved.status === 'refused' &&
                resolved.reason === 'local-memory-disabled'
              ) {
                return false;
              }
              pendingResolution = resolved;
              return true;
            } catch {
              pendingResolution = null;
              return true;
            }
          },
          stopReason: 'local-memory-disabled',
          runOnce: async (): Promise<ConsolidationTaskResult> => {
            const resolved =
              pendingResolution ?? (await host.resolveModel(target, signal));
            pendingResolution = null;
            if (resolved.status === 'refused') {
              refusal = {
                result: resolved.result,
                reason: resolved.reason,
              };
              return { status: 'failed', reason: resolved.reason };
            }
            try {
              return await runDeviceLocalConsolidationPasses({
                scopeDir,
                model: runModelCall(host, target, resolved, signal),
                allowTopicPruning: false,
                snapshotBeforeWrite: false,
                maxPasses: 1,
                ...(resolved.contextWindowTokens !== undefined
                  ? { contextWindowTokens: resolved.contextWindowTokens }
                  : {}),
              });
            } catch (error) {
              if (error instanceof LocalMemoryWriteAdmissionError) throw error;
              if (error instanceof HelperNoBillingSourceSignalError) {
                refusal = { result: 'skipped', reason: error.message };
                return { status: 'failed', reason: error.message };
              }
              if (error instanceof HelperRefusedSignalError) {
                refusal = { result: error.result, reason: error.message };
                return { status: 'failed', reason: error.message };
              }
              return { status: 'failed', reason: failureReason(error) };
            }
          },
          onRun: async (result) => {
            tracker.recordRun(result);
            const outcome = refusal ?? consolidationRunOutcome(result);
            refusal = null;
            await recordConsolidationRun(scopeDir, {
              result: outcome.result,
              ...(outcome.reason !== undefined
                ? { reason: outcome.reason }
                : {}),
              ...(outcome.inputHash !== undefined
                ? { inputHash: outcome.inputHash }
                : {}),
              ...(outcome.metrics !== undefined
                ? { metrics: outcome.metrics }
                : {}),
              ...(outcome.unresolvedLinks !== undefined
                ? {
                    unresolvedLinks: outcome.unresolvedLinks.map((link) => ({
                      source: link.source,
                      target: link.target,
                    })),
                  }
                : {}),
              at: new Date().toISOString(),
            }).catch((error: unknown) => {
              if (error instanceof LocalMemoryWriteAdmissionError) throw error;
            });
            onScopeChanged?.(target);
          },
        });

        const reason =
          unusableRebuildImports > 0 &&
          (drained.reason === 'undrainable' || drained.reason === 'no-progress')
            ? REBUILD_IMPORTS_UNUSABLE_REASON
            : (drained.reason ?? null);
        return {
          status: drained.status,
          reason,
          snapshotId: plan.snapshotId,
          restoredInboxNotes: restored.inboxNotes,
          restoredImports: restored.imports + restagedImports.length,
          runs: drained.runs,
        };
      }),

    isRetryableScopeLockError: (error) =>
      error instanceof LocalMemoryScopeLockTimeoutError ||
      error instanceof LocalMemoryScopeLockCancelledError,

    isScopeLockError: (error) =>
      error instanceof LocalMemoryScopeLockTimeoutError ||
      error instanceof LocalMemoryScopeLockLostError ||
      error instanceof LocalMemoryScopeLockCancelledError,

    isWriteAdmissionError: (error) =>
      error instanceof LocalMemoryWriteAdmissionError,

    isRevisionConflictError: (error) =>
      error instanceof LocalMemoryPreconditionError,

    isPathNotContainedError: (error) =>
      error instanceof MemoryPathNotContainedError,

    isHostUnavailableError: (error) =>
      error instanceof PipelineHostUnavailableError,

    isNoBillingSourceError: (error) =>
      error instanceof HelperNoBillingSourceSignalError,

    extractHelperRefusal: (error) =>
      error instanceof HelperRefusedSignalError
        ? { result: error.result, reason: error.message }
        : null,
  };
}

export function createDaemonMemoryConsolidationRunModule(
  options: DaemonMemoryConsolidationRunOptions,
): RuntimeModule {
  let previousResolver: (() => string) | undefined;
  const host = options.host ?? createDaemonMemoryConsolidationHost(options);
  const store = createMemoryStorePort(options.dataRoot);
  const runTracker = options.runTracker ?? localMemoryRunTracker();
  const admission = createDaemonBotMemoryAdmission(
    options.isBotsEnabled !== undefined
      ? { isBotsEnabled: options.isBotsEnabled }
      : {},
  );
  const gateCurrent = botGateCheck(options.checkBotGateGeneration);

  return createCoreMemoryConsolidationRunModule({
    dataRoot: options.dataRoot,
    store,
    host: onDeviceForBots(host),
    botScope: {
      dir: (botId, context) =>
        admission.admit(options.dataRoot, botId, context, {
          entryNotFoundCode: false,
        }),
      whileAdmitted: (botId, run, botGateGeneration) =>
        runWhileBotOwnerAdmitted(
          admission,
          gateCurrent,
          { dataRoot: options.dataRoot, botId, botGateGeneration },
          run,
        ),
    },
    runTracker,
    ...(options.replicas !== undefined
      ? { replicaScope: replicaScopeFor(options.replicas) }
      : {}),
    ...(options.workspaceKnown !== undefined
      ? { workspaceKnown: options.workspaceKnown }
      : {}),
    ...(options.onScopeChanged !== undefined
      ? { onScopeChanged: options.onScopeChanged }
      : {}),
    onStart: (): void => {
      previousResolver = registeredCanopyDataRootResolver();
      registerCanopyDataRootResolver(() => options.dataRoot);
      options.scheduler?.start();
    },
    onStop: (): void => {
      options.scheduler?.stop();
      registerCanopyDataRootResolver(previousResolver);
    },
  });
}

export function daemonConsolidationScopeReads(dataRoot: string): {
  readState: (scopeDir: string) => ReturnType<typeof readConsolidationState>;
  collectInput: (scopeDir: string) => Promise<{
    readonly inputHash: string;
    readonly clean: boolean;
    readonly omittedImportFiles: number;
  }>;
} {
  return {
    readState: (scopeDir) =>
      runWithMemoryDataDir(dataRoot, () => readConsolidationState(scopeDir)),
    collectInput: (scopeDir) =>
      runWithMemoryDataDir(dataRoot, async () => {
        const input = await collectConsolidationInput(scopeDir);
        return {
          inputHash: input.inputHash,
          clean: isConsolidationInputClean(input),
          omittedImportFiles: input.omittedImportFiles?.fileCount ?? 0,
        };
      }),
  };
}

export function isMemoryReplicaDir(
  dataRoot: string,
  scopeDir: string,
): boolean {
  const path = relative(
    resolve(dataRoot, MEMORY_REPLICA_ROOT_DIRNAME),
    resolve(scopeDir),
  );
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

export function daemonBackgroundConsolidationRun(
  options: DaemonMemoryConsolidationRunOptions,
): (
  target: ExplorerMemoryTarget,
  scopeDir: string,
  shouldContinue: () => Promise<boolean>,
  signal: AbortSignal,
) => Promise<MemoryConsolidationStatus | null> {
  const host = onDeviceForBots(
    options.host ?? createDaemonMemoryConsolidationHost(options),
  );
  const store = createMemoryStorePort(options.dataRoot);
  const runTracker = options.runTracker ?? localMemoryRunTracker();
  const { replicas } = options;
  return async (target, scopeDir, shouldContinue, signal) => {
    if (runTracker.isRunning(scopeDir)) return null;
    const replica =
      replicas !== undefined && replicas.resolveScope(target)?.dir === scopeDir;
    if (!replica && isMemoryReplicaDir(options.dataRoot, scopeDir)) return null;
    return runManualConsolidation({
      scopeDir,
      target,
      store: replica
        ? {
            ...store,
            runConsolidationOnce:
              replicaScopeFor(replicas).runConsolidationOnce,
          }
        : store,
      host,
      runTracker,
      shouldContinue,
      signal,
      ...(options.onScopeChanged !== undefined
        ? { onScopeChanged: options.onScopeChanged }
        : {}),
    });
  };
}

export function createDaemonMemoryConsolidationRunModuleForDaemon(
  dataRoot: string,
  loader?: CoreWorkspaceReadsLoader,
  owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>,
  shared?: DaemonMemoryConsolidationShared,
  checkBotGateGeneration?: BotGateGenerationCheck,
): RuntimeModule {
  return createDaemonMemoryConsolidationRunModule({
    dataRoot,
    ...shared,
    ...(checkBotGateGeneration && { checkBotGateGeneration }),
    ...(loader !== undefined
      ? { workspaceKnown: workspaceListedBy(loader) }
      : {}),
    ...(owner !== undefined ? { owner } : {}),
  });
}
