import type { BrowserWindow } from 'electron';
import { CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE } from '@canopy/protocol/canopy-core';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import {
  buildTrustedAutoResume,
  claimTrustedChatResume,
} from './trusted-auto-resume';
import {
  deterministicResumeMessageId,
  resumeSendIds,
} from './resume-message-ids';
import { daemonResumeChatBusy, ResumeChatBusyError } from './resume-chat-reads';
import { getObservabilityService } from '../observability';
import { asOwnUsageResume } from '../canopy-runtime/own-usage-resume';
import { signedInModelAccount } from './signed-in-model-account';
import {
  logMainProcessError,
  logMainProcessWarn,
} from './main-process-logging';
import {
  dispatchLocalWorktreeChatMessage,
  readExistingTabDispatch,
} from '../services/chat-service';
import { ChatTurnBusyError } from '../services/chat-queue-service';
import {
  replayNotSentKind,
  resumeToolsRefused,
} from '../canopy-runtime/daemon-chat-send-launch';
import {
  isMainHostedPromptQueued,
  isMainHostedPromptWithdrawn,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  assertPageHoldsWholeMessage,
  readMainHostedChatTail,
} from '../services/main-hosted-host-chat';
import { clampToLiveApprovalMode } from '../approvals/live-approval-modes';
import { resolvePersistedApprovalMode } from './approval-mode-resolution';
import { getAllActiveSessionInfos } from '@canopy/core-runtime/node/agent/session';
import {
  takePendingAuthResumesForMcpServer,
  takePendingAuthResumesForGitHub,
  isAuthResumeClaimCurrent,
  finishAuthResumeClaim,
  returnAuthResumeClaim,
  type PendingAuthResume,
} from './auth-failure-turn-stop';

export type AuthResumeStatus =
  | 'resumed'
  | 'requires-explicit-retry'
  | 'chat-busy'
  | 'dispatch-failed';

export interface ResumeChatAfterAuthRecoveryInput {
  pending: PendingAuthResume;
  trigger: 'auto' | 'user';
  getWindow: () => BrowserWindow | null;
}

function isChatBusy(pending: PendingAuthResume): boolean {
  return getAllActiveSessionInfos().some(
    (session) =>
      session.projectId === pending.target.projectId &&
      session.worktreeId === pending.target.worktreeId &&
      session.chatId === pending.target.chatId &&
      (session.turnActive || session.pendingMessageCount > 0),
  );
}

function recordResumeOutcome(
  pending: PendingAuthResume,
  trigger: 'auto' | 'user',
  status: AuthResumeStatus,
  error?: unknown,
): void {
  const { projectId, worktreeId, chatId } = pending.target;
  try {
    getObservabilityService().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'auth_resume_outcome',
      sessionKey: `${projectId}:${worktreeId}:${chatId}`,
      projectId,
      worktreeId,
      chatId,
      providerType: 'unknown',
      authResumeStatus: status,
      authResumeTrigger: trigger,
      authResumeDependencyIds: [...pending.dependencyIds],
      ...(error !== undefined
        ? { error: error instanceof Error ? error.message : 'Unknown error' }
        : {}),
    });
  } catch (diagnosticError: unknown) {
    logMainProcessWarn(
      'Recording an auth-resume diagnostic failed',
      diagnosticError,
    );
  }
}

const resumeIdsOf = ({
  target: { projectId, worktreeId, chatId },
  recordedAt,
}: PendingAuthResume): string[] =>
  resumeSendIds(
    deterministicResumeMessageId(
      JSON.stringify([
        'auth-recovery',
        projectId,
        worktreeId,
        chatId,
        recordedAt,
      ]),
    ),
  );

