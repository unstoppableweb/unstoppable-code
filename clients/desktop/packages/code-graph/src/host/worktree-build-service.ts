import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { CodeGraphColdFallback, CodeGraphSeedSource } from '../base-graph';
import {
  codeGraphFailureClass,
  type CodeGraphFailureClass,
} from '../io-failure';
import { fingerprintCustomLanguageInputs } from '../languages/custom-config';
import type {
  CodeGraphBuildOptions,
  CodeGraphBuildPrelude,
  CodeGraphRepositoryInput,
} from '../types/code-graph';
import type {
  CodeGraphWorkerBuildRequest,
  CodeGraphWorkerBuildResponse,
  CodeGraphWorkerFingerprintPersist,
} from './build-protocol';
import {
  CodeGraphWorkerBuildError,
  type CodeGraphBuildSchedulingOptions,
  type CodeGraphWorkerBuildHandle,
} from './build-scheduler';
import type { CodeGraphFingerprintWorkerResponse } from './fingerprint-host';
import {
  CodeGraphReadFailureError,
  codeGraphReadFailure,
} from './read-failure';

export type CodeGraphWorktreeBuildTrigger =
  | 'worktree-created'
  | 'refresh'
  | 'tool-request'
  | 'manual';

export type CodeGraphWorktreeBuildStage =
  | 'preflight'
  | 'seed-preparation'
  | 'worker-build';

export type CodeGraphWorktreeQueuePriority =
  | 'agent'
  | 'first-build'
  | 'worktree';

export type CodeGraphWorktreeBuildFailureCause =
  | { kind: 'unavailable' }
  | {
      kind: 'worker-response';
      failureClass?: CodeGraphFailureClass;
      errno?: string;
    }
  | { kind: 'error'; error: unknown };

export interface CodeGraphWorktreeBuildObservation {
  setRepositoryCount(count: number): void;
  succeeded(input: {
    response: Extract<CodeGraphWorkerBuildResponse, { ok: true }>;
    seededRepositoryCount: number;
    coldFallbackRepositoryCount: number;
    coldFallback?: Omit<CodeGraphColdFallback, 'repoId'>;
    reusedRepositoryCount: number;
    preparationFailed: boolean;
    attemptId: string | undefined;
    queuePriority: CodeGraphWorktreeQueuePriority | undefined;
    totalMs: number;
    endFingerprintMs: number | undefined;
    fingerprintPersistMs: number | undefined;
    fingerprintPersistOutcome: CodeGraphWorkerFingerprintPersist['outcome'];
  }): void;
  failed(input: {
    stage: CodeGraphWorktreeBuildStage;
    cause: CodeGraphWorktreeBuildFailureCause;
    attemptId: string | undefined;
    queuePriority: CodeGraphWorktreeQueuePriority | undefined;
    totalMs: number;
  }): void;
}

export type CodeGraphWorktreeSeedCopy = (input: {
  canonicalRepoPath: string;
  repoId: string;
  customLanguagesFingerprint: string;
  destinationRootPath: string;
  seedStagingDir: string;
}) => Promise<CodeGraphSeedSource | null>;

export interface CodeGraphWorktreeBuildHost {
  isAvailable(workspaceId: string): boolean;
  readonly unavailableMessage: string;
  worktreeGraphDir(workspaceId: string, worktreeId: string): string;
  worktreeDbPath(workspaceId: string, worktreeId: string): string;
  resourcesDir(): string;
  worktreeRoot(workspaceId: string, worktreeId: string): string;
  repositories(
    workspaceId: string,
    worktreeId: string,
    worktreeRootPath: string,
  ): Promise<CodeGraphRepositoryInput[]>;
  workspaceLabel(workspaceId: string): Promise<string | null>;
  readonly seeds?: {
    canonicalSources(workspaceId: string): Promise<ReadonlyMap<string, string>>;
    copy: CodeGraphWorktreeSeedCopy;
  };
  beginBuild(
    key: string,
    request: CodeGraphWorkerBuildRequest,
    scheduling: CodeGraphBuildSchedulingOptions,
  ): CodeGraphWorkerBuildHandle;
  fingerprint(
    key: string,
    repositories: readonly CodeGraphRepositoryInput[],
    options: { background: boolean },
  ): Promise<CodeGraphFingerprintWorkerResponse>;
  readCompletion(dbPath: string, key: string): Promise<boolean>;
  clearFingerprintCache(dbPath: string): void;
  withWorktreeClosed<T>(
    workspaceId: string,
    worktreeId: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  scheduleFollowup(workspaceId: string, worktreeId: string): void;
  readonly firstRequests: {
    note(key: string, requestedAt: number): void;
    clear(key: string): void;
    at(key: string): number | undefined;
  };
  observe(input: {
    projectId: string;
    worktreeId: string;
    trigger: CodeGraphWorktreeBuildTrigger;
  }): CodeGraphWorktreeBuildObservation;
}

export interface CodeGraphWorktreeBuildInput {
  projectId: string;
  worktreeId: string;
  reason: CodeGraphWorktreeBuildTrigger;
  options?: CodeGraphBuildOptions;
  observedFingerprint?: string;
  observedFingerprintMs?: number;
  signal?: AbortSignal;
  onQueued?: () => void;
}

export interface CodeGraphWorktreeBuildService {
  run(
    input: CodeGraphWorktreeBuildInput,
  ): Promise<CodeGraphWorkerBuildResponse>;
}

function roundMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.round(Math.max(0, value) * 10) / 10, 86_400_000);
}

