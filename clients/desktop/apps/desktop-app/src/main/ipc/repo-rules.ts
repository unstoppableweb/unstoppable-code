import type { IpcMainInvokeEvent } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  repoRulesScanRequestSchema,
  repoRulesApplyRequestSchema,
  repoRulesPreviewRequestSchema,
  type RepoRulesScanResponse,
  type RepoRulesApplyResponse,
  type RepoRulesStatus,
  type RepoRulesCheckResponse,
  type RepoRulesPreviewResponse,
  type EditorSetupPresence,
} from '@canopy/protocol/repo-rules';
import {
  isRepoRulesLocalCaller,
  REPO_RULES_LOCAL_ONLY_MESSAGE,
} from '@canopy/core-runtime/node/workspace/workspace-repo-rules';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { preserveRuntimeCauseError } from '../canopy-runtime/runtime-cause-error';
import {
  daemonWorkspaceRepoRulesRoute,
  type DaemonWorkspaceRepoRulesRoute,
} from '../lib/daemon-workspace-repo-rules-route';
import { registerIpcHandler } from './register';

async function send<T>(
  call: (route: DaemonWorkspaceRepoRulesRoute) => Promise<T>,
): Promise<T> {
  return call(daemonWorkspaceRepoRulesRoute());
}

export function registerRepoRulesHandlers(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  resolveCaller: (event: IpcMainInvokeEvent) => CanopyCallerDescriptor,
): void {
  const authorize = async (
    event: IpcMainInvokeEvent,
    workspaceId: string,
    worktreeId?: string,
  ): Promise<string> => {
    const caller = resolveCaller(event);
    if (!isRepoRulesLocalCaller(caller))
      throw new Error(REPO_RULES_LOCAL_ONLY_MESSAGE);
    const workspace = await dispatcher.query(
      'core.workspace.get',
      { workspaceId },
      { caller: { ...caller, grants: ['core.workspace.read'] } },
    );
    if (workspace.kind !== 'git') throw new Error('Select a code workspace.');
    if (worktreeId) {
      const worktree = await dispatcher.query(
        'core.worktree.get',
        { worktreeId, scope: { workspaceId } },
        { caller: { ...caller, grants: ['core.worktree.read'] } },
      );
      if (worktree.workspaceId !== workspaceId)
        throw new Error('The checkout does not belong to this workspace.');
    }
    return caller.clientInstanceId;
  };
  registerIpcHandler<[unknown], RepoRulesScanResponse>(
    IPC_CHANNELS.repoRulesScan,
    async (event, input) => {
      const request = repoRulesScanRequestSchema.parse(input);
      const windowId = await authorize(
        event,
        request.workspaceId,
        request.worktreeId,
      );
      return preserveRuntimeCauseError(
        send((route) => route.scan(request, windowId)),
      );
    },
  );
  registerIpcHandler<[unknown], RepoRulesApplyResponse>(
    IPC_CHANNELS.repoRulesApply,
    async (event, input) => {
      const request = repoRulesApplyRequestSchema.parse(input);
      const windowId = await authorize(event, request.workspaceId);
      return preserveRuntimeCauseError(
        send((route) => route.apply(request, windowId)),
      );
    },
  );
  registerIpcHandler<[unknown], RepoRulesStatus>(
    IPC_CHANNELS.repoRulesStatus,
    async (event, input) => {
      const request = repoRulesScanRequestSchema
        .pick({ workspaceId: true })
        .parse(input);
      await authorize(event, request.workspaceId);
      return preserveRuntimeCauseError(send((route) => route.status(request)));
    },
  );
  registerIpcHandler<[unknown], RepoRulesCheckResponse>(
    IPC_CHANNELS.repoRulesCheck,
    async (event, input) => {
      const request = repoRulesScanRequestSchema
        .pick({ workspaceId: true })
        .parse(input);
      await authorize(event, request.workspaceId);
      return preserveRuntimeCauseError(send((route) => route.check(request)));
    },
  );
  registerIpcHandler<[unknown], RepoRulesPreviewResponse>(
    IPC_CHANNELS.repoRulesPreview,
    async (event, input) => {
      const request = repoRulesPreviewRequestSchema.parse(input);
      const windowId = await authorize(event, request.workspaceId);
      return preserveRuntimeCauseError(
        send((route) => route.preview(request, windowId)),
      );
    },
  );
  registerIpcHandler<[unknown], EditorSetupPresence>(
    IPC_CHANNELS.editorSetupPresence,
    async (event, input) => {
      const request = repoRulesScanRequestSchema.parse(input);
      await authorize(event, request.workspaceId, request.worktreeId);
      return send((route) => route.presence(request)).catch(() => ({
        cursorRulesPresent: false,
      }));
    },
  );
}
