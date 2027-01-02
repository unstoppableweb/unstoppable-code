import { randomUUID } from 'node:crypto';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { canopyInvalidArgumentError } from '@canopy/core-runtime';
import {
  isHarnessSwitchFork,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type { ChatStateCommandPort } from '@canopy/desktop-shared/types';
import { CoreChatUpdateParamsSchema } from '@canopy/protocol/canopy-core';
import { isCustomBotProject } from '@canopy/protocol/chat-targets';
import { setLiveApprovalMode } from '../approvals/live-approval-modes';
import { validateChatCommandRequest } from '../ipc/chat-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { LifecycleResult } from './daemon-chat-lifecycle-route';
import {
  sourceApprovalReader,
  withSourceApprovalHeld,
} from './harness-switch-approval';
import type { HarnessPluginSupport } from './harness-switch-plugins';
import { harnessSwitchSeed } from './harness-switch-seed';
import {
  type ForkParams,
  type Fork,
  type Send,
  type ReadLowered,
  type SentHarnessSwitches,
  isRecord,
  withSeed,
  rejected,
  sendThroughLostAnswer,
  commitHarnessSwitch,
} from './harness-switch-commit';

export type { SentHarnessSwitches } from './harness-switch-commit';

export interface HarnessSwitchPorts {
  readonly sentSwitches: SentHarnessSwitches;
  readonly chatState: () =>
    | Pick<ChatStateCommandPort, 'getState'>
    | null
    | undefined;
  readonly pluginSupport?: () => Promise<HarnessPluginSupport | null>;
  readonly onKept?: () => void;
}

export function prepareHarnessSwitch(
  target: DaemonRoutedLifecycle,
): DaemonRoutedLifecycle {
  if (
    target.operation !== 'core.chat.fork' ||
    !isHarnessSwitchFork(target.params.action)
  )
    return target;
  const { params } = target;
  const { destinationCreate, ...action } = params.action;
  const seedTab: unknown = destinationCreate?.seedTab;
  if (
    destinationCreate === undefined ||
    !isRecord(seedTab) ||
    destinationCreate.tabId !== action.targetTabId
  )
    throw canopyInvalidArgumentError(
      'Fork destination must create the target tab.',
    );
  try {
    validateChatCommandRequest({
      schemaVersion: 1,
      commandId: params.commandId,
      projectId: params.projectId,
      worktreeId: params.worktreeId,
      command: { ...action, destinationTab: seedTab },
    });
  } catch (error) {
    throw canopyInvalidArgumentError(
      error instanceof Error ? error.message : 'Invalid chat command.',
    );
  }
  return withSeed(target, harnessSwitchSeed(seedTab));
}

async function runsTurnInMain(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<boolean> {
  const [{ getActiveChatIds }, { getClaudeTerminalSessionService }] =
    await Promise.all([
      import('@canopy/core-runtime/node/agent/session'),
      import('../integration/claude-terminal-session-service'),
    ]);
  const terminal = getClaudeTerminalSessionService().getState(
    projectId,
    worktreeId,
    chatId,
  );
  return (
    getActiveChatIds(projectId, worktreeId).includes(chatId) ||
    (terminal !== undefined &&
      !['exited', 'error'].includes(terminal.turnState))
  );
}

async function chatIsOpen(
  chatState: Pick<ChatStateCommandPort, 'getState'> | null | undefined,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
): Promise<boolean | undefined> {
  try {
    const state = await chatState?.getState(scope);
    return state?.tabsFile.tabs.some(({ id }) => id === chatId);
  } catch (error) {
    logMainProcessWarn(
      '[bots] Primary handoff could not read the continued chat:',
      error,
    );
    return undefined;
  }
}

export const APPROVAL_NOT_LOWERED_MESSAGE =
  'The chat was continued, but the lower approval mode you chose meanwhile could not be saved for the new chat. Set it there before you send a message.';

async function carryLoweredApproval(
  { params }: Fork,
  send: Send,
  lowered: ReadLowered,
): Promise<boolean> {
  const held = await lowered();
  if (!held) return true;
  const { projectId, worktreeId } = params;
  const { targetTabId } = params.action;
  setLiveApprovalMode(projectId, worktreeId, targetTabId, held.mode);
  const commandId = `approval-mode-${randomUUID()}`;
  try {
    if (held.savedUnknown)
      throw new Error("The source chat's saved approval mode is unknown.");
    const saved = await sendThroughLostAnswer(
      {
        operation: 'core.chat.update',
        params: CoreChatUpdateParamsSchema.parse({
          projectId,
          worktreeId,
          commandId,
          action: {
            type: 'chat.set_approval_mode',
            tabId: targetTabId,
            approvalMode: held.mode,
          },
          _meta: { idempotencyKey: commandId },
        }),
      },
      send,
    );
    if (['applied', 'already_applied', 'not_found'].includes(saved.outcome))
      return true;
    throw new Error(saved.reason ?? saved.outcome);
  } catch (error) {
    logMainProcessWarn(
      "[chat-continue] Could not save the continued chat's lower approval mode:",
      error,
    );
    return false;
  }
}

export async function sendHarnessSwitch(
  target: DaemonRoutedLifecycle,
  send: Send,
  ports: HarnessSwitchPorts,
): Promise<LifecycleResult> {
  if (
    target.operation !== 'core.chat.fork' ||
    !isHarnessSwitchFork(target.params.action)
  )
    return send(target);
  const { params } = target;
  const { projectId, worktreeId } = params;
  const { sourceTabId } = params.action;
  const commit = async (): Promise<LifecycleResult> => {
    const lowered = sourceApprovalReader(
      ports.chatState(),
      projectId,
      worktreeId,
      sourceTabId,
    );
    let result: LifecycleResult;
    try {
      result = await commitHarnessSwitch(target, send, ports, lowered);
    } catch (error) {
      if (error instanceof CanopyOutcomeUnknownError)
        await carryLoweredApproval(target, send, lowered);
      throw error;
    }
    return result.outcome !== 'applied' ||
      (await carryLoweredApproval(target, send, lowered))
      ? result
      : {
          ...result,
          outcome: 'rejected',
          reason: APPROVAL_NOT_LOWERED_MESSAGE,
        };
  };
  const result = await withSourceApprovalHeld(
    projectId,
    worktreeId,
    sourceTabId,
    () =>
      isCustomBotProject(projectId)
        ? handOffPrimary(params, commit, ports.chatState)
        : commit(),
  );
  if (
    result.reason === APPROVAL_NOT_LOWERED_MESSAGE ||
    result.reason === PRIMARY_NOT_MOVED_MESSAGE
  )
    ports.onKept?.();
  return result;
}

export const PRIMARY_NOT_MOVED_MESSAGE =
  "The chat was continued, but it could not become the Bot's Primary chat. The Bot still uses the earlier one; the new chat is listed beside it.";

async function handOffPrimary(
  params: ForkParams,
  commit: () => Promise<LifecycleResult>,
  chatState: HarnessSwitchPorts['chatState'],
): Promise<LifecycleResult> {
  const { projectId, worktreeId } = params;
  const { sourceTabId, targetTabId } = params.action;
  const [handoff, primary, { ensureBotRegistryLoaded }] = await Promise.all([
    import('../bots/primary-handoff'),
    import('../bots/primary-chat'),
    import('../project-discovery/bots/registry'),
  ]);
  await ensureBotRegistryLoaded();
  const claim = handoff.readPrimaryHandoffClaim(
    { projectId, worktreeId },
    sourceTabId,
  );
  if (claim === null)
    return primary.isRegistryPrimaryChat(projectId, worktreeId, sourceTabId)
      ? rejected(params, {
          reason: primary.primaryChatProtectedMessage('fork'),
          refusal: primary.primaryChatRefusal('fork'),
        })
      : commit();
  return handoff.runPrimaryHandoffExclusive(claim.botId, async () => {
    const turnRuns = await runsTurnInMain(projectId, worktreeId, sourceTabId);
    if (turnRuns && handoff.isPrimaryHandoffClaimCurrent(claim))
      return rejected(params, {
        reason:
          'Wait for the Primary chat to finish its turn, then hand it off.',
      });
    const result = await commit();
    const applied = result.outcome === 'applied';
    if (!applied && result.outcome !== 'already_applied') return result;
    const holds = handoff.isPrimaryHandoffClaimCurrent(claim);
    const open =
      applied ||
      (holds &&
        (await chatIsOpen(
          chatState(),
          { projectId, worktreeId },
          targetTabId,
        )));
    if (open === false) return result;
    if (
      !open ||
      !holds ||
      !(await handoff.promotePrimaryHandoff(claim, targetTabId))
    )
      return {
        ...result,
        outcome: 'rejected',
        reason: PRIMARY_NOT_MOVED_MESSAGE,
      };
    return result;
  });
}
