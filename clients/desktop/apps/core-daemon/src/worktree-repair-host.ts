import { constants } from 'node:fs';
import { access, mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CanopyHandlerContext,
  RuntimeInstructionGuard,
} from '@canopy/core-runtime';
import type { RecordedWorkerGitHosts } from '@canopy/core-runtime/node/git/recorded-worker-git-hosts';
import type { GitChildEnvironment } from '@canopy/core-runtime/node/git/repository-reads';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { W5HostedWorktreeRepairModuleOptions } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-repair-module';
import {
  resolveWorktreeStoreRoots,
  worktreeStorePath,
} from '@canopy/core-runtime/node/worktree/storage-layout';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol';
import { WorkerGitWorktreeAddParamsSchema } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  daemonRepairProjectConfig,
  desktopSharedConfigFileName,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import type { WorktreeRootLookup } from '@canopy/core-runtime/node';
import { worktreeDataFenceKey } from '@canopy/core-runtime/node';
import { worktreeRowFor } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { createWorktreeDataAdmission } from '@canopy/core-runtime/node/worktree-data-admission';
import type { CleanedWorktreeData } from './plan-detected-sources';

export type DaemonWorktreeRepairReach = Omit<
  W5HostedWorktreeRepairModuleOptions,
  'host' | 'getReceiptStore' | 'pathFlavor' | 'guard'
>;

export interface DaemonWorktreeRepairInputs {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly gitHosts: Pick<
    RecordedWorkerGitHosts,
    'addBranchFacts' | 'checkoutRegistered'
  >;
  readonly serializedGuard: RuntimeInstructionGuard;
  readonly admitDataKey: (key: string) => () => void;
  readonly cleaned?: CleanedWorktreeData;
  readonly lookupWorktreeRoot: WorktreeRootLookup<string | undefined>;
  readonly resolveReferenceRepoPath: (
    sourceRepoPath: string,
    environment?: GitChildEnvironment,
  ) => Promise<string>;
  readonly instruction: (
    operation: 'worker.git.worktree.add',
    params: ReturnType<typeof WorkerGitWorktreeAddParamsSchema.parse>,
    context: Pick<CanopyHandlerContext, 'caller' | 'metadata' | 'execution'>,
  ) => Promise<unknown>;
}

const notFound = (
  workspaceId: string,
  worktreeId: string,
): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'not_found',
    code: 'core.worktree.notFound',
    message: `Worktree ${worktreeId} not found in project ${workspaceId}`,
    retry: { kind: 'never' },
  });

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

function detached(context: CanopyHandlerContext): CanopyHandlerContext {
  const metadata = { ...context.metadata };
  delete metadata.deadlineAt;
  delete metadata.dispatchId;
  return {
    requestId: context.requestId,
    caller: context.caller,
    metadata,
    signal: new AbortController().signal,
    ...(context.execution !== undefined && { execution: context.execution }),
    ...(context.lease !== undefined && { lease: context.lease }),
  };
}

export function createDaemonWorktreeRepairReach(
  inputs: DaemonWorktreeRepairInputs,
): DaemonWorktreeRepairReach {
  const dataDir = (workspaceId: string, storageKey: string): string => {
    if (!isValidId(storageKey))
      throw new Error('This worktree has no valid storage key.');
    return worktreeStorePath(
      'worktree-data',
      resolveWorktreeStoreRoots({
        dataRoot: inputs.dataRoot,
        workspaceId,
        chatRootKind: 'workspace',
      }),
      storageKey,
    );
  };
  const dataAdmission = createWorktreeDataAdmission({
    admitKey: inputs.admitDataKey,
    worktreeExists: ({ projectId, worktreeId }) =>
      inputs.cleaned?.recentlyCleaned(
        worktreeDataFenceKey(projectId, worktreeId),
      ) !== true && worktreeRowFor(projectId, worktreeId) !== undefined,
  });
  return {
    lifecycle: {
      dataRoot: inputs.dataRoot,
      workerInstruction: async (operation, params, context, grant) => {
        if (operation !== 'worker.git.worktree.add')
          throw new Error(`Worktree repair dispatches no ${operation}.`);
        const { traceparent, tracestate } = context.metadata;
        return inputs.instruction(
          operation,
          WorkerGitWorktreeAddParamsSchema.parse(params),
          {
            caller: {
              ...context.caller,
              grants: context.caller.grants.filter((held) => held === grant),
            },
            metadata: {
              ...(traceparent !== undefined && { traceparent }),
              ...(tracestate !== undefined && { tracestate }),
            },
            ...(context.execution !== undefined && {
              execution: context.execution,
            }),
          },
        );
      },
      workerQuery: (operation) =>
        Promise.reject(
          new Error(`Worktree repair dispatches no ${operation}.`),
        ),
      addBranchFacts: async (target, branch, context) => {
        const scope = {
          workspaceId: target.workspaceId,
          worktreeId: target.worktreeId,
          ...(target.repoId !== undefined && { repoId: target.repoId }),
        };
        const running = detached(context);
        const release = await inputs.serializedGuard(
          'worker.git.worktree.add',
          { scope },
          running,
        );
        try {
          return await inputs.gitHosts.addBranchFacts(scope, branch, running);
        } finally {
          release?.();
        }
      },
      locate: async (target) => {
        const root = await inputs.lookupWorktreeRoot(
          target.workspaceId,
          target.worktreeId,
        );
        if (root === undefined)
          throw notFound(target.workspaceId, target.worktreeId);
        if (
          target.repoId === undefined ||
          target.repoId === WORKSPACE_ROOT_REPO_ID
        )
          return { path: root };
        if (!isValidId(target.repoId))
          throw notFound(target.workspaceId, target.worktreeId);
        return { path: join(root, 'repos', target.repoId) };
      },
      makeDirectory: async (path) => {
        await mkdir(path, { recursive: true });
      },
    },
    normalizeWorkspaceConfig: (manifest) =>
      desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(manifest),
    resolveReferenceRepoPath: (sourceRepoPath, context) =>
      inputs.resolveReferenceRepoPath(
        sourceRepoPath,
        context.execution?.childEnvironment,
      ),
    readProjectConfig: (dir) => daemonRepairProjectConfig.read(dir),
    writeProjectConfig: (dir, file) =>
      daemonRepairProjectConfig.write(dir, file),
    configFileName: (root) => desktopSharedConfigFileName(root),
    platform: inputs.platform,
    admitDataDir: (workspaceId, worktreeId, storageKey) => {
      const path = dataDir(workspaceId, storageKey);
      return dataAdmission(
        { projectId: workspaceId, worktreeId },
        { creates: async () => !(await folderExists(path)) },
      );
    },
    ensureDataDir: async (workspaceId, storageKey) => {
      await mkdir(dataDir(workspaceId, storageKey), { recursive: true });
    },
    folderExists,
    checkoutRegistered: (target, path, context) =>
      inputs.gitHosts.checkoutRegistered(
        {
          workspaceId: target.workspaceId,
          worktreeId: target.worktreeId,
          ...(target.repoId !== undefined && { repoId: target.repoId }),
        },
        path,
        detached(context),
      ),
  };
}