async function resumeMainHostedChat(
  pending: PendingAuthResume,
  stillWanted: () => AuthResumeStatus | undefined,
): Promise<AuthResumeStatus> {
  const { projectId, worktreeId, chatId } = pending.target;
  const { tab, options } = await readExistingTabDispatch(
    projectId,
    worktreeId,
    chatId,
  );
  const ids = resumeIdsOf(pending);
  const tail = await readMainHostedChatTail(pending.target);
  const own = tail.findIndex(({ id }) => ids.includes(id));
  if (
    own >= 0 &&
    tail
      .slice(own + 1)
      .some(
        (message) =>
          !ids.includes(message.id) && isRootUserTurnBoundary(message),
      )
  )
    throw new Error('A newer user turn superseded this interruption.');
  const messages = own < 0 ? tail : tail.slice(0, own);
  const prompt = buildTrustedAutoResume(
    { messages: [...messages], providerType: tab.providerType },
    'auth_recovery',
    pending.recordedAt,
  );
  assertPageHoldsWholeMessage(messages, prompt);
  const approvalMode = await resolvePersistedApprovalMode(
    projectId,
    worktreeId,
    clampToLiveApprovalMode(projectId, worktreeId, chatId, tab.approvalMode),
  );
  let withoutTools = false;
  for (const userMessageId of ids) {
    if (isMainHostedPromptWithdrawn({ ...pending.target, userMessageId }))
      continue;
    try {
      if (await daemonResumeChatBusy(pending.target, false)) return 'chat-busy';
    } catch (error) {
      if (error instanceof ResumeChatBusyError) return 'chat-busy';
      throw error;
    }
    const changed = stillWanted();
    if (changed) return changed;
    const account = signedInModelAccount(tab.providerType);
    if (
      pending.modelAccount !== undefined &&
      account !== undefined &&
      account !== pending.modelAccount
    )
      throw new Error(CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE);
    try {
      await dispatchLocalWorktreeChatMessage(
        asOwnUsageResume(
          {
            ...options,
            ...(withoutTools && { deferredToolsAllowed: false }),
            approvalMode,
            projectId,
            worktreeId,
            chatId,
            userMessageId,
            text: prompt.text,
            fileReferences: prompt.fileReferences,
            attachmentPaths: prompt.attachmentPaths,
            attachmentPromptContexts: prompt.attachmentPromptContexts,
            inputMode: prompt.resendsUserMessage ? prompt.inputMode : undefined,
            initiationSource: 'automation',
            autoResume: prompt.autoResume,
            resumesInterruptedTurn: true,
          },
          pending.modelAccount,
        ),
        undefined,
        false,
        undefined,
        'usage-resume',
      );
      return 'resumed';
    } catch (error) {
      if (error instanceof ChatTurnBusyError) return 'chat-busy';
      if (await isMainHostedPromptQueued({ ...pending.target, userMessageId }))
        return 'resumed';
      if (!withoutTools && resumeToolsRefused(error)) withoutTools = true;
      else if (replayNotSentKind(error) !== 'never_ran') throw error;
    }
  }
  throw new Error('This chat could not be resumed. Send a message in it.');
}

export async function resumeChatAfterAuthRecovery(
  input: ResumeChatAfterAuthRecoveryInput,
): Promise<AuthResumeStatus> {
  const { pending } = input;
  if (
    input.trigger === 'auto' &&
    (!pending.autoResumeSafe || !isAuthResumeClaimCurrent(pending))
  ) {
    recordResumeOutcome(pending, input.trigger, 'requires-explicit-retry');
    return 'requires-explicit-retry';
  }
  if (isChatBusy(pending)) {
    recordResumeOutcome(pending, input.trigger, 'chat-busy');
    return 'chat-busy';
  }

  const release = claimTrustedChatResume(pending.target);
  if (!release) {
    recordResumeOutcome(pending, input.trigger, 'chat-busy');
    return 'chat-busy';
  }
  const { projectId, worktreeId, chatId } = pending.target;
  let resumed = false;
  try {
    const status = await resumeMainHostedChat(pending, () => {
      if (input.trigger === 'auto' && !isAuthResumeClaimCurrent(pending))
        return 'requires-explicit-retry';
      return isChatBusy(pending) ? 'chat-busy' : undefined;
    });
    resumed = status === 'resumed';
    recordResumeOutcome(pending, input.trigger, status);
    return status;
  } catch (error: unknown) {
    logMainProcessError(
      `Resuming chat ${projectId}/${worktreeId}/${chatId} after authentication recovery failed`,
      error,
    );
    recordResumeOutcome(pending, input.trigger, 'dispatch-failed', error);
    return 'dispatch-failed';
  } finally {
    release(resumed);
  }
}

export interface ResumeAfterMcpOAuthInput {
  serverId: string;
  configId: string;
  getWindow: () => BrowserWindow | null;
}

export async function resumeChatsAfterMcpOAuthSuccess(
  input: ResumeAfterMcpOAuthInput,
): Promise<AuthResumeStatus[]> {
  const claimed = takePendingAuthResumesForMcpServer(
    input.serverId,
    input.configId,
  );
  return resumeClaimedAuthResumes(claimed, input.getWindow);
}

export async function resumeChatsAfterGitHubLogin(input: {
  getWindow: () => BrowserWindow | null;
}): Promise<AuthResumeStatus[]> {
  const claimed = takePendingAuthResumesForGitHub();
  return resumeClaimedAuthResumes(claimed, input.getWindow);
}

async function resumeClaimedAuthResumes(
  claimed: PendingAuthResume[],
  getWindow: () => BrowserWindow | null,
): Promise<AuthResumeStatus[]> {
  const statuses: AuthResumeStatus[] = [];
  for (const pending of claimed) {
    let status: AuthResumeStatus | undefined;
    try {
      status = await resumeChatAfterAuthRecovery({
        pending,
        trigger: 'auto',
        getWindow,
      });
      statuses.push(status);
    } finally {
      if (status === 'dispatch-failed') returnAuthResumeClaim(pending);
      else finishAuthResumeClaim(pending);
    }
  }
  return statuses;
}
