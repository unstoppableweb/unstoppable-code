import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { WorkerPipelineOwnerRequest } from '@canopy/protocol/canopy-core';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { agentPairingHolds } from '../voice/voice-bridge';

interface OutsideAgentChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

type OutsideAgentTurnRequest = Extract<
  WorkerPipelineOwnerRequest,
  { readonly action: 'owner.bots.outsideAgentTurn' }
>;

export interface OutsideAgentTurnAnswer {
  readonly access: 'allowed' | 'removed' | 'unknown';
  readonly deviceId?: string;
}

interface HeldSend {
  readonly deviceId: string;
  readonly mayStart: () => boolean;
}

const MAX_HELD_SENDS = 512;
const heldSends = new Map<
  string,
  HeldSend & {
    readonly message: string;
    limits: NonNullable<OutsideAgentTurnRequest['limits']>;
  }
>();

function messageKey(
  { projectId, worktreeId, chatId }: OutsideAgentChat,
  messageId: string,
): string {
  const scope = canonicalDaemonRoutedChatScope({
    workspaceId: projectId,
    worktreeId,
  });
  return JSON.stringify([
    scope.workspaceId,
    scope.worktreeId,
    chatId,
    messageId,
  ]);
}

const sendKey = (message: string, connectionId: string): string =>
  `${connectionId} ${message}`;

export function holdOutsideAgentSend(
  chat: OutsideAgentChat,
  messageId: string,
  agent: ExternalAgentSender,
  send: HeldSend,
): void {
  const message = messageKey(chat, messageId);
  const key = sendKey(message, agent.connectionId);
  heldSends.delete(key);
  heldSends.set(key, { ...send, message, limits: 'held' });
  const [oldest] = heldSends.keys();
  if (heldSends.size > MAX_HELD_SENDS && oldest !== undefined)
    heldSends.delete(oldest);
}

function accessOf(
  held: HeldSend | undefined,
  connectionId: string,
): OutsideAgentTurnAnswer['access'] {
  if (!held) return agentPairingHolds(connectionId) ? 'removed' : 'unknown';
  try {
    return held.mayStart() ? 'allowed' : 'removed';
  } catch {
    return 'unknown';
  }
}

export function answerOutsideAgentTurn({
  chat,
  messageId,
  connectionId,
  limits,
}: Omit<OutsideAgentTurnRequest, 'action'>): OutsideAgentTurnAnswer {
  const held = heldSends.get(
    sendKey(messageKey(chat, messageId), connectionId),
  );
  if (held && limits) {
    const paired = agentPairingHolds(connectionId);
    held.limits = paired ? limits : 'held';
    return { access: paired ? 'allowed' : 'removed', deviceId: held.deviceId };
  }
  return {
    access: accessOf(held, connectionId),
    ...(held && { deviceId: held.deviceId }),
  };
}

export function runsOutsideAgentAsTyped(
  chat: OutsideAgentChat,
  messageId: string,
): boolean {
  const sent = messageKey(chat, messageId);
  const limits = [...heldSends.values()].flatMap((held) =>
    held.message === sent ? [held.limits] : [],
  );
  return limits.length > 0 && limits.every((each) => each === 'none');
}

export function forgetOutsideAgentSendsForTests(): void {
  heldSends.clear();
}
