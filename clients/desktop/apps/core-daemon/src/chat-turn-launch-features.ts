import { CanopyOperationError } from '@canopy/core-runtime';
import type { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import {
  CORE_CHAT_TURN_LAUNCH_WORKTREE_SETUP_REVISION,
  CORE_CHAT_TURN_LAUNCH_PERSISTENT_MESSAGES,
  type CanopyInstructionParams,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchPersistentRefusal,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  isExternalAgentSent,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { daemonRunsBotMessage } from './bot-turn-place';
import type {
  ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import { daemonModelPin } from './preference-model-facts';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type LaunchParams = CanopyInstructionParams<'core.chat.turn.launch'>;

export type ProvenAgentSend = Extract<
  NonNullable<SendParams['agentSend']>,
  { readonly provenance: unknown }
>;

export const DAEMON_CHAT_TURN_LAUNCH_SCHEMA_REVISION =
  CORE_CHAT_TURN_LAUNCH_WORKTREE_SETUP_REVISION;

export function provenAgentSendOf(
  params: Pick<SendParams, 'agentSend'>,
): ProvenAgentSend | undefined {
  const agentSend = params.agentSend;
  return agentSend && 'provenance' in agentSend ? agentSend : undefined;
}

export function withoutAgentSendSetup(
  request: Record<string, unknown>,
): Record<string, unknown> {
  const { agentSend } = request;
  if (
    typeof agentSend !== 'object' ||
    agentSend === null ||
    !('provenance' in agentSend) ||
    !('setup' in agentSend)
  )
    return request;
  const { setup: _setup, ...identity } = agentSend;
  void _setup;
  return { ...request, agentSend: identity };
}

export function senderOnlyOf(
  params: Pick<SendParams, 'agentSend'>,
): ExternalAgentSender | undefined {
  const agentSend = params.agentSend;
  return agentSend && !('provenance' in agentSend)
    ? agentSend.agentSent
    : undefined;
}

export const REMOTE_PROMPT_NOT_STARTED =
  "This message couldn't be started on this computer. Send it again.";
export const DEVICE_SECRETS_REFUSED =
  "This message wasn't sent. This chat holds a saved secret, and Codex can't use it for a message from another device. Send it on the computer that runs this chat, or choose a Claude model.";

export function projectAgentOf(
  projectId: string,
  record: Pick<
    ChatTurnLaunchAttemptRecord,
    | 'agentSend'
    | 'agentSent'
    | 'queueEntryId'
    | 'remoteBridge'
    | 'stagedTextDigest'
  >,
): ExternalAgentSender | undefined {
  const { agentSent } = record;
  return agentSent &&
    isExternalAgentSent(agentSent) &&
    !isBotProjectId(projectId) &&
    record.agentSend === undefined &&
    record.remoteBridge === undefined &&
    record.stagedTextDigest === undefined &&
    record.queueEntryId === undefined
    ? agentSent
    : undefined;
}

type PromptSource = Parameters<typeof buildUserMessage>[0];
type StagedSender = Required<Pick<ChatTurnLaunchAttemptRecord, 'agentSent'>> &
  Pick<PromptSource, 'agentSenderProvenance'>;

export const isAgentsAnswer = (
  record: Pick<
    ChatTurnLaunchAttemptRecord,
    'agentSend' | 'agentSent' | 'asyncQuestionId' | 'stagedTextDigest'
  >,
): boolean =>
  record.asyncQuestionId !== undefined &&
  record.agentSent !== undefined &&
  record.agentSend === undefined &&
  record.stagedTextDigest === undefined;

export function isAgentTurnSend(
  record: Pick<
    ChatTurnLaunchAttemptRecord,
    'agentSend' | 'stagedTextDigest' | 'intent'
  >,
): boolean {
  const billing: unknown = record.intent?.billing;
  return (
    record.agentSend !== undefined &&
    record.stagedTextDigest === undefined &&
    Reflect.get(Object(billing), 'sender') === 'agent-message'
  );
}

type ScopeProject = { readonly projectId: string };

export const holdsAgentRows = ({ projectId }: ScopeProject): boolean =>
  !isBotProjectId(projectId) && !isWorkflowAssistantProject(projectId);

export const isDaemonQueuedAgentRow = (
  record: Pick<
    ChatTurnLaunchAttemptRecord,
    | 'agentSend'
    | 'queueEntryId'
    | 'queuedBehindHost'
    | 'stagedTextDigest'
    | 'scoped'
    | 'remoteBridge'
  >,
  scope: ScopeProject,
): boolean =>
  record.agentSend !== undefined &&
  record.queueEntryId !== undefined &&
  record.queuedBehindHost === undefined &&
  record.stagedTextDigest === undefined &&
  record.scoped === undefined &&
  record.remoteBridge === undefined &&
  holdsAgentRows(scope);

export const isWaitingAgentRow = (
  record: ChatTurnLaunchAttemptRecord | undefined,
  scope: ScopeProject,
): record is ChatTurnLaunchAttemptRecord =>
  record !== undefined &&
  isDaemonQueuedAgentRow(record, scope) &&
  (record.state === 'parked' ||
    (record.state === 'admitted' && record.claim === undefined));

export const WAITING_AGENT_ROWS_PER_TASK = 16;

export function waitingAgentRows(
  view: ChatTurnLaunchAttemptsView,
  runtimeByChatId: Readonly<
    Record<
      string,
      | {
          readonly queuedMessages?: readonly {
            readonly id: string;
            readonly request: { readonly userMessageId: string };
          }[];
        }
      | undefined
    >
  >,
  scope: ScopeProject,
): number {
  let waiting = 0;
  for (const [chatId, runtime] of Object.entries(runtimeByChatId))
    for (const { id, request } of runtime?.queuedMessages ?? []) {
      const newest = view.forMessage(chatId, request.userMessageId);
      if (isWaitingAgentRow(newest, scope) && newest.queueEntryId === id)
        waiting += 1;
    }
  return waiting;
}

export function mustNotPark(
  record: Pick<
    ChatTurnLaunchAttemptRecord,
    | 'stagedTextDigest'
    | 'agentSend'
    | 'agentSent'
    | 'scoped'
    | 'remoteBridge'
    | 'queueEntryId'
    | 'queuedBehindHost'
  >,
  scope: ScopeProject,
): boolean {
  if (isDaemonQueuedAgentRow(record, scope)) return false;
  return Boolean(
    record.stagedTextDigest ||
    (record.remoteBridge && record.queueEntryId === undefined) ||
    record.agentSend ||
    record.agentSent ||
    record.scoped,
  );
}

export function isBotAnswerLaunch(
  {
    scope,
    messageId,
    intent,
    host,
  }: {
    readonly scope: { readonly projectId: string };
    readonly messageId: string;
    readonly intent?: unknown;
    readonly host?: 'electron_main';
  },
  runsBotTurns: boolean | undefined,
): boolean {
  return (
    isBotProjectId(scope.projectId) &&
    messageId.startsWith('answer-') &&
    (host === 'electron_main' ||
      !daemonRunsBotMessage(scope.projectId, intent, undefined, runsBotTurns))
  );
}

export function stagedSenderOf(
  record: Pick<ChatTurnLaunchAttemptRecord, 'agentSent' | 'agentSend'>,
): { readonly sender?: StagedSender } {
  if (!record.agentSent) return {};
  return {
    sender: {
      agentSent: record.agentSent,
      ...(record.agentSend && {
        agentSenderProvenance: record.agentSend
          .provenance as PromptSource['agentSenderProvenance'],
      }),
    },
  };
}

export function stagedOriginsOf(record: {
  readonly botModeOrigins?: unknown;
  readonly writtenByPerson?: true;
}): {
  readonly botModeOrigins?: StoredBotModeOrigins;
  readonly writtenByPerson?: true;
} {
  const botModeOrigins = unionStoredBotModeOrigins(record.botModeOrigins);
  return {
    ...(botModeOrigins !== undefined && { botModeOrigins }),
    ...(record.writtenByPerson && { writtenByPerson: true }),
  };
}

function unserved(unsupported: readonly string[]): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'These send fields are not available on this core.',
    details: { reason: 'unserved', unsupported: [...unsupported] },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export function persistentRefused(
  reason: CoreChatTurnLaunchPersistentRefusal,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message: CORE_CHAT_TURN_LAUNCH_PERSISTENT_MESSAGES[reason],
    details: { reason },
    retry: { kind: 'never' },
  });
}

export function isPersistentIntent(
  intent: Pick<CoreChatTurnLaunchIntent, 'model'> | undefined,
): boolean {
  return (
    intent?.model.thinkingLevel === 'persistent' ||
    intent?.model.persistent !== undefined
  );
}

export function unservedSendFeatures(params: SendParams): string[] {
  return params.agentSend !== undefined && params.mainHosted !== undefined
    ? ['agentSend.mainHosted']
    : [];
}

export function unservedLaunchFeatures(params: LaunchParams): string[] {
  return params.revision > DAEMON_CHAT_TURN_LAUNCH_SCHEMA_REVISION
    ? ['revision']
    : [];
}

export function refuseUnservedSendFeatures(params: SendParams): void {
  const unsupported = unservedSendFeatures(params);
  if (unsupported.length > 0) throw unserved(unsupported);
}

export function refuseUnservedLaunchFeatures(params: LaunchParams): void {
  const unsupported = unservedLaunchFeatures(params);
  if (unsupported.length > 0) throw unserved(unsupported);
}

export function refuseUnknownPersistent(
  { model }: Pick<CoreChatTurnLaunchIntent, 'model'>,
  host: 'electron_main' | undefined,
): void {
  if (host === 'electron_main' || !isPersistentIntent({ model })) return;
  const named = model.persistent?.model;
  if (
    named === undefined ||
    named !== model.selectedModelId ||
    daemonModelPin(named)?.harness !== 'codex'
  )
    throw persistentRefused('persistent_unconfirmed');
}
