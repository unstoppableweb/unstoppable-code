import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  CanopyHandlerContext,
  RuntimeInstructionGuard,
} from '@canopy/core-runtime';
import type { WorktreeRootLookup } from '@canopy/core-runtime/node';
import type {
  GitChildEnvironment,
  GitRepositoryReader,
  GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';
import {
  createWorktreeRemovalCoordinator,
  type WorktreeRemovalCoordinator,
} from '@canopy/core-runtime/node/git/safe-worktree-removal';
import type { W5HostedWorktreeRepoMembershipReach } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-repo-membership-module';
import {
  CoreHookRunStopParamsSchema,
  WorkerGitWorktreeAddParamsSchema,
} from '@canopy/protocol/canopy-core';
import {
  daemonRepairProjectConfig,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import type { DaemonPreferenceDocument } from './preferences';

const GIT_READ_TIMEOUT_MS = 15_000;

export interface DaemonWorktreeRepoMembershipInputs {
  readonly platform?: NodeJS.Platform;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly envPrefixes?: readonly string[];
  readonly worktreeRemoval?: WorktreeRemovalCoordinator;
  readonly git: GitRepositoryReader;
  readonly writes: GitRepositoryWritePort;
  readonly serializedGuard: RuntimeInstructionGuard;
  readonly lookupWorktreeRoot: WorktreeRootLookup<string | undefined>;
  readonly resolveReferenceRepoPath: (
    sourceRepoPath: string,
    environment?: GitChildEnvironment,
  ) => Promise<string>;
  readonly preferences: () => DaemonPreferenceDocument | undefined;
  readonly instruction: (
    operation: 'worker.git.worktree.add' | 'core.initiatedWork.hookRun.stop',
    params: unknown,
    context: Pick<CanopyHandlerContext, 'caller' | 'metadata' | 'execution'>,
  ) => Promise<unknown>;
}

async function folderExists(path: string): Promise<boolean> {
  try {
    const entry = await stat(path);
    if (entry.isDirectory()) await readdir(path);
    else await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function detachedContext(context: CanopyHandlerContext): CanopyHandlerContext {
  const metadata = { ...context.metadata };
  delete metadata.deadlineAt;
  delete metadata.dispatchId;
  return {
    requestId: context.requestId,
    caller: context.caller,
    metadata,
    signal: new AbortController().signal,
    ...(context.execution !== undefined
      ? { execution: context.execution }
      : {}),
    ...(context.lease !== undefined ? { lease: context.lease } : {}),
  };
}

function branchFromSymbolicHead(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('refs/heads/')) return null;
  const branch = trimmed.slice('refs/heads/'.length);
  return branch.length > 0 ? branch : null;
}

function isBranchCheckedOutInPorcelain(
  porcelain: string,
  branchName: string,
): boolean {
  const target = `branch refs/heads/${branchName}`;
  for (const rawLine of porcelain.split(/\r?\n/)) {
    if (rawLine.trim() === target) return true;
  }
  return false;
}

function withTimeoutSignal(ms: number): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

export function createDaemonWorktreeRepoMembershipReach(
  inputs: DaemonWorktreeRepoMembershipInputs,
): W5HostedWorktreeRepoMembershipReach {
  const worktreeRemoval =
    inputs.worktreeRemoval ??
    createWorktreeRemovalCoordinator({
      platform: inputs.platform ?? hostPlatformOperatingSystem(),
      ...(inputs.environment !== undefined ? { env: inputs.environment } : {}),
      ...(inputs.envPrefixes !== undefined
        ? { envPrefixes: inputs.envPrefixes }
        : {}),
    });

  const runWrite = (
    cwd: string,
    write: Parameters<GitRepositoryWritePort['run']>[0],
    context: CanopyHandlerContext,
    signalOverride?: AbortSignal,
  ): ReturnType<GitRepositoryWritePort['run']> =>
    inputs.writes.run(
      write,
      cwd,
      context.execution?.childEnvironment,
      signalOverride ?? detachedContext(context).signal,
    );

  const removeCheckoutSafely = async (
    repoPath: string,
    checkoutPath: string,
    context: CanopyHandlerContext,
  ): Promise<void> => {
    await worktreeRemoval.removeWorktreeCheckout({
      repoPath,
      checkoutPath,
      parentSignal: detachedContext(context).signal,
      fallbackRemoveOnFailure: true,
      runWorktreeRemove: (repo, target, signal) =>
        runWrite(
          repo,
          { kind: 'worktree-remove', path: target },
          context,
          signal,
        ),
      unregisterCheckout: (repo, path, signal) =>
        runWrite(
          repo,
          { kind: 'worktree-remove', path, force: false },
          context,
          signal,
        ),
    });
  };

  return {
    normalizeWorkspaceConfig: (manifest) =>
      desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(manifest),
    resolveReferenceRepoPath: (sourceRepoPath, context) =>
      inputs.resolveReferenceRepoPath(
        sourceRepoPath,
        context.execution?.childEnvironment,
      ),
    readProjectConfig: (dir) => daemonRepairProjectConfig.read(dir),
    locateWorktreeRoot: async (workspaceId, worktreeId) =>
      inputs.lookupWorktreeRoot(workspaceId, worktreeId),
    folderExists,
    readCurrentBranch: async (directory, context) => {
      const { signal, cleanup } = withTimeoutSignal(GIT_READ_TIMEOUT_MS);
      try {
        const result = await inputs.git.read(
          { kind: 'symbolic-head' },
          directory,
          {
            signal,
            environment: context.execution?.childEnvironment,
          },
        );
        return branchFromSymbolicHead(result);
      } catch {
        return null;
      } finally {
        cleanup();
      }
    },
    isLocalBranchCheckedOutElsewhere: async (repoPath, branchName, context) => {
      const localCheck = await runWrite(
        repoPath,
        { kind: 'local-branch', branch: branchName },
        context,
      ).catch(() => ({ exitCode: 1, stdout: '' }));
      if (localCheck.exitCode !== 0) return false;

      const { signal, cleanup } = withTimeoutSignal(GIT_READ_TIMEOUT_MS);
      try {
        const list = await inputs.git.read(
          { kind: 'worktree-list' },
          repoPath,
          {
            signal,
            environment: context.execution?.childEnvironment,
          },
        );
        return isBranchCheckedOutInPorcelain(list, branchName);
      } catch {
        return false;
      } finally {
        cleanup();
      }
    },
    pruneWorktrees: async (repoPath, context) => {
      await runWrite(repoPath, { kind: 'worktree-prune' }, context);
    },
    addWorktreeCheckout: async (request, context) => {
      const scope = {
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        repoId: request.repoId,
      };
      const params = WorkerGitWorktreeAddParamsSchema.parse(
        request.avoidCheckedOut
          ? {
              scope,
              branch: request.branchName,
              revision: 2,
              startPoint: `refs/heads/${request.branchName}`,
            }
          : {
              scope,
              branch: request.branchName,
            },
      );
      const { traceparent, tracestate } = context.metadata;
      const result = await inputs.instruction(
        'worker.git.worktree.add',
        params,
        {
          caller: {
            ...context.caller,
            grants: ['worker.git.worktree.write'],
          },
          metadata: {
            ...(traceparent !== undefined ? { traceparent } : {}),
            ...(tracestate !== undefined ? { tracestate } : {}),
          },
          ...(context.execution !== undefined
            ? { execution: context.execution }
            : {}),
        },
      );
      if (
        typeof result === 'object' &&
        result !== null &&
        typeof Reflect.get(result, 'branch') === 'string'
      ) {
        const created = String(Reflect.get(result, 'branch'));
        if (created.length > 0) return created;
      }
      return request.branchName;
    },
    rollbackCreatedCheckout: async (repoPath, checkoutPath, context) => {
      await removeCheckoutSafely(repoPath, checkoutPath, context);
    },
    stopRepoHooks: async (request, context) => {
      const key = randomUUID();
      const params = CoreHookRunStopParamsSchema.parse({
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        repoId: request.repoId,
        _meta: { idempotencyKey: key },
      });
      await inputs
        .instruction('core.initiatedWork.hookRun.stop', params, {
          caller: {
            ...context.caller,
            grants: ['core.initiatedWork.write'],
          },
          metadata: { idempotencyKey: key },
        })
        .catch(() => undefined);
    },
    resolveRepoRootFromWorktree: async (checkoutPath, context) => {
      const { signal, cleanup } = withTimeoutSignal(GIT_READ_TIMEOUT_MS);
      try {
        const commonDirResult = await inputs.git.read(
          { kind: 'common-dir' },
          checkoutPath,
          {
            signal,
            environment: context.execution?.childEnvironment,
          },
        );
        const raw = commonDirResult.trim();
        if (!raw) return null;
        const resolvedCommon = isAbsolute(raw)
          ? raw
          : resolve(checkoutPath, raw);
        return dirname(resolvedCommon);
      } catch {
        return null;
      } finally {
        cleanup();
      }
    },
    removeWorktreeCheckout: async (repoPath, checkoutPath, context) => {
      await removeCheckoutSafely(repoPath, checkoutPath, context);
    },
    shouldDeleteBranchOnArchive: async () => {
      const read = await inputs.preferences()?.readTyped();
      return read?.preferences.deleteBranchOnArchive === true;
    },
    deleteMergedBranch: async (repoPath, branchName, context) => {
      const result = await runWrite(
        repoPath,
        { kind: 'delete-branch', branch: branchName },
        context,
      );
      return result.exitCode === 0;
    },
  };
}
