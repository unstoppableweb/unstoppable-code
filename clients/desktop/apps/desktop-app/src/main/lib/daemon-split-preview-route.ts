import type {
  SplitTemporaryWorkspaceDestructiveApprovalRequest,
  SplitTemporaryWorkspaceDestructiveApprovalResponse,
  SplitTemporaryWorkspacePreviewRepo,
  SplitTemporaryWorkspacePreviewRequest,
  SplitTemporaryWorkspacePreviewResponse,
  SplitTemporaryWorkspaceRequest,
} from '@canopy/desktop-shared/types';
import type {
  CoreWorkspaceSplitTemporaryApproveDestructiveParams,
  CoreWorkspaceSplitTemporaryApproveDestructiveResult,
  CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams,
  CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult,
  CoreWorkspaceSplitTemporaryPreviewResult,
} from '@canopy/protocol/canopy-core';
import {
  approveDaemonSplitTemporaryDestructiveOnDaemon,
  consumeDaemonSplitTemporaryDestructiveApprovalOnDaemon,
  queryDaemonSplitTemporaryPreview,
} from '../canopy-runtime/electron-daemon-split-preview-access';
import { flushSplitChatState } from './split-temporary-workspace-items';
import { validateId } from './validation';
import { readWorkspaceConfigDetailed } from './workspace-persistence';

/**
 * Projects the path-free daemon wire response of
 * `core.workspace.splitTemporary.preview` onto the legacy desktop IPC response
 * shape by attaching each child repository's `repoPath` locally (CAN-9912).
 */
export async function projectDaemonSplitTemporaryPreviewToLegacy(
  workspaceId: string,
  wire: CoreWorkspaceSplitTemporaryPreviewResult,
  lookupRepoPaths: (
    workspaceId: string,
  ) => Promise<ReadonlyMap<string, string>>,
): Promise<SplitTemporaryWorkspacePreviewResponse> {
  const repoPathById = await lookupRepoPaths(workspaceId);
  const repos: SplitTemporaryWorkspacePreviewRepo[] = wire.repos.map(
    (repo): SplitTemporaryWorkspacePreviewRepo => {
      const repoPath = repoPathById.get(repo.repoId);
      if (repoPath === undefined) {
        throw new Error(
          `Project ${workspaceId} repository ${repo.repoId} path is unavailable`,
        );
      }
      return {
        repoId: repo.repoId,
        repoName: repo.repoName,
        repoPath,
        ...(repo.destinationWorkspaceId !== undefined
          ? { destinationWorkspaceId: repo.destinationWorkspaceId }
          : {}),
        destinationWorkspaceName: repo.destinationWorkspaceName,
        removalMode: repo.removalMode,
        chats: repo.chats,
        pipelines: repo.pipelines,
        plans: repo.plans,
      };
    },
  );
  return {
    previewRevision: wire.previewRevision,
    repos,
    root: wire.root,
  };
}

async function readLocalWorkspaceRepoPaths(
  workspaceId: string,
): Promise<ReadonlyMap<string, string>> {
  const detail = await readWorkspaceConfigDetailed(workspaceId);
  if (detail.authority !== 'ok' || detail.config.type !== 'multi-repo') {
    return new Map();
  }
  return new Map(detail.config.repos.map((repo) => [repo.id, repo.repoPath]));
}

