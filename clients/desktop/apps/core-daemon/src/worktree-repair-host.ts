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

/*
 * The daemon's reach for `core.worktree.repair` (CAN-10303): the Git add as
 * the caller, the branch facts and registration on the recorded Git hosts,
 * checkout locations from the trusted records, and the files repair writes
 * as the desktop writes them. The module reads the workspace settings and
 * makes every decision.
 *
 * Every Git process the repair runs gets the request's forwarded execution
 * (main's repository-write environment), audited as a set:
 * - the reference checkout's `rev-parse --git-common-dir` (the source
 *   repository's settings and root files);
 * - the branch probe's bounded origin fetch and its local and remote ref
 *   reads (`addBranchFacts`);
 * - the registration read of a present checkout (`checkoutRegistered`);
 * - `worker.git.worktree.add`, which runs every Git step of the add
 *   (including any hooks, LFS or submodule work Git starts) with it.
 * Nothing else in the repair runs Git: the root files, folders and rows are
 * filesystem and W5 work.
 */

/** What the daemon's composition hands the repair module. */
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
  /** The repository chain's admission, released before the add queues on it. */
  readonly serializedGuard: RuntimeInstructionGuard;
  /** The mutation fence's admission of a worktree data key. */
  readonly admitDataKey: (key: string) => () => void;
  /** Worktrees whose data a lifted dataCleanup hold removed. */
  readonly cleaned?: CleanedWorktreeData;
  readonly lookupWorktreeRoot: WorktreeRootLookup<string | undefined>;
  /** The reference checkout, read with a request's forwarded Git environment. */
  readonly resolveReferenceRepoPath: (
    sourceRepoPath: string,
    environment?: GitChildEnvironment,
  ) => Promise<string>;
  /** The daemon runtime's dispatcher, once it is up. */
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

/** As the desktop's `pathExists`: a folder it cannot list, or a broken link, is missing. */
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

/**
 * The context a started repair's own Git reads run under: a signal the caller
 * cannot abort, so a disconnect never stops it between effects. It drops the
 * request's deadline, which only that signal enforced, so the serialized Git
 * guard bounds the probe's queue wait with its own ceiling; and its dispatch
 * id, so no Git-action cancel reaches it. It keeps the caller and its lease,
 * which the fence admits, and the forwarded execution, Git's environment.
 */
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
  // As the detected plans' writes (CAN-9910): the data fence admits first,
  // and a directory repair would create is refused once the worktree's row
  // is gone or its data was just removed, so a late repair never brings
  // deleted data back (CAN-10303 R14).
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
      // The add runs as the wire caller, with only the grant it needs: a
      // started repair is never aborted by the caller's signal or deadline.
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
            // Main's repository-write environment, as the in-process add uses.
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
      // Runs after repair's first effects: admitted and read detached, with
      // the fetch bounded on the write host, so the chain is never held
      // past its timeout.
      addBranchFacts: async (target, branch, context) => {
        const scope = {
          workspaceId: target.workspaceId,
          worktreeId: target.worktreeId,
          ...(target.repoId !== undefined && { repoId: target.repoId }),
        };
        const running = detached(context);
        // Admitted as the add it decides, so a sibling's archive or Auto
        // Delete hold passes it as it passes the add.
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
      // From the records: the worktree's home, and a member at repos/<id>.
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
    // One non-blocking, bounded open per read or write (regular-file-io).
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