export function worktreeQueuePriority(
  requested: 'agent' | 'worktree',
  graphCompleted: boolean,
): CodeGraphWorktreeQueuePriority {
  if (requested === 'agent') return 'agent';
  return graphCompleted ? 'worktree' : 'first-build';
}

function withoutFirstGraphRequest(
  timings: CodeGraphBuildPrelude,
): CodeGraphBuildPrelude {
  const kept: CodeGraphBuildPrelude = { ...timings };
  delete kept.firstGraphRequestedAt;
  return kept;
}

export function createCodeGraphWorktreeBuildService(
  host: CodeGraphWorktreeBuildHost,
): CodeGraphWorktreeBuildService {
  const activeSeedStagingDirs = new Set<string>();

  async function removeAbandonedSeedStaging(
    seedStagingRoot: string,
  ): Promise<void> {
    const entries = await readdir(seedStagingRoot, {
      withFileTypes: true,
    }).catch(() => []);
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(seedStagingRoot, entry.name))
        .filter((directory) => !activeSeedStagingDirs.has(directory))
        .map((directory) =>
          rm(directory, { recursive: true, force: true }).catch(
            () => undefined,
          ),
        ),
    );
  }

  async function runAdmittedWorktreeBuild(input: {
    key: string;
    request: CodeGraphWorkerBuildRequest;
    scheduling: CodeGraphBuildSchedulingOptions;
    onAttemptId: (attemptId: string | null) => void;
    signal: AbortSignal | undefined;
    onQueued: (() => void) | undefined;
  }): Promise<CodeGraphWorkerBuildResponse> {
    if (input.signal?.aborted)
      throw new CodeGraphWorkerBuildError(
        'canceled',
        'The code graph build was canceled before it queued.',
      );
    const handle = host.beginBuild(input.key, input.request, input.scheduling);
    input.onQueued?.();
    input.onAttemptId(handle.attemptId);
    try {
      return await handle.promise;
    } finally {
      input.onAttemptId(handle.attemptId);
    }
  }

  async function fingerprintWorktree(
    key: string,
    repositories: readonly CodeGraphRepositoryInput[],
    background: boolean,
  ): Promise<string> {
    const response = await host.fingerprint(key, repositories, {
      background,
    });
    if (!response.ok) {
      throw new Error(response.message);
    }
    return response.fingerprint;
  }

  async function runColdFallback(input: {
    projectId: string;
    worktreeId: string;
    worktreePath: string;
    repositories: CodeGraphRepositoryInput[];
    options?: CodeGraphBuildOptions;
    fallback: Omit<CodeGraphColdFallback, 'repoId'>;
    workspaceLabel: string;
    priority: 'agent' | 'worktree';
    startFingerprint: string;
    timings: CodeGraphBuildPrelude;
    onQueuePriority: (priority: CodeGraphWorktreeQueuePriority) => void;
    onAttemptId: (attemptId: string | null) => void;
    signal: AbortSignal | undefined;
    onQueued: (() => void) | undefined;
  }): Promise<CodeGraphWorkerBuildResponse> {
    if (!host.isAvailable(input.projectId)) {
      return { ok: false, message: host.unavailableMessage };
    }
    const existingGraph = await host.readCompletion(
      host.worktreeDbPath(input.projectId, input.worktreeId),
      `${input.projectId}/${input.worktreeId}`,
    );
    const queuePriority = worktreeQueuePriority(input.priority, existingGraph);
    input.onQueuePriority(queuePriority);
    const response = await runAdmittedWorktreeBuild({
      key: `${input.projectId}/${input.worktreeId}`,
      request: {
        dbPath: host.worktreeDbPath(input.projectId, input.worktreeId),
        worktreeRootPath: input.worktreePath,
        resourcesDir: host.resourcesDir(),
        repositories: input.repositories,
        options: input.options ?? {},
        deferDerived: true,
        fingerprint: { start: input.startFingerprint },
        timings: existingGraph
          ? withoutFirstGraphRequest(input.timings)
          : input.timings,
      },
      scheduling: {
        priority: queuePriority,
        metadata: {
          scope: 'worktree',
          workspaceIds: [input.projectId],
          workspaceLabel: input.workspaceLabel,
          worktreeId: input.worktreeId,
          label: input.worktreeId,
          trigger: 'seed-preparation-fallback',
        },
      },
      onAttemptId: input.onAttemptId,
      signal: input.signal,
      onQueued: input.onQueued,
    });
    if (response.ok) {
      response.seedOutcomes = input.repositories.map((repository) =>
        existingGraph
          ? {
              repoId: repository.repoId,
              status: 'existing-graph-reused' as const,
            }
          : {
              ...input.fallback,
              repoId: repository.repoId,
              status: 'cold-fallback' as const,
            },
      );
    }
    return response;
  }

  async function run(
    input: CodeGraphWorktreeBuildInput,
  ): Promise<CodeGraphWorkerBuildResponse> {
    if (!host.isAvailable(input.projectId)) {
      return { ok: false, message: host.unavailableMessage };
    }
    const buildKey = `${input.projectId}/${input.worktreeId}`;
    const observation = host.observe({
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      trigger: input.reason,
    });
    const requestedAt = Date.now();
    const flowStartedAt = performance.now();
    let seedStagingDir: string | undefined;
    let workerStarted = false;
    let preparationFailed = false;
    let preparationFallback: Omit<CodeGraphColdFallback, 'repoId'> | undefined;
    let failureStage: CodeGraphWorktreeBuildStage = 'preflight';
    let queuePriority: CodeGraphWorktreeQueuePriority | undefined;
    let attemptId: string | undefined;
    const fail = (cause: CodeGraphWorktreeBuildFailureCause): void => {
      observation.failed({
        stage: failureStage,
        cause,
        attemptId,
        queuePriority,
        totalMs: roundMs(performance.now() - flowStartedAt),
      });
    };
    const unavailableResponse = (): CodeGraphWorkerBuildResponse => {
      fail({ kind: 'unavailable' });
      return { ok: false, message: host.unavailableMessage };
    };

    try {
      const worktreePath = host.worktreeRoot(input.projectId, input.worktreeId);
      const repositories = await host.repositories(
        input.projectId,
        input.worktreeId,
        worktreePath,
      );
      observation.setRepositoryCount(repositories.length);
      const workspaceLabel =
        (
          await host.workspaceLabel(input.projectId).catch(() => null)
        )?.trim() || input.projectId;
      if (!host.isAvailable(input.projectId)) {
        return unavailableResponse();
      }
      const workerPriority =
        input.reason === 'tool-request' || input.reason === 'manual'
          ? 'agent'
          : 'worktree';
      const backgroundFingerprint = workerPriority !== 'agent';
      const fingerprintStartedAt = performance.now();
      const startFingerprint =
        input.observedFingerprint ??
        (await fingerprintWorktree(
          buildKey,
          repositories,
          backgroundFingerprint,
        ));
      const fingerprintMs =
        input.observedFingerprint === undefined
          ? performance.now() - fingerprintStartedAt
          : input.observedFingerprintMs;
      let seedCopyMs = 0;
      const preludeTimings = (
        graphCompleted: boolean,
      ): CodeGraphBuildPrelude => {
        if (graphCompleted) host.firstRequests.clear(buildKey);
        else host.firstRequests.note(buildKey, requestedAt);
        const firstGraphRequestedAt = graphCompleted
          ? undefined
          : host.firstRequests.at(buildKey);
        return {
          ...(fingerprintMs === undefined
            ? {}
            : { fingerprintMs: roundMs(fingerprintMs) }),
          seedCopyMs: roundMs(seedCopyMs),
          ...(firstGraphRequestedAt === undefined
            ? {}
            : { firstGraphRequestedAt }),
        };
      };
      const seedStagingRoot = path.join(
        host.worktreeGraphDir(input.projectId, input.worktreeId),
        'seed-staging',
      );

      const coldFallback = (
        fallback: Omit<CodeGraphColdFallback, 'repoId'>,
      ): Promise<CodeGraphWorkerBuildResponse> =>
        runColdFallback({
          projectId: input.projectId,
          worktreeId: input.worktreeId,
          worktreePath,
          repositories,
          options: input.options,
          fallback,
          workspaceLabel,
          priority: workerPriority,
          startFingerprint,
          timings: preludeTimings(false),
          onQueuePriority: (priority) => {
            queuePriority = priority;
          },
          onAttemptId: (id) => {
            attemptId = id ?? undefined;
            failureStage = 'worker-build';
          },
          signal: input.signal,
          onQueued: input.onQueued,
        });

      let response: CodeGraphWorkerBuildResponse;
      const seeds = host.seeds;
      if (seeds === undefined) {
        response = await coldFallback({ reason: 'no-seed-source' });
      } else {
        await removeAbandonedSeedStaging(seedStagingRoot);
        const preparedSeedStagingDir = path.join(seedStagingRoot, randomUUID());
        seedStagingDir = preparedSeedStagingDir;
        activeSeedStagingDirs.add(preparedSeedStagingDir);
        await mkdir(preparedSeedStagingDir, { recursive: true });
        failureStage = 'seed-preparation';
        try {
          const customLanguagesFingerprint =
            await fingerprintCustomLanguageInputs(worktreePath);
          const sourceByRepoId = await seeds.canonicalSources(input.projectId);
          const seedSources: CodeGraphSeedSource[] = [];
          const coldFallbacks: CodeGraphColdFallback[] = [];
          failureStage = 'preflight';
          const graphAlreadyCompleted = await host.readCompletion(
            host.worktreeDbPath(input.projectId, input.worktreeId),
            buildKey,
          );
          failureStage = 'seed-preparation';
          for (const repository of graphAlreadyCompleted ? [] : repositories) {
            if (!host.isAvailable(input.projectId)) {
              return unavailableResponse();
            }
            const canonicalRepoPath = sourceByRepoId.get(repository.repoId);
            if (canonicalRepoPath === undefined) {
              coldFallbacks.push({
                repoId: repository.repoId,
                reason: 'no-canonical-source',
              });
              continue;
            }
            const copyStartedAt = performance.now();
            try {
              const source = await seeds.copy({
                canonicalRepoPath,
                repoId: repository.repoId,
                customLanguagesFingerprint: customLanguagesFingerprint.value,
                destinationRootPath: repository.rootPath,
                seedStagingDir: preparedSeedStagingDir,
              });
              seedCopyMs += performance.now() - copyStartedAt;
              if (source === null) {
                coldFallbacks.push({
                  repoId: repository.repoId,
                  reason: 'no-compatible-base',
                });
              } else {
                seedSources.push(source);
              }
            } catch (error) {
              seedCopyMs += performance.now() - copyStartedAt;
              coldFallbacks.push({
                repoId: repository.repoId,
                reason: 'seed-copy-failed',
                failureClass: codeGraphFailureClass(error),
              });
            }
          }

          const timings = preludeTimings(graphAlreadyCompleted);
          workerStarted = true;
          failureStage = 'worker-build';
          queuePriority = worktreeQueuePriority(
            workerPriority,
            graphAlreadyCompleted,
          );
          const preparedQueuePriority = queuePriority;
          const runPreparedBuild = (): Promise<CodeGraphWorkerBuildResponse> =>
            host.isAvailable(input.projectId)
              ? runAdmittedWorktreeBuild({
                  key: buildKey,
                  request: {
                    dbPath: host.worktreeDbPath(
                      input.projectId,
                      input.worktreeId,
                    ),
                    worktreeRootPath: worktreePath,
                    resourcesDir: host.resourcesDir(),
                    repositories,
                    options: input.options ?? {},
                    deferDerived: true,
                    fingerprint: { start: startFingerprint },
                    preparation: {
                      seedSources,
                      coldFallbacks,
                      customLanguagesFingerprint:
                        customLanguagesFingerprint.value,
                      seedStagingDir: preparedSeedStagingDir,
                    },
                    timings,
                  },
                  scheduling: {
                    priority: preparedQueuePriority,
                    metadata: {
                      scope: 'worktree',
                      workspaceIds: [input.projectId],
                      workspaceLabel,
                      worktreeId: input.worktreeId,
                      label: input.worktreeId,
                      trigger: input.reason,
                    },
                  },
                  onAttemptId: (id) => {
                    attemptId = id ?? undefined;
                  },
                  signal: input.signal,
                  onQueued: input.onQueued,
                })
              : Promise.resolve({
                  ok: false,
                  message: host.unavailableMessage,
                });
          response = graphAlreadyCompleted
            ? await runPreparedBuild()
            : await host.withWorktreeClosed(
                input.projectId,
                input.worktreeId,
                runPreparedBuild,
              );
        } catch (error) {
          if (
            error instanceof CodeGraphReadFailureError &&
            codeGraphReadFailure(error) === 'busy'
          ) {
            throw error;
          }
          if (workerStarted) {
            throw error;
          }
          preparationFailed = true;
          failureStage = 'preflight';
          preparationFallback = {
            reason: 'seed-preparation-failed',
            failureClass: codeGraphFailureClass(error),
          };
          response = await coldFallback(preparationFallback);
        }
      }

      if (response.ok) {
        host.firstRequests.clear(buildKey);
        host.clearFingerprintCache(
          host.worktreeDbPath(input.projectId, input.worktreeId),
        );
        const fingerprintPersist = response.fingerprint;
        const fingerprintPersistOutcome =
          fingerprintPersist?.outcome ?? 'error';
        if (fingerprintPersistOutcome === 'unstable') {
          host.scheduleFollowup(input.projectId, input.worktreeId);
        }
        const outcomes = response.seedOutcomes ?? [];
        const firstColdFallback = outcomes.find(
          (outcome) => outcome.status === 'cold-fallback',
        );
        const coldFallback =
          preparationFallback ??
          (firstColdFallback?.status === 'cold-fallback'
            ? {
                reason: firstColdFallback.reason,
                ...(firstColdFallback.failureClass === undefined
                  ? {}
                  : { failureClass: firstColdFallback.failureClass }),
              }
            : undefined);
        observation.succeeded({
          response,
          seededRepositoryCount: outcomes.filter(
            (outcome) => outcome.status === 'seeded',
          ).length,
          coldFallbackRepositoryCount: preparationFailed
            ? repositories.length
            : outcomes.filter((outcome) => outcome.status === 'cold-fallback')
                .length,
          ...(coldFallback === undefined ? {} : { coldFallback }),
          reusedRepositoryCount: outcomes.filter(
            (outcome) => outcome.status === 'existing-graph-reused',
          ).length,
          preparationFailed,
          attemptId,
          queuePriority,
          totalMs: roundMs(performance.now() - flowStartedAt),
          endFingerprintMs:
            fingerprintPersist?.endFingerprintMs === undefined
              ? undefined
              : roundMs(fingerprintPersist.endFingerprintMs),
          fingerprintPersistMs:
            fingerprintPersist?.persistMs === undefined
              ? undefined
              : roundMs(fingerprintPersist.persistMs),
          fingerprintPersistOutcome,
        });
      } else {
        fail({
          kind: 'worker-response',
          ...(response.failureClass === undefined
            ? {}
            : { failureClass: response.failureClass }),
          ...(response.errno === undefined ? {} : { errno: response.errno }),
        });
      }
      return response;
    } catch (error) {
      fail({ kind: 'error', error });
      throw error;
    } finally {
      if (seedStagingDir) {
        await rm(seedStagingDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
        activeSeedStagingDirs.delete(seedStagingDir);
      }
    }
  }

  return { run };
}

