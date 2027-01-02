import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { sendDenyRulesBeyond } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import {
  isTerminalBackedInterfaceMode,
  type ChatSendMessageRequest,
  type ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  sameChatTurnBillingChoice,
  type CoreChatTurnComposerBilling,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import {
  assertChatPairingAuthorized,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';
import { takeStatedBilling } from '../services/main-hosted-billing';
import type {
  DaemonRoutedPlan,
  PairedStart,
} from '../services/plan-daemon-send';
import type {
  HostedTurnField,
  HostedTurnSettings,
} from './daemon-chat-hosted-turn-settings';
import { isKeyHeld } from './held-send-key';
import {
  PAIRED_SEND_UNCONFIRMED_REASON,
  pairedSendError,
} from './paired-send-answer';
import { isServiceBusy } from './service-overload-repeat';

export interface PairedWindowSendSteps {
  readonly assertFiles: (send: ChatSendMessageRequest) => Promise<void>;
  readonly alreadyLaunched: (send: ChatSendMessageRequest) => Promise<boolean>;
  readonly memoryHeld: () => Promise<boolean>;
  readonly readSettings: (
    send: ChatSendMessageRequest,
  ) => Promise<HostedTurnSettings>;
  readonly assertFree: (send: ChatSendMessageRequest) => Promise<void>;
  readonly route: (
    send: ChatSendMessageRequest,
  ) => Promise<DaemonRoutedPlan | undefined>;
  readonly prepare: (send: DaemonRoutedPlan) => Promise<DaemonRoutedPlan>;
  readonly assertMayStart: (send: ChatSendMessageRequest) => Promise<void>;
  readonly start: (
    send: DaemonRoutedPlan,
    device: PairedStart,
  ) => Promise<ChatSendMessageResult>;
  readonly definiteReason: (error: unknown) => Promise<string | null>;
}

const STEPS: PairedWindowSendSteps = {
  assertFiles: async (send) =>
    (await import('../services/main-hosted-send-checks')).assertOpeningFiles(
      send,
    ),
  alreadyLaunched: async (send) =>
    (await import('./daemon-chat-send-launch')).holdsDaemonLaunch(
      {
        projectId: send.projectId,
        worktreeId: send.worktreeId,
        chatId: send.chatId,
      },
      send.userMessageId,
    ),
  memoryHeld: async () =>
    (await import('../lib/memory-hold')).isMemoryHoldActive(),
  readSettings: async (send) =>
    (await import('./daemon-chat-hosted-turn-settings')).readHostedTurnSettings(
      send,
    ),
  assertFree: async (send) =>
    (await import('../services/plan-daemon-send')).assertChatFreeOnDaemon(send),
  route: async (send) =>
    (await import('../services/plan-daemon-send')).pairedMessageRoutedToDaemon(
      send,
    ),
  prepare: async (send) =>
    (await import('../services/plan-daemon-send')).daemonPairedMessage(send),
  assertMayStart: async (send) => {
    const [
      { assertOpeningFiles },
      { assertNotSplitLocked },
      { waitForWorktreeGitSetup },
      { assertLegacyEffortSendOnDaemon },
    ] = await Promise.all([
      import('../services/main-hosted-send-checks'),
      import('../services/split-lock-service'),
      import('../lib/worktree-git-setup'),
      import('./remote-chat-command-send'),
    ]);
    const { projectId, worktreeId } = send;
    const setup = await waitForWorktreeGitSetup(projectId, worktreeId);
    if (setup !== undefined && setup !== 'ready')
      throw new Error(`Git setup ended as ${setup}.`);
    if (send.legacyCodexEffort) await assertLegacyEffortSendOnDaemon(send);
    assertOpeningFiles(send);
    assertNotSplitLocked(projectId, worktreeId, 'sending a chat message');
  },
  start: async (send, device) =>
    (await import('../services/plan-daemon-send')).startPairedMessageOnDaemon(
      send,
      device,
    ),
  definiteReason: async (error) =>
    (await import('./remote-chat-command-send')).definiteRefusalOf(error),
};

const NAMED_CHOICES = [
  'pluginSelections',
  'sessionApprovalRules',
  'pendingSystemInstructions',
] as const satisfies readonly HostedTurnField[];

export function namesOnlySavedChoices(
  send: Pick<ChatSendMessageRequest, (typeof NAMED_CHOICES)[number]>,
  read: HostedTurnSettings,
): boolean {
  if (read.status !== 'read') return false;
  const { stored, answered, unreadable } = read;
  if (
    NAMED_CHOICES.some(
      (field) =>
        send[field] !== undefined &&
        (!answered.includes(field) || unreadable.includes(field)),
    )
  )
    return false;
  const { pluginSelections, sessionApprovalRules, pendingSystemInstructions } =
    send;
  return (
    (pluginSelections === undefined ||
      pluginSelectionsEqual(
        normalizePluginSelections(pluginSelections),
        normalizePluginSelections(stored.pluginSelections),
      )) &&
    sendDenyRulesBeyond(stored.sessionApprovalRules ?? [], sessionApprovalRules)
      .length === 0 &&
    (pendingSystemInstructions ?? []).every(({ id, text }) =>
      stored.pendingSystemInstructions?.some(
        (held) => held.id === id && held.text === text,
      ),
    )
  );
}

function paysAsShown(
  shown: CoreChatTurnComposerBilling | undefined,
  billing: CoreChatTurnComposerBilling | undefined,
): boolean {
  if (shown === undefined) return true;
  return (
    billing !== undefined &&
    sameChatTurnBillingChoice(shown.choice, billing.choice) &&
    (shown.displayed === 'pending' || shown.displayed === billing.displayed)
  );
}

function openingOf(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest | undefined {
  if (request.sendWhileRunning === 'steer' || request.steerTurnId !== undefined)
    return undefined;
  const { sendWhileRunning: _idle, ...opening } = request;
  void _idle;
  if (opening.clientUserMessageId === opening.userMessageId)
    delete opening.clientUserMessageId;
  if (isTerminalBackedInterfaceMode(opening.interfaceMode))
    opening.interfaceMode = 'canopy';
  return opening;
}

export async function startPairedWindowSend(
  request: ChatSendMessageRequest,
  {
    bridge,
    canCommit,
  }: {
    readonly bridge: VoiceBridgeIdentity;
    readonly canCommit: ChatPairingCheck;
  },
  steps: PairedWindowSendSteps = STEPS,
): Promise<ChatSendMessageResult | undefined> {
  const { request: named, billing } = takeStatedBilling(request);
  const opening = openingOf(named);
  if (!opening) return undefined;
  assertChatPairingAuthorized(canCommit);
  await steps.assertFiles(opening);
  const launched = await steps.alreadyLaunched(opening);
  assertChatPairingAuthorized(canCommit);
  if (launched) return { disposition: 'already_accepted' };
  let asked = false;
  try {
    if (await steps.memoryHeld()) return undefined;
    if (!namesOnlySavedChoices(opening, await steps.readSettings(opening)))
      return undefined;
    await steps.assertFree(opening);
    const routed = await steps.route(opening);
    if (!routed) return undefined;
    assertChatPairingAuthorized(canCommit);
    const prepared = await steps.prepare(routed);
    if (!paysAsShown(billing, prepared.billing)) return undefined;
    assertChatPairingAuthorized(canCommit);
    return await steps.start(prepared, {
      bridge,
      canCommit: () => canCommit() === true,
      beforeSave: async () => {
        const saidBefore = asked;
        await steps.assertMayStart(opening).catch((error: unknown) => {
          throw saidBefore && error instanceof Error && !isServiceBusy(error)
            ? new MessageRefusedBeforeSaveError(error.message)
            : error;
        });
        assertChatPairingAuthorized(canCommit);
        asked = true;
      },
    });
  } catch (error) {
    assertChatPairingAuthorized(canCommit);
    logMainProcessWarn(
      asked
        ? "[paired-send] A paired device's message was not started on the background service"
        : "[paired-send] The app takes a paired device's message, because it could not be prepared for the background service",
      error instanceof Error ? error.name : 'unknown error',
    );
    if (!asked) return undefined;
    const reason = isKeyHeld(error) ? null : await steps.definiteReason(error);
    throw reason === null
      ? pairedSendError(PAIRED_SEND_UNCONFIRMED_REASON)
      : new MessageRefusedBeforeSaveError(reason);
  }
}
