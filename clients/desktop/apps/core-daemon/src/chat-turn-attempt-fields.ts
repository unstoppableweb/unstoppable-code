import type {
  ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import { pinnedConnectionOf } from './chat-turn-pinned-connection';

export function carriedAttemptFields(
  last: ChatTurnLaunchAttemptRecord,
): Pick<
  ChatTurnLaunchAttemptRecord,
  | 'intent'
  | 'agentSend'
  | 'agentSessionRules'
  | 'agentSent'
  | 'botModeOrigins'
  | 'pairedSender'
  | 'releasedHere'
  | 'remoteBridge'
  | 'hiddenContext'
  | 'requiredAccountProxyConnectionId'
  | 'expectedAccount'
  | 'sentOwner'
  | 'queuedPayer'
  | 'toolsCheckWait'
  | 'pendingSystemInstructionIds'
  | 'manualResume'
  | 'parkedUnstopped'
  | 'automatic'
  | 'writtenByPerson'
  | 'automationRun'
  | 'scheduledRun'
  | 'automationGrants'
  | 'scoped'
  | 'voiceHandoff'
  | 'continuesAutomated'
  | 'quickTurn'
> {
  return {
    ...(last.intent && { intent: last.intent }),
    ...(last.agentSend && { agentSend: last.agentSend }),
    ...(last.agentSessionRules && {
      agentSessionRules: last.agentSessionRules,
    }),
    ...(last.agentSent && { agentSent: last.agentSent }),
    ...(last.botModeOrigins !== undefined && {
      botModeOrigins: last.botModeOrigins,
    }),
    ...(last.pairedSender && { pairedSender: last.pairedSender }),
    ...(last.releasedHere && { releasedHere: last.releasedHere }),
    ...(last.remoteBridge && { remoteBridge: last.remoteBridge }),
    ...(last.hiddenContext && { hiddenContext: last.hiddenContext }),
    ...pinnedConnectionOf(last),
    ...(last.sentOwner && { sentOwner: last.sentOwner }),
    ...(last.queuedPayer && { queuedPayer: last.queuedPayer }),
    ...(last.toolsCheckWait && { toolsCheckWait: last.toolsCheckWait }),
    ...(last.pendingSystemInstructionIds && {
      pendingSystemInstructionIds: last.pendingSystemInstructionIds,
    }),
    ...(last.manualResume && { manualResume: last.manualResume }),
    ...(last.parkedUnstopped && { parkedUnstopped: last.parkedUnstopped }),
    ...(last.automatic && { automatic: last.automatic }),
    ...(last.writtenByPerson && { writtenByPerson: last.writtenByPerson }),
    ...(last.automationRun && { automationRun: last.automationRun }),
    ...(last.scheduledRun && { scheduledRun: last.scheduledRun }),
    ...(last.automationGrants && { automationGrants: last.automationGrants }),
    ...(last.scoped && { scoped: last.scoped }),
    ...(last.voiceHandoff && { voiceHandoff: last.voiceHandoff }),
    ...(last.continuesAutomated && {
      continuesAutomated: last.continuesAutomated,
    }),
    ...(last.quickTurn && { quickTurn: last.quickTurn }),
  };
}

export function noteWaitingResumesStopped(
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  rows: readonly {
    readonly id: string;
    readonly request: { readonly userMessageId: string };
  }[],
): void {
  for (const { id, request } of rows) {
    const record = view?.forMessage(chatId, request.userMessageId);
    if (
      record?.parkedUnstopped &&
      record.queueEntryId === id &&
      (record.state === 'parked' ||
        (record.state === 'admitted' && !record.claim))
    )
      view?.put({ ...record, parkedUnstopped: undefined });
  }
}

export function isVoiceHandoff(
  messages:
    | readonly { readonly id: string; readonly voiceHandoff?: true }[]
    | undefined,
  messageId: string,
  attempt: Pick<ChatTurnLaunchAttemptRecord, 'voiceHandoff'> | undefined,
): boolean {
  return (
    attempt?.voiceHandoff === true ||
    messages?.some(
      ({ id, voiceHandoff }) => id === messageId && voiceHandoff === true,
    ) === true
  );
}

export function queuesBehindMain(
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
): boolean {
  return (
    view
      ?.toLedger()
      .records.some(
        (record) =>
          record.chatId === chatId &&
          (record.state === 'admitted'
            ? record.queuedBehindHost !== undefined
            : (record.state === 'accepted' || record.state === 'claimed') &&
              record.claim?.host === 'electron_main'),
      ) ?? false
  );
}