export async function cancelCodeGraphWorktreeHosts(
  key: string,
  schedulers: {
    readonly fingerprints: { cancel(key: string): Promise<void> };
    readonly builds: { cancel(key: string): Promise<void> };
  },
): Promise<void> {
  await Promise.all([
    schedulers.fingerprints.cancel(key),
    schedulers.builds.cancel(key),
  ]);
}

export class CodeGraphPreparingGenerations {
  private readonly byKey = new Map<
    string,
    Map<AbortController, { queued: boolean }>
  >();

  async run<T>(
    workspaceId: string,
    worktreeId: string,
    generation: (signal: AbortSignal, queued: () => void) => Promise<T>,
  ): Promise<T> {
    const key = `${workspaceId}/${worktreeId}`;
    const controller = new AbortController();
    const state = { queued: false };
    const generations =
      this.byKey.get(key) ?? new Map<AbortController, { queued: boolean }>();
    this.byKey.set(key, generations);
    generations.set(controller, state);
    try {
      return await generation(controller.signal, () => {
        state.queued = true;
      });
    } finally {
      generations.delete(controller);
      if (generations.size === 0 && this.byKey.get(key) === generations)
        this.byKey.delete(key);
    }
  }

  abort(workspaceId: string, worktreeId: string): number {
    let unqueued = 0;
    for (const [controller, state] of this.byKey.get(
      `${workspaceId}/${worktreeId}`,
    ) ?? []) {
      if (!state.queued) unqueued += 1;
      controller.abort();
    }
    return unqueued;
  }
}
