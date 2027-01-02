import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_WORKTREE_REPAIR_INSTRUCTION_DEFINITIONS,
  CoreWorktreeRepairResultSchema,
  type CoreWorktreeRepairParams,
  type CoreWorktreeRepairResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { createW5KeyedOperationRunner } from '../keyed-operation';
import {
  W5CommitRefusedError,
  W5FileWriteRefusedError,
} from '../commit-log/errors';
import { W5RevisionConflictError } from '../commit-log-file-store';
import { setW5CommitOutcome, type W5CommitOptions } from '../commit-scope';
import type { W5RepositoryLock } from '../repository-locks';
import { w5RecordPathFor } from '../record-port/contract';
import {
  daemonPlacesRepairTargets,
  sameRepositoryPath,
  memberCheckoutRepairTargets,
  type MemberCheckoutRepairTarget,
} from '../../workspace/member-checkouts';
import { nodeWorkspaceRootFiles } from '../../workspace/root-files-node';
import {
  REGULAR_FILE_MAX_BYTES,
  RepairFileRefusedError,
} from '../../workspace/regular-file-io';
import {
  workspaceRootRepairManifest,
  type WorkspaceRootRepairPorts,
} from '../../workspace/root-files';
import { overlaySourceRepos } from '../../workspace/source-overlay';
import type { WorkspaceConfigNormalizer } from '../../workspace/workspace-config-normalizer';
import type { WorkspaceConfigFile } from '../../workspace/workspace-config-types';
import { CoreWorkspaceAddressRefusedError } from '../../workspace/metadata-wire-errors';
import {
  CoreLifecycleRefusedError,
  toCoreLifecycleWireError,
} from '../../workspace/source-composition-wire-errors';
import {
  createDaemonWorktreeLifecycleHost,
  type DaemonWorktreeLifecycleHostOptions,
  type DaemonWorktreeRow,
} from '../../worktree/daemon-lifecycle-host';
import {
  WorktreeOriginUncheckedError,
  type WorktreeCreateTarget,
} from '../../worktree/create-orchestration';
import {
  isRetainedWorktreeCreation,
  repairWorktree,
  type WorktreeRepairCheckout,
  type WorktreeRepairRow,
} from '../../worktree/repair';
import { admitW5Workspace } from './branch-rename-module';
import {
  createW5DaemonMetadataBinding,
  W5_READ_ONLY_SCOPE_MESSAGE,
  W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
  type W5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import { w5DaemonReceiptCaller } from './receipt-caller';
import type { W5WorktreeLifecycleRow } from './worktree-row-update';

export const W5_HOSTED_WORKTREE_REPAIR_OPERATIONS: readonly string[] = [
  'core.worktree.repair',
];

const REPAIR = 'core.worktree.repair';

export interface W5HostedWorktreeRepairModuleOptions extends W5DaemonMetadataBindingOptions {
  readonly guard?: RuntimeInstructionGuard;
  readonly lifecycle: Omit<
    DaemonWorktreeLifecycleHostOptions,
    'updateRow' | 'getReceiptStore' | 'rootFiles'
  >;
  readonly normalizeWorkspaceConfig: WorkspaceConfigNormalizer['normalizeWorkspaceConfig'];
  resolveReferenceRepoPath(
    sourceRepoPath: string,
    context: CanopyHandlerContext,
  ): Promise<string>;
  readProjectConfig(dir: string): Promise<Record<string, unknown> | null>;
  writeProjectConfig(dir: string, file: Record<string, unknown>): Promise<void>;
  configFileName(root: string): string;
  readonly platform: NodeJS.Platform;
  admitDataDir(
    workspaceId: string,
    worktreeId: string,
    storageKey: string,
  ): Promise<() => void>;
  ensureDataDir(workspaceId: string, storageKey: string): Promise<void>;
  folderExists(path: string): Promise<boolean>;
  checkoutRegistered(
    target: WorktreeCreateTarget,
    path: string,
    context: CanopyHandlerContext,
  ): Promise<boolean>;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function manifestReposOf(
  file: Record<string, unknown>,
): { id: string; url?: string }[] {
  const repos = Array.isArray(file.repos) ? file.repos : [];
  const entries: { id: string; url?: string }[] = [];
  for (const entry of repos) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue;
    entries.push({
      id: entry.id,
      ...(typeof entry.url === 'string' && { url: entry.url }),
    });
  }
  return entries;
}

interface MemberRepository {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string;
}

function daemonRowOf(row: W5WorktreeLifecycleRow): DaemonWorktreeRow {
  const setupPhase = text(row.setupPhase);
  const creation = isRecord(row.creation) ? row.creation : undefined;
  const operationId = text(creation?.operationId);
  const state = text(creation?.state);
  const phase = text(creation?.phase);
  return {
    uuid: row.uuid,
    createdAt: row.createdAt,
    branchName: row.branchName,
    ...(setupPhase !== undefined && { setupPhase }),
    ...(creation && {
      creation: {
        ...creation,
        ...(operationId !== undefined && { operationId }),
        ...(state !== undefined && { state }),
        ...(phase !== undefined && { phase }),
      },
    }),
  };
}

function withDaemonRow(
  row: W5WorktreeLifecycleRow,
  read: DaemonWorktreeRow,
  next: DaemonWorktreeRow,
): W5WorktreeLifecycleRow {
  if (next === read) return row;
  return { ...row, setupPhase: next.setupPhase, creation: next.creation };
}

type RepairRow = WorktreeRepairRow & {
  readonly includedRepoIds?: readonly string[];
  readonly storageKey?: string;
  readonly creation?: DaemonWorktreeRow['creation'];
};

function repairRowOf(row: W5WorktreeLifecycleRow): RepairRow {
  const read = daemonRowOf(row);
  return {
    ...read,
    ...(Array.isArray(row.includedRepoIds) && {
      includedRepoIds: row.includedRepoIds.filter(
        (id): id is string => typeof id === 'string',
      ),
    }),
    ...(typeof row.storageKey === 'string' && { storageKey: row.storageKey }),
  };
}

const unknownCompletions = new WeakSet<object>();
function completionOutcomeUnknown(cause: unknown): CanopyOperationError {
  const error = new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        'The worktree repair may have completed. Check this worktree before trying again.',
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
  unknownCompletions.add(error);
  return error;
}

function settleable(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
} {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const MAX_TIMER_MS = 2 ** 31 - 1;

function timerAt(at: number, run: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    const wait = at - Date.now();
    timer = setTimeout(
      () => (wait > MAX_TIMER_MS ? arm() : run()),
      Math.min(Math.max(0, wait), MAX_TIMER_MS),
    );
  };
  arm();
  return () => clearTimeout(timer);
}

function waitForTurn(
  previous: Promise<void>,
  signal: AbortSignal,
  deadlineAt: string | undefined,
): Promise<void> {
  const deadline =
    deadlineAt === undefined ? Number.NaN : Date.parse(deadlineAt);
  const turn = settleable();
  const onAbort = (): void => turn.reject(new Error('Repair cancelled.'));
  const cancelTimer = Number.isFinite(deadline)
    ? timerAt(deadline, () => turn.reject(new Error('Repair deadline passed.')))
    : undefined;
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  void previous.then(() => turn.resolve());
  return turn.promise.finally(() => {
    cancelTimer?.();
    signal.removeEventListener('abort', onAbort);
  });
}

function repairFailure(error: unknown): unknown {
  if (
    error instanceof CoreLifecycleRefusedError ||
    error instanceof CoreWorkspaceAddressRefusedError ||
    (typeof error === 'object' &&
      error !== null &&
      unknownCompletions.has(error))
  )
    return error;
  if (error instanceof WorktreeOriginUncheckedError)
    return new CoreLifecycleRefusedError(
      'origin-unchecked',
      error.message,
      error,
    );
  const message =
    error instanceof CanopyOperationError
      ? error.payload.message
      : error instanceof Error
        ? error.message
        : undefined;
  return message === undefined
    ? error
    : new CoreLifecycleRefusedError('repair-failed', message, error);
}

async function admitRow(
  binding: W5DaemonMetadataBinding,
  workspaceId: string,
  worktreeId: string,
): Promise<W5WorktreeLifecycleRow> {
  let row: W5WorktreeLifecycleRow | undefined;
  try {
    row = await binding.worktreeRows.read(workspaceId, worktreeId, {
      complete: true,
    });
  } catch (error) {
    throw new CoreLifecycleRefusedError(
      'worktrees-unavailable',
      "Couldn't read this project's worktrees. Try again.",
      error,
    );
  }
  if (row === undefined)
    throw new CoreLifecycleRefusedError(
      'not-found',
      `Worktree ${worktreeId} not found.`,
    );
  return row;
}

export function createW5HostedWorktreeRepairModule(
  options: W5HostedWorktreeRepairModuleOptions,
): RuntimeModule {
  const binding = createW5DaemonMetadataBinding(options);
  const turns = new Map<string, Promise<void>>();
  const takeTurn = async (
    params: CoreWorktreeRepairParams,
    context: CanopyHandlerContext,
  ): Promise<() => void> => {
    const key = JSON.stringify([params.workspaceId, params.worktreeId]);
    const previous = turns.get(key) ?? Promise.resolve();
    const mine = settleable();
    const tail = previous.then(() => mine.promise);
    turns.set(key, tail);
    void tail.then(() => {
      if (turns.get(key) === tail) turns.delete(key);
    });
    const leave = (): void => mine.resolve();
    try {
      await waitForTurn(previous, context.signal, context.metadata.deadlineAt);
    } catch (error) {
      leave();
      throw error;
    }
    return leave;
  };
  const worktreeListLock = (workspaceId: string): W5RepositoryLock => ({
    kind: 'list',
    path: w5RecordPathFor(binding.root, { kind: 'worktrees', workspaceId }),
  });
  const receiptCommit = async <T>(
    commitOptions: W5CommitOptions,
    work: () => Promise<T>,
  ): Promise<T> => {
    let decided = false;
    try {
      return await binding.store.withCommit(commitOptions, async () => {
        const value = await work();
        decided = true;
        return value;
      });
    } catch (error) {
      if (
        !decided ||
        error instanceof W5CommitRefusedError ||
        error instanceof W5FileWriteRefusedError ||
        error instanceof W5RevisionConflictError
      )
        throw error;
      throw completionOutcomeUnknown(error);
    }
  };
  const readConfig = async (
    workspaceId: string,
  ): Promise<WorkspaceConfigFile> => {
    const detail = options.normalizeWorkspaceConfig(
      await binding.readManifest(workspaceId),
    );
    if (detail.authority === 'unreadable')
      throw new CoreLifecycleRefusedError(
        'configuration-unavailable',
        "Couldn't read this project's settings. Try again.",
      );
    return detail.config;
  };
  const members = async (
    workspaceId: string,
    context: CanopyHandlerContext,
  ): Promise<{
    readonly configured: WorkspaceConfigFile['repos'];
    readonly effective: readonly MemberRepository[];
  }> => {
    const config = await readConfig(workspaceId);
    if (config.type === 'single-repo' || !config.sourceRepoPath)
      return { configured: config.repos, effective: config.repos };
    const source = await options.readProjectConfig(
      await options.resolveReferenceRepoPath(config.sourceRepoPath, context),
    );
    if (
      source === null ||
      !Object.prototype.hasOwnProperty.call(source, 'repos')
    )
      return { configured: config.repos, effective: config.repos };
    return {
      configured: config.repos,
      effective: overlaySourceRepos(config, { repos: manifestReposOf(source) })
        .repos,
    };
  };
  const rootFiles = (
    target: WorktreeCreateTarget,
    context: CanopyHandlerContext,
  ): WorkspaceRootRepairPorts<Record<string, unknown>> => ({
    ...nodeWorkspaceRootFiles<Record<string, unknown>>(
      {
        configFileName: (root) => options.configFileName(root),
        readConfig: (root) => options.readProjectConfig(root),
        writeConfig: (root, manifest) =>
          options.writeProjectConfig(root, manifest),
      },
      options.platform,
    ),
    readSettings: async () => {
      const config = await readConfig(target.workspaceId);
      return {
        ...(config.sourceRepoPath !== undefined && {
          sourceRepoPath: config.sourceRepoPath,
        }),
        repairManifest: workspaceRootRepairManifest(config.repos),
      };
    },
    resolveReferenceRepoPath: (sourceRepoPath: string) =>
      options.resolveReferenceRepoPath(sourceRepoPath, context),
    readReferenceManifest: (referenceRepoPath: string) =>
      options.readProjectConfig(referenceRepoPath).catch(() => null),
  });
  const refuseUnrepairableRootFiles = async (
    params: CoreWorktreeRepairParams,
    context: CanopyHandlerContext,
  ): Promise<void> => {
    const root = await host
      .forCall(context)
      .locate({
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
      })
      .then(
        (at) => at.path,
        () => undefined,
      );
    if (root === undefined) return;
    for (const name of ['.gitignore', options.configFileName(root)]) {
      const entry = await stat(join(root, name)).catch(() => undefined);
      if (entry && (!entry.isFile() || entry.size > REGULAR_FILE_MAX_BYTES))
        throw new CoreLifecycleRefusedError(
          'repair-failed',
          new RepairFileRefusedError(
            name,
            entry.isFile() ? 'too-large' : 'not-regular',
          ).message,
        );
    }
  };
  const runKeyed = createW5KeyedOperationRunner({
    getReceiptStore: () =>
      options.getReceiptStore?.(binding.store) ?? binding.store,
  });
  const host = createDaemonWorktreeLifecycleHost({
    ...options.lifecycle,
    rootFiles,
    getReceiptStore: (store) => options.getReceiptStore?.(store) ?? store,
    updateRow: async (target, apply) => {
      const outcome = await binding.worktreeRows.update(
        target.workspaceId,
        target.worktreeId,
        REPAIR,
        (row) => {
          const read = daemonRowOf(row);
          const next = apply(read);
          return next === null ? null : withDaemonRow(row, read, next);
        },
      );
      return {
        found: outcome.found,
        row: outcome.row === null ? null : daemonRowOf(outcome.row),
      };
    },
  });
  const definition = CORE_WORKTREE_REPAIR_INSTRUCTION_DEFINITIONS[REPAIR];

  const repairTargets = async (
    workspaceId: string,
    row: RepairRow | undefined,
    context: CanopyHandlerContext,
  ): Promise<{
    readonly configured: WorkspaceConfigFile['repos'];
    readonly targets: MemberCheckoutRepairTarget<MemberRepository>[];
  }> => {
    const served = await members(workspaceId, context);
    const included = row?.includedRepoIds;
    return {
      configured: served.configured,
      targets: memberCheckoutRepairTargets(
        served.configured,
        served.effective.filter(
          (repo) => included === undefined || included.includes(repo.id),
        ),
        row?.creation,
      ),
    };
  };

  async function repair(
    params: CoreWorktreeRepairParams,
    context: CanopyHandlerContext,
    commitOptions: W5CommitOptions,
    beforeEffects: () => void,
  ): Promise<CoreWorktreeRepairResult> {
    const { workspaceId, worktreeId, branchName } = params;
    const finish = (
      work: () => Promise<CoreWorktreeRepairResult>,
    ): Promise<CoreWorktreeRepairResult> =>
      receiptCommit(
        { ...commitOptions, locks: [worktreeListLock(workspaceId)] },
        async () => {
          const result = CoreWorktreeRepairResultSchema.parse(await work());
          setW5CommitOutcome(result);
          return result;
        },
      );
    const ports = host.forCall(context);
    const record = { workspaceId, worktreeId };
    const repositories = new Map<WorktreeCreateTarget, string>();
    const repositoryOf = (target: WorktreeCreateTarget): string => {
      const repository = repositories.get(target);
      if (repository === undefined) throw new Error('Unknown repair checkout.');
      return repository;
    };
    const path = async (target: WorktreeCreateTarget): Promise<string> =>
      (await ports.locate(target)).path;
    const sameRepository = async <T>(
      target: WorktreeCreateTarget,
      value: T,
    ): Promise<T> => {
      const configured = (await readConfig(workspaceId)).repos.find(
        (repo) => repo.id === target.repoId,
      );
      if (
        typeof configured?.repoPath !== 'string' ||
        !sameRepositoryPath(configured.repoPath, repositoryOf(target))
      )
        throw new Error(
          `Repo "${target.repoId ?? ''}" changed its repository during the repair.`,
        );
      return value;
    };
    let lastRow: RepairRow | undefined;
    let completed: CoreWorktreeRepairResult | undefined;
    await repairWorktree<RepairRow, { blocking: boolean; message: string }>(
      {
        readRow: async () => {
          lastRow = repairRowOf(
            await admitRow(binding, workspaceId, worktreeId),
          );
          if (
            isRetainedWorktreeCreation(lastRow) &&
            !lastRow.creation?.operationId
          )
            throw new CoreLifecycleRefusedError(
              'repair-failed',
              'The retained creation has no operation ID.',
            );
          return lastRow;
        },
        ensureDataDir: async () => {
          const storageKey = lastRow?.storageKey ?? worktreeId;
          const release = await options
            .admitDataDir(workspaceId, worktreeId, storageKey)
            .catch((error: unknown) => {
              throw new CoreLifecycleRefusedError(
                'not-found',
                error instanceof CanopyOperationError
                  ? error.payload.message
                  : 'This worktree no longer exists.',
                error,
              );
            });
          try {
            beforeEffects();
            await options.ensureDataDir(workspaceId, storageKey);
          } finally {
            release();
          }
        },
        rootFiles: {
          repair: (target, restore) => ports.rootFiles.repair(target, restore),
        },
        checkouts: async (row): Promise<WorktreeRepairCheckout[]> => {
          const { configured, targets } = await repairTargets(
            workspaceId,
            row,
            context,
          );
          if (!daemonPlacesRepairTargets(configured, targets))
            throw new Error(
              'A checkout folder of this worktree belongs to no configured repository.',
            );
          return targets.map(({ dirName, repo, members: memberFolders }) => {
            const target = { workspaceId, worktreeId, repoId: dirName };
            repositories.set(target, repo.repoPath);
            return {
              target,
              repoId: repo.id,
              name: repo.name,
              members: memberFolders.map((member) => {
                const memberTarget = {
                  workspaceId,
                  worktreeId,
                  repoId: member.dirName,
                };
                repositories.set(memberTarget, member.repo.repoPath);
                return { target: memberTarget, name: member.repo.name };
              }),
            };
          });
        },
        folders: {
          exists: async (target) => options.folderExists(await path(target)),
          isRegistered: async (target, checkout) =>
            sameRepository(
              checkout.target,
              await options.checkoutRegistered(
                checkout.target,
                await path(target),
                context,
              ),
            ),
        },
        dirs: { prepareParent: (target) => ports.dirs.prepareParent(target) },
        branchFacts: ports.branchFacts,
        git: {
          add: async (target, branch, mode) => {
            await sameRepository(target, undefined);
            return sameRepository(
              target,
              await ports.git.add(target, branch, mode),
            );
          },
        },
        decisions: {
          recordCheckoutRepository: async (checkout, createdAt) => {
            const outcome = await ports.decisions.applyRecoveryDecision(
              record,
              {
                kind: 'recovery.record-checkout-repository',
                createdAt,
                checkoutPath: await path(checkout.target),
                repositoryPath: repositoryOf(checkout.target),
              },
            );
            if (outcome.status === 'not-found')
              throw new CoreLifecycleRefusedError(
                'not-found',
                'This worktree was removed or replaced during the repair.',
              );
          },
          completeSourceRootRepair: async (createdAt, operationId) => {
            let row: DaemonWorktreeRow | null = null;
            completed = await finish(async () => {
              const outcome = await ports.decisions.applyRecoveryDecision(
                record,
                {
                  kind: 'recovery.complete-source-root-repair',
                  createdAt,
                  operationId,
                },
              );
              row = outcome.worktree;
              if (
                row?.creation?.operationId !== operationId ||
                row.creation.state !== 'complete'
              )
                throw new CoreLifecycleRefusedError(
                  'repair-failed',
                  'Worktree creation changed while repairing its checkout.',
                );
              return {
                workspaceId,
                worktreeId,
                branchName,
                createdAt,
                completedBranchName: row.branchName,
              };
            });
            return row;
          },
        },
      },
      {
        workspaceId,
        worktreeId,
        branchName: params.branchName,
        ...(params.existingBranch !== undefined && {
          existingBranch: params.existingBranch,
        }),
        restoreClaudeMd: params.restoreClaudeMd ?? true,
        ...(params.trackedRepoBaseBranches !== undefined && {
          trackedRepoBaseBranches: params.trackedRepoBaseBranches,
        }),
      },
    ).catch((error: unknown) => {
      throw repairFailure(error);
    });
    return (
      completed ??
      finish(() => Promise.resolve({ workspaceId, worktreeId, branchName }))
    );
  }

  return defineRuntimeModule({
    name: REPAIR,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: { [REPAIR]: definition },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [REPAIR]: async (
          params,
          context,
        ): Promise<CoreWorktreeRepairResult> => {
          const releases: (() => void)[] = [];
          try {
            return await runKeyed(
              {
                caller: w5DaemonReceiptCaller(
                  context.caller.principalId,
                  'desktop',
                ),
                operation: REPAIR,
                idempotencyKey: params._meta.idempotencyKey,
                parameters: {
                  workspaceId: params.workspaceId,
                  worktreeId: params.worktreeId,
                  branchName: params.branchName,
                  ...(params.existingBranch !== undefined && {
                    existingBranch: params.existingBranch,
                  }),
                  ...(params.restoreClaudeMd !== undefined && {
                    restoreClaudeMd: params.restoreClaudeMd,
                  }),
                  ...(params.trackedRepoBaseBranches !== undefined && {
                    trackedRepoBaseBranches: params.trackedRepoBaseBranches,
                  }),
                },
                admit: async () => {
                  if (
                    params.workspaceId ===
                    W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID
                  )
                    throw new CoreLifecycleRefusedError(
                      'read-only-scope',
                      W5_READ_ONLY_SCOPE_MESSAGE,
                    );
                  await admitW5Workspace(binding, params.workspaceId);
                  const row = await admitRow(
                    binding,
                    params.workspaceId,
                    params.worktreeId,
                  );
                  const { configured, targets } = await repairTargets(
                    params.workspaceId,
                    repairRowOf(row),
                    context,
                  ).catch((error: unknown) => {
                    if (error instanceof CoreLifecycleRefusedError) throw error;
                    throw new CoreLifecycleRefusedError(
                      'configuration-unavailable',
                      "Couldn't read this project's settings. Try again.",
                      error,
                    );
                  });
                  if (!daemonPlacesRepairTargets(configured, targets))
                    throw new CoreLifecycleRefusedError(
                      'repair-failed',
                      'A checkout folder of this worktree belongs to no configured repository.',
                    );
                  await refuseUnrepairableRootFiles(params, context);
                  const release = await options.guard?.(
                    REPAIR,
                    params,
                    context,
                  );
                  if (release) releases.push(release);
                },
                isPreEffectRefusal: (error) =>
                  error instanceof CoreLifecycleRefusedError ||
                  error instanceof CoreWorkspaceAddressRefusedError,
              },
              (value) => CoreWorktreeRepairResultSchema.parse(value),
              async (commitOptions, attempt) => {
                const stopped = (): Error =>
                  attempt.validationError(
                    new Error(
                      'The worktree repair was stopped before it began.',
                    ),
                  );
                const leave = await takeTurn(params, context).catch(() => {
                  throw stopped();
                });
                try {
                  return await repair(params, context, commitOptions, () => {
                    const { deadlineAt } = context.metadata;
                    if (
                      context.signal.aborted ||
                      (deadlineAt !== undefined &&
                        Date.parse(deadlineAt) <= Date.now())
                    )
                      throw stopped();
                    context.markDispatched?.();
                    attempt.beforeEffects();
                  });
                } finally {
                  leave();
                }
              },
            );
          } catch (error) {
            throw toCoreLifecycleWireError(definition, REPAIR, error);
          } finally {
            for (const release of releases) release();
          }
        },
      },
      streams: {},
    },
  });
}
