import {
  ANNOTATION_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerAgentFileCommentsChangedRequest,
  type WorkerAgentPlanCommentsChangedRequest,
  type WorkerAgentShowFilesRequest,
  type WorkerAgentShowFilesResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { requestShowFilesThroughInterfaceTool } from '../canopy-tools/show-files-runtime';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { publishFileAnnotationsUpdated } from './annotation-update-publisher';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { publishDispatchedPlanChange } from './plan-update-publisher';

const COMMENT_UPDATE_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-daemon-comment-updates',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [ANNOTATION_GRANTS.read],
};

export function showFilesForDaemonTurn(
  {
    projectId,
    worktreeId,
    chatId,
    cwd,
    target,
    startedBy,
    files,
  }: WorkerAgentShowFilesRequest,
  signal: AbortSignal,
): Promise<WorkerAgentShowFilesResult> {
  return requestShowFilesThroughInterfaceTool(
    isBotProjectId(target?.projectId ?? projectId)
      ? 'ui.app_advisor.show_files'
      : 'ui.show_files',
    {
      files,
      target: target ?? { projectId, worktreeId },
      origin: { projectId, worktreeId, chatTabId: chatId },
      ...(!target && { cwd }),
      turnSource: startedBy === 'person' ? 'user' : 'automation',
    },
    { signal },
  );
}

export interface FileCommentUpdateDeps {
  readonly runtime: () => Promise<Pick<
    DesktopCanopyDispatcher,
    'query'
  > | null>;
  readonly publish: typeof publishFileAnnotationsUpdated;
}

const electronDeps: FileCommentUpdateDeps = {
  runtime: async () =>
    (await import('./desktop-runtime')).getActiveDesktopRuntimeIfAccepting(),
  publish: publishFileAnnotationsUpdated,
};

export async function announceFileCommentsForDaemonTurn(
  { projectId, worktreeId, file }: WorkerAgentFileCommentsChangedRequest,
  { runtime, publish }: FileCommentUpdateDeps = electronDeps,
): Promise<void> {
  const scope = { projectId, worktreeId };
  try {
    const dispatcher = await runtime();
    if (!dispatcher) return;
    const { document } = await dispatcher.query(
      'core.annotation.document.get',
      { scope, file },
      { caller: COMMENT_UPDATE_CALLER },
    );
    await publish(scope, document);
  } catch (error) {
    logMainProcessWarn('[file-annotations] update was not announced', error);
  }
}

export async function announcePlanCommentsForDaemonTurn({
  projectId,
  worktreeId,
  planId,
}: WorkerAgentPlanCommentsChangedRequest): Promise<void> {
  try {
    const { getTrackedPlan } = await import('../lib/plan-persistence');
    const plan = await getTrackedPlan(projectId, worktreeId, planId);
    if (!plan) return;
    publishDispatchedPlanChange({
      kind: 'upserted',
      scope: { projectId, worktreeId },
      plan,
    });
  } catch (error) {
    logMainProcessWarn('[tracked-plans] update was not announced', error);
  }
}