export interface DaemonSplitTemporaryPreviewRouteDeps {
  readonly flushScope?: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<void>;
  readonly queryPreview?: (params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<CoreWorkspaceSplitTemporaryPreviewResult>;
  readonly lookupRepoPaths?: (
    workspaceId: string,
  ) => Promise<ReadonlyMap<string, string>>;
}

/**
 * Desktop route entry point for `workspace:split-temporary-preview` (CAN-9912).
 * Flushes main-owned chat state (`flushSplitChatState` ->
 * `getChatStateService().flushScope`) before querying the daemon so the daemon
 * reads committed V2/V1 chat state and computes a `previewRevision` matching
 * legacy main.
 */
export async function previewDaemonSplitTemporaryWorkspaceWorktree(
  request: SplitTemporaryWorkspacePreviewRequest,
  deps?: DaemonSplitTemporaryPreviewRouteDeps,
): Promise<SplitTemporaryWorkspacePreviewResponse> {
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (deps?.flushScope) {
    await deps.flushScope(request.workspaceId, request.worktreeId);
  } else {
    await flushSplitChatState(request.workspaceId, request.worktreeId);
  }
  const params = {
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
  };
  const wire = deps?.queryPreview
    ? await deps.queryPreview(params)
    : await queryDaemonSplitTemporaryPreview(params);
  return projectDaemonSplitTemporaryPreviewToLegacy(
    request.workspaceId,
    wire,
    deps?.lookupRepoPaths ?? readLocalWorkspaceRepoPaths,
  );
}

export interface DaemonSplitTemporaryApprovalRouteDeps {
  readonly flushScope?: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<void>;
  readonly approveDestructive?: (
    params: CoreWorkspaceSplitTemporaryApproveDestructiveParams,
  ) => Promise<CoreWorkspaceSplitTemporaryApproveDestructiveResult>;
  readonly consumeDestructiveApproval?: (
    params: CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams,
  ) => Promise<CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult>;
}

/**
 * Desktop route entry point for `workspace:split-temporary-approve-destructive`
 * (CAN-9912). Flushes chat state before invoking `core-daemon` so the daemon
 * recomputes the canonical preview and mints a single-use destructive approval
 * token bound to `previewRevision`.
 */
export async function approveDaemonSplitTemporaryWorkspaceDestructive(
  request: SplitTemporaryWorkspaceDestructiveApprovalRequest,
  deps?: DaemonSplitTemporaryApprovalRouteDeps,
): Promise<SplitTemporaryWorkspaceDestructiveApprovalResponse> {
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (deps?.flushScope) {
    await deps.flushScope(request.workspaceId, request.worktreeId);
  } else {
    await flushSplitChatState(request.workspaceId, request.worktreeId);
  }
  const params: CoreWorkspaceSplitTemporaryApproveDestructiveParams = {
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
    selections: request.selections,
    ...(request.rootAction !== undefined
      ? { rootAction: request.rootAction }
      : {}),
    previewRevision: request.previewRevision,
  };
  const result = deps?.approveDestructive
    ? await deps.approveDestructive(params)
    : await approveDaemonSplitTemporaryDestructiveOnDaemon(params);
  return {
    approvalToken: result.approvalToken,
  };
}

/**
 * Consumes a daemon-minted destructive approval token against the path-free
 * projection of the locked split plan before split execution begins (CAN-9912).
 */
export async function consumeDaemonSplitTemporaryWorkspaceDestructiveApproval(
  request: SplitTemporaryWorkspaceRequest,
  preview: SplitTemporaryWorkspacePreviewResponse,
  deps?: Pick<
    DaemonSplitTemporaryApprovalRouteDeps,
    'consumeDestructiveApproval'
  >,
): Promise<void> {
  const params: CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams = {
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
    selections: request.selections,
    ...(request.rootAction !== undefined
      ? { rootAction: request.rootAction }
      : {}),
    ...(request.previewRevision !== undefined
      ? { previewRevision: request.previewRevision }
      : {}),
    ...(request.destructiveApprovalToken !== undefined
      ? { destructiveApprovalToken: request.destructiveApprovalToken }
      : {}),
    preview: {
      previewRevision: preview.previewRevision,
      root: {
        present: preview.root.present,
        canArchive: preview.root.canArchive,
      },
      repos: preview.repos.map((repo) => ({
        repoId: repo.repoId,
        removalMode: repo.removalMode,
        ...(repo.destinationWorkspaceId !== undefined
          ? { destinationWorkspaceId: repo.destinationWorkspaceId }
          : {}),
      })),
    },
  };
  if (deps?.consumeDestructiveApproval) {
    await deps.consumeDestructiveApproval(params);
  } else {
    await consumeDaemonSplitTemporaryDestructiveApprovalOnDaemon(params);
  }
}
