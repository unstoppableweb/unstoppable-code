import {
  isNativeSubagentKind,
  nativeSubagentInterruptSupported,
} from '@canopy/agent-transcript';
import type { ManagedDelegationWorktreeSummary } from '@canopy/desktop-shared/types';
import type { SubagentNode, SubagentWorktreeSummary } from '@canopy/ui-shared';
import type {
  SubagentCommandResult,
  SubagentMessageRequest,
  SubagentMessageResult,
  SubagentNativeInterruptResult,
} from '@canopy/ui-app/subagents';
import { stopCloudDelegation } from '@/cloud-chats/cloud-delegation-stop';
import { extractIpcErrorMessage } from '@/lib/errors';
import { holdMessagesForStop } from './hold-queued-messages';
import type { SubagentHostScope } from './subagent-scope';
import { isWebCoreScope } from '@/lib/chat-authority';

export const SUBAGENT_COMMAND_UNSUPPORTED_ERROR =
  "This subagent doesn't support that.";

function isCloudScope(scope: SubagentHostScope): boolean {
  return isWebCoreScope(scope.projectId) || isWebCoreScope(scope.worktreeId);
}

export async function stopWorkflowRun(
  scope: SubagentHostScope,
  rootChatId: string,
  run: { readonly taskId?: string },
): Promise<SubagentCommandResult> {
  if (
    !run.taskId ||
    isWebCoreScope(scope.projectId) ||
    isWebCoreScope(scope.worktreeId)
  ) {
    return { ok: false, error: 'This workflow run cannot be stopped.' };
  }
  try {
    const outcome = await window.api.activity.stopBgProcess({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: rootChatId,
      taskId: run.taskId,
    });
    return outcome === 'stopped'
      ? { ok: true }
      : { ok: false, error: 'This workflow run is no longer running.' };
  } catch (error: unknown) {
    return { ok: false, error: extractIpcErrorMessage(error) };
  }
}

export async function stopSubagent(
  scope: SubagentHostScope,
  rootChatId: string,
  node: Pick<SubagentNode, 'id' | 'kind'>,
): Promise<SubagentCommandResult> {
  if (node.kind !== 'managed') {
    return { ok: false, error: SUBAGENT_COMMAND_UNSUPPORTED_ERROR };
  }
  holdMessagesForStop(scope, rootChatId, node.id);
  if (isCloudScope(scope)) {
    const result = await stopCloudDelegation(
      { ...scope, chatId: rootChatId },
      node.id,
    );
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }
  try {
    const result = await window.api.managedDelegation.stop({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: rootChatId,
      delegationId: node.id,
    });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  } catch (error: unknown) {
    return { ok: false, error: extractIpcErrorMessage(error) };
  }
}

export async function messageManagedSubagent(
  scope: SubagentHostScope,
  rootChatId: string,
  delegationId: string,
  request: SubagentMessageRequest,
): Promise<SubagentMessageResult> {
  if (isCloudScope(scope))
    return {
      ok: false,
      code: 'failed',
      error: SUBAGENT_COMMAND_UNSUPPORTED_ERROR,
    };
  try {
    const result = await window.api.managedDelegation.message({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: rootChatId,
      delegationId,
      operation: request.operation,
      ...(request.message !== undefined ? { message: request.message } : {}),
      operationId: request.operationId,
    });
    return result.ok
      ? { ok: true }
      : { ok: false, code: result.code, error: result.error };
  } catch (error: unknown) {
    return { ok: false, code: 'failed', error: extractIpcErrorMessage(error) };
  }
}

export async function interruptNativeSubagent(
  scope: SubagentHostScope,
  rootChatId: string,
  node: Pick<SubagentNode, 'id' | 'kind'>,
): Promise<SubagentNativeInterruptResult> {
  if (
    isCloudScope(scope) ||
    !isNativeSubagentKind(node.kind) ||
    !nativeSubagentInterruptSupported(node.kind)
  ) {
    return {
      ok: false,
      code: 'unsupported',
      error: SUBAGENT_COMMAND_UNSUPPORTED_ERROR,
    };
  }
  try {
    const result = await window.api.nativeSubagents.interrupt({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: rootChatId,
      subagentKind: node.kind,
      subagentId: node.id,
    });
    return result.ok
      ? { ok: true }
      : { ok: false, code: result.code, error: result.error };
  } catch (error: unknown) {
    return { ok: false, code: 'failed', error: extractIpcErrorMessage(error) };
  }
}

export function mapSubagentWorktreeSummary(
  summary: ManagedDelegationWorktreeSummary,
): SubagentWorktreeSummary {
  return {
    checkout: summary.checkout,
    startingRevision: summary.startingRevision,
    ...(summary.startingSubject !== undefined
      ? { startingSubject: summary.startingSubject }
      : {}),
    ...(summary.startingBranch !== undefined
      ? { startingBranch: summary.startingBranch }
      : {}),
    filesChanged: summary.filesChanged,
    additions: summary.additions,
    deletions: summary.deletions,
    commitsAhead: summary.commitsAhead,
    untrackedFiles: summary.untrackedFiles,
    applyState: summary.applyState,
    topFiles: summary.topFiles.map((file) => ({
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
      status: file.status,
    })),
    truncated: summary.truncated,
  };
}

export type SubagentWorktreeSummaryReadResult =
  | { readonly ok: true; readonly summary: SubagentWorktreeSummary }
  | { readonly ok: false; readonly error: string };

export async function readSubagentWorktreeSummary(
  scope: SubagentHostScope,
  delegationId: string,
  revision: string,
): Promise<SubagentWorktreeSummaryReadResult> {
  if (isCloudScope(scope))
    return { ok: false, error: SUBAGENT_COMMAND_UNSUPPORTED_ERROR };
  try {
    const result = await window.api.managedDelegation.worktreeSummary({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      delegationId,
      revision,
    });
    return result.ok
      ? { ok: true, summary: mapSubagentWorktreeSummary(result.summary) }
      : { ok: false, error: result.error };
  } catch (error: unknown) {
    return { ok: false, error: extractIpcErrorMessage(error) };
  }
}
