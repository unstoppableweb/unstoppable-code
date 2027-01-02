import { agentMessagesGetSecrets } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { parseToolMessageSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isRootUserTurnBoundary } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import type { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import {
  isResume,
  isScheduledMessage,
  resumedBy,
  turnInputs,
  turnStartOf,
} from './chat-turn-starter';

type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
type TranscriptReader = Pick<ChatStateV2Repository, 'consumeTranscript'>;
export type RequestSender = 'agent' | 'person' | 'unclear';

export interface TurnLaunches {
  readonly retry: boolean;
  readonly attempts: Pick<ChatTurnLaunchAttemptsView, 'forMessage'>;
}

const CONTINUING_SOURCES: ReadonlySet<unknown> = new Set([
  'watcher',
  'deferred_tools_reload',
  'immediate_turn_restart',
]);

const CONTINUING_FIELDS = [
  'watcherFired',
  'watcherDeliveryId',
  'watcherPartSnapshots',
  'managedDelegationDeliveryId',
  'delegationNoticeBatchId',
] as const;

const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;

const said = (value: unknown): boolean => value !== undefined && value !== null;

function senderOf(sent: unknown): unknown {
  const agentSent = field(sent, 'agentSent');
  return field(agentSent, 'agentSent') ?? agentSent;
}

const isDelegateReport = (sent: unknown): boolean =>
  parseToolMessageSender(senderOf(sent))?.kind === 'managed_delegate';

function sentByAgent(sent: unknown): boolean {
  const sender = senderOf(sent);
  return (
    said(field(sent, 'agentSenderProvenance')) ||
    field(sent, 'userMessageSource') === 'agent' ||
    (said(sender) && parseToolMessageSender(sender) === null)
  );
}

const goesOnWithoutPerson = (sent: unknown): boolean =>
  CONTINUING_SOURCES.has(field(sent, 'userMessageSource')) ||
  CONTINUING_FIELDS.some((key) => said(field(sent, key))) ||
  isDelegateReport(sent);

function savedSends(tab: ChatTab, id: string): readonly unknown[] {
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  return [
    tab.messages.find((each) => each.id === id),
    row?.payload,
    ...(row?.attempts.map(({ payloadSnapshot }) => payloadSnapshot) ?? []),
  ].filter(said);
}

function retriesAgentsTurn(tab: ChatTab, id: string): boolean {
  const at = tab.messages.findIndex((each) => each.id === id);
  const failed = tab.messages
    .slice(0, Math.max(at, 0))
    .filter((each) => each.role === 'user' && !each.continuesAutomated)
    .pop();
  return (
    tab.messages[at]?.userMessageSource === 'human' &&
    tab.messages[at]?.continuesAutomated === true &&
    sentByAgent(failed)
  );
}

const savedAsTyped = (tab: ChatTab, id: string): boolean =>
  tab.messages.find((each) => each.id === id)?.userMessageSource === 'human' &&
  !isScheduledMessage(tab, id);

function savedAsRetry(
  tab: ChatTab,
  id: string,
  { attempts }: TurnLaunches,
): boolean {
  const record = attempts.forMessage(tab.id, id);
  return (
    record?.automatic === true &&
    !record.automationRun &&
    !record.scheduledRun &&
    savedAsTyped(tab, id) &&
    resumedBy(tab, id).length === 0
  );
}

function ranUnrecorded(
  tab: ChatTab,
  id: string,
  { attempts }: TurnLaunches,
): boolean {
  const start = turnStartOf(tab.messages, id);
  return (
    savedAsTyped(tab, id) &&
    !attempts.forMessage(tab.id, id) &&
    (start === undefined || !attempts.forMessage(tab.id, start))
  );
}

function turnBefore(
  tab: ChatTab,
  retryId: string,
): { readonly start: string; readonly inputs: readonly string[] } | undefined {
  const at = tab.messages.findIndex(({ id }) => id === retryId);
  const before = tab.messages
    .slice(0, Math.max(at, 0))
    .filter(
      ({ role, parentBlockId, parentToolUseId }) =>
        role === 'user' && !parentBlockId && !parentToolUseId,
    );
  const start = before.filter(isRootUserTurnBoundary).pop();
  return (
    start && {
      start: start.id,
      inputs: before.slice(before.indexOf(start)).map(({ id }) => id),
    }
  );
}

function inputsBehind(
  tab: ChatTab,
  messageId: string,
  launches: TurnLaunches | undefined,
): {
  readonly ids: ReadonlySet<string>;
  readonly starts: ReadonlySet<string>;
  readonly isLost: boolean;
} {
  const ids = new Set(turnInputs(tab, messageId));
  const starts = new Set([messageId]);
  let isLost = false;
  const goesBackTo = (start: string): void => {
    starts.add(start);
    if (launches && ranUnrecorded(tab, start, launches)) isLost = true;
  };
  for (const id of ids) {
    resumedBy(tab, id).forEach(goesBackTo);
    const isRetry =
      launches &&
      ((id === messageId && launches.retry) || savedAsRetry(tab, id, launches));
    if (!isRetry) continue;
    const failed = turnBefore(tab, id);
    if (!failed) {
      isLost = true;
      continue;
    }
    goesBackTo(failed.start);
    for (const input of [...failed.inputs, ...turnInputs(tab, failed.start)])
      ids.add(input);
  }
  return { ids, starts, isLost };
}

function originOf(
  tab: ChatTab,
  messageId: string,
  launches?: TurnLaunches,
): RequestSender {
  const { ids, starts, isLost } = inputsBehind(tab, messageId, launches);
  const inputs = [...ids]
    .map((id) => ({ id, sends: savedSends(tab, id) }))
    .filter(({ id, sends }) => starts.has(id) || !sends.some(isDelegateReport));
  if (
    inputs.some(
      ({ id, sends }) => sends.some(sentByAgent) || retriesAgentsTurn(tab, id),
    )
  )
    return 'agent';
  const unclear = inputs.some(
    ({ id, sends }) =>
      sends.length === 0 ||
      sends.some(goesOnWithoutPerson) ||
      (isResume(tab, id)
        ? resumedBy(tab, id).length === 0
        : sends.some((sent) => field(sent, 'continuesAutomated') === true)),
  );
  return isLost || unclear ? 'unclear' : 'person';
}

export async function senderOfMessage(
  tab: ChatTab,
  messageId: string,
  scope: Parameters<TranscriptReader['consumeTranscript']>[0],
  reader: TranscriptReader | undefined,
  launches: TurnLaunches,
): Promise<RequestSender> {
  if (agentMessagesGetSecrets()) return 'person';
  const origin = originOf(tab, messageId, launches);
  if (origin !== 'unclear' || !reader || tab.messages.some(sentByAgent))
    return origin;
  return reader.consumeTranscript(scope, tab.id, false, async (messages) => {
    for await (const message of messages)
      if (sentByAgent(message)) return 'unclear';
    return 'person';
  });
}

const holdsMessages = (tab: unknown): tab is ChatTab =>
  Array.isArray(field(tab, 'messages'));

export function senderOfRequest(tab: unknown, request: object): RequestSender {
  if (agentMessagesGetSecrets()) return 'person';
  if (sentByAgent(request)) return 'agent';
  if (!holdsMessages(tab)) return 'unclear';
  const named = readAutoResumeMetadata(field(request, 'autoResume'));
  const latest = tab.messages.filter(({ role }) => role === 'user').pop();
  const resumed =
    named?.resumesUserMessageId ??
    (field(request, 'resumesInterruptedTurn') === true
      ? latest?.id
      : undefined);
  if (resumed !== undefined) return originOf(tab, resumed);
  return goesOnWithoutPerson(request) ? 'unclear' : 'person';
}
