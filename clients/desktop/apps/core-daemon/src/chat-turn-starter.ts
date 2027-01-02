import { TRANSCRIPT_PAGE_SIZE } from '@canopy/core-runtime/node/chat/storage/transcript-projection';
import { isRootUserTurnBoundary } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import { sentByPerson } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  chatInputBotOriginsField,
  isUnrecordedMessage,
  messageOrigins,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-bot-origins';
import { lastTurnForOrigins } from '@canopy/core-runtime/node/chat/state/services/turn-bot-origins';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { watcherHoldsEgress } from '@canopy/protocol/bots/bot-triggers';
import type {
  CoreChatAutomationGrants,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isExternalAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { automationGrantsIn } from './bot-automation-grants';
import { knownNotByPerson } from './chat-turn-source';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { sentByScopedCaller } from './scoped-caller-families';

export type DaemonTurnStarter =
  | 'ordinary'
  | 'outside_event'
  | 'outside_event_held'
  | 'outside_agent'
  | 'bot'
  | 'unknown';

export function mayUseChatTools(starter: DaemonTurnStarter): boolean {
  return starter === 'ordinary' || starter === 'outside_event';
}

export function startsAsTyped(starter: DaemonTurnStarter): boolean {
  return starter === 'ordinary' || starter === 'outside_agent';
}

export function joinedStarter(
  starters: readonly DaemonTurnStarter[],
): DaemonTurnStarter {
  if (starters.includes('bot')) return 'bot';
  if (starters.length === 0 || starters.includes('unknown')) return 'unknown';
  if (starters.includes('outside_event_held')) return 'outside_event_held';
  if (starters.includes('outside_agent'))
    return starters.includes('outside_event') ? 'unknown' : 'outside_agent';
  return starters.includes('outside_event') ? 'outside_event' : 'ordinary';
}

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatTab = ChatState['tabsFile']['tabs'][number];

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

function setStarter(value: unknown): DaemonTurnStarter | 'unmarked' {
  const parsed = parseBotModeOrigins(value);
  if (parsed.kind === 'none') return 'unmarked';
  if (parsed.kind === 'garbled') return 'unknown';
  return parsed.origins.length === 0 ? 'ordinary' : 'bot';
}

export function requestStarter(request: unknown): DaemonTurnStarter {
  if (typeof request !== 'object' || request === null) return 'unknown';
  const provenance = field(request, 'agentSenderProvenance');
  if (field(field(provenance, 'sender'), 'kind') === 'bot') return 'bot';
  const sets = [
    setStarter(field(request, 'botModeOrigins')),
    setStarter(field(provenance, 'botModeOrigins')),
  ];
  if (sets.includes('bot')) return 'bot';
  if (
    sets.includes('unknown') ||
    field(request, 'botModeOriginsUnrecorded') !== undefined ||
    watcherHoldsEgress(field(request, 'watcherFired')) ||
    field(request, 'watcherPartSnapshots') !== undefined
  )
    return 'unknown';
  if (sets.includes('ordinary')) return 'ordinary';
  const source = field(request, 'initiationSource');
  const persons = source === undefined || source === 'user';
  const unmarked = [
    'agentSent',
    'agentSenderProvenance',
    'watcherFired',
    'watcherDeliveryId',
    'managedDelegationDeliveryId',
    'delegationNoticeBatchId',
    'internalRow',
    'automationName',
    'nativeAutomationScheduleId',
    'nativeAutomationRunInputId',
  ].every((key) => field(request, key) === undefined);
  if (!unmarked) return 'unknown';
  if (source === 'hook') return 'outside_event';
  return persons ? 'ordinary' : 'unknown';
}

export function retryKeepsNoRecord(
  failed: ChatTab['messages'][number],
): boolean {
  const limitsWouldBeLost = messageOrigins(failed) === null;
  return (
    failed.botModeOriginsUnrecorded === true ||
    (isUnrecordedMessage(failed) && !limitsWouldBeLost)
  );
}

const savedAsPersonsButAutomated = (
  message: ChatTab['messages'][number] | undefined,
): boolean =>
  message?.userMessageSource === 'human' && message.continuesAutomated === true;

function messageStarter(
  tab: ChatTab,
  message: ChatTab['messages'][number],
  resumes: boolean,
): DaemonTurnStarter {
  if (message.role !== 'user') return 'unknown';
  if (message.scopedCaller) return 'unknown';
  const set = setStarter(message.botModeOrigins);
  if (message.botModeOriginsUnrecorded && set !== 'bot') return 'unknown';
  if (set !== 'unmarked') return set;
  if (
    isScheduledMessage(tab, message.id) ||
    savedAsPersonsButAutomated(message)
  )
    return 'unknown';
  const source = message.userMessageSource;
  if (message.agentSent !== undefined || message.watcherFired !== undefined)
    return 'unknown';
  if (source === 'hook') return 'outside_event';
  return source === 'human' || (source === 'auto_resume' && resumes)
    ? 'ordinary'
    : 'unknown';
}

function joinedTurn(
  message: ChatTab['messages'][number] | undefined,
): { readonly start: string | undefined } | undefined {
  if (message?.role !== 'user') return undefined;
  const texts = message.blocks.filter((block) => block.type === 'text');
  return texts.some(
    ({ steering, asyncQuestionAnswer }) =>
      steering?.startsTurn === false ||
      asyncQuestionAnswer?.startsTurn === false,
  )
    ? {
        start: texts.find(({ steering }) => steering?.rootUserMessageId)
          ?.steering?.rootUserMessageId,
      }
    : undefined;
}

export function turnStartOf(
  messages: ChatTab['messages'],
  messageId: string,
): string | undefined {
  const seen = new Set<string>();
  for (let id: string | undefined = messageId; id !== undefined;) {
    const current: string = id;
    const at = messages.findIndex((message) => message.id === current);
    const joined = joinedTurn(messages[at]);
    if (!joined) return current;
    if (seen.has(current)) return undefined;
    seen.add(current);
    id =
      joined.start ??
      messages.slice(0, at).reverse().find(isRootUserTurnBoundary)?.id;
  }
  return undefined;
}

export function isResume(tab: ChatTab, id: string): boolean {
  const message = tab.messages.find((each) => each.id === id);
  if (message) return message.userMessageSource === 'auto_resume';
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  return field(row?.payload, 'autoResume') !== undefined;
}

export function resumedBy(tab: ChatTab, id: string): string[] {
  const message = tab.messages.find((each) => each.id === id);
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  const named = [message?.autoResume, field(row?.payload, 'autoResume')]
    .map((resume) => readAutoResumeMetadata(resume)?.resumesUserMessageId)
    .filter((anchor) => anchor !== undefined);
  const interrupted = Object.entries(tab.interruptedTurns ?? {})
    .filter(([, entry]) => entry.resumedBy === id)
    .map(([interruptedId]) => interruptedId);
  return [...new Set([...named, ...interrupted])];
}

function reachesStart(
  tab: ChatTab,
  id: string,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (!isResume(tab, id)) return true;
  if (seen.has(id)) return false;
  const links = resumedBy(tab, id);
  const next = new Set([...seen, id]);
  return (
    links.length > 0 && links.every((link) => reachesStart(tab, link, next))
  );
}

export function turnInputs(
  tab: ChatTab,
  messageId: string,
): ReadonlySet<string> {
  const ids = new Set([messageId]);
  for (let size = 0; size !== ids.size;) {
    size = ids.size;
    for (const id of [...ids])
      for (const resumed of resumedBy(tab, id)) ids.add(resumed);
    for (const inputs of Object.values(tab.rootTurnInputIds ?? {}))
      if (inputs.some((id) => ids.has(id)))
        for (const id of inputs) ids.add(id);
    for (const row of tab.inputDelivery?.rows ?? [])
      if (
        row.attempts.some(
          ({ rootUserMessageId }) =>
            rootUserMessageId !== undefined && ids.has(rootUserMessageId),
        )
      )
        ids.add(row.id);
  }
  return ids;
}

function runtimeInputs(
  runtime: ChatState['runtimeByChatId'][string],
): string[] {
  const turn = runtime?.turn;
  const records = [turn?.current, lastTurnForOrigins(runtime)];
  const starters = new Set([
    ...records.map((record) => record?.startedByTurnId),
    ...(turn?.background.native ?? []).map((task) => task.spawnedByTurnId),
  ]);
  return [
    runtime?.activeTurn?.userMessageId,
    ...records.flatMap((record) => [
      record?.userMessageId,
      ...(record?.inputIds ?? []),
    ]),
    ...(turn?.endedTurnInputs ?? []).flatMap(([id, inputs]) =>
      starters.has(id) ? inputs : [],
    ),
  ].filter((id) => id !== undefined);
}

export type TurnInputRepository = Pick<
  ChatStateV2Repository,
  'getState' | 'readStoredParentMessage'
>;

export async function readStateWithTurnInputs(
  repository: TurnInputRepository,
  scope: Parameters<ChatStateV2Repository['getState']>[0],
  chatId: string,
  messageId: string,
): Promise<ChatState> {
  const state = await repository.getState(scope, { chatIds: [chatId] });
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file' || tab.messages.length < TRANSCRIPT_PAGE_SIZE)
    return state;
  const roots = [messageId, ...runtimeInputs(state.runtimeByChatId[chatId])];
  const known = new Set(tab.messages.map(({ id }) => id));
  const earlier: ChatTab['messages'] = [];
  const loaded = tab.messages;
  for (;;) {
    const wanted = roots
      .flatMap((id) => [...turnInputs(tab, id)])
      .flatMap((id) => [id, startNoticeId(id)])
      .filter((id) => !known.has(id));
    if (wanted.length === 0) return state;
    for (const id of new Set(wanted)) {
      known.add(id);
      const message = await repository
        .readStoredParentMessage(scope, chatId, id)
        .catch((error: unknown) => {
          process.stderr.write(
            `[chat-turn] Could not read message ${id} of ${scope.projectId}/${scope.worktreeId}/${chatId}; its sender is unknown: ${String(error)}\n`,
          );
          throw error;
        });
      if (message) earlier.push(message);
    }
    earlier.sort((a, b) => a.timestamp - b.timestamp);
    tab.messages = [...earlier, ...loaded];
  }
}

export function holdsOnlyScopedMessages(
  { tabsFile }: ChatState,
  chatId: string,
  turnId: string | undefined,
): boolean {
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return (
    turnId !== undefined &&
    tab !== undefined &&
    tab.kind !== 'file' &&
    [...turnInputs(tab, turnId)].every((id) =>
      sentByScopedCaller(tab.messages, id),
    )
  );
}

function rowStarters({
  payload,
  attempts,
}: NonNullable<
  ChatTab['inputDelivery']
>['rows'][number]): readonly DaemonTurnStarter[] {
  return [
    requestStarter(payload),
    ...attempts.flatMap(({ payloadSnapshot }) =>
      payloadSnapshot === undefined ? [] : [requestStarter(payloadSnapshot)],
    ),
  ];
}

export function chatTurnStarter(
  tab: ChatTab | undefined,
  messageId: string,
  delegateSent: (id: string) => boolean = () => false,
): DaemonTurnStarter {
  if (!tab || tab.kind === 'file') return 'unknown';
  const starters: DaemonTurnStarter[] = [];
  for (const id of turnInputs(tab, messageId)) {
    if (id !== messageId && delegateSent(id)) continue;
    if (isSlackAmbientMessageId(id)) return 'unknown';
    const message = tab.messages.find((each) => each.id === id);
    const row = tab.inputDelivery?.rows.find((each) => each.id === id);
    if (!message && !row) return 'unknown';
    const resumes = reachesStart(tab, id);
    if (message) starters.push(messageStarter(tab, message, resumes));
    else if (!resumes) starters.push('unknown');
    if (row) starters.push(...rowStarters(row));
  }
  return joinedStarter(starters);
}

export interface OutsideAgentInput {
  readonly id: string;
  readonly connectionId: string;
}

const markedFromDevice = (send: unknown): boolean =>
  field(send, 'remoteInput') === true && field(send, 'agentSent') === undefined;

export function sentFromDevice(
  tab: ChatTab,
  messageId: string,
  launches: ChatTurnLaunchAttemptsView,
): boolean {
  return [...turnInputs(tab, messageId)].some((id) => {
    const attempt = launches.forMessage(tab.id, id);
    const row = tab.inputDelivery?.rows.find((each) => each.id === id);
    return (
      attempt?.deviceStart !== undefined ||
      attempt?.remoteBridge !== undefined ||
      attempt?.pairedSender !== undefined ||
      [
        tab.messages.find((each) => each.id === id),
        row?.payload,
        ...(row?.attempts.map(({ payloadSnapshot }) => payloadSnapshot) ?? []),
      ].some(markedFromDevice)
    );
  });
}

export async function isTurnFromDevice(
  repository: Pick<ChatStateV2Repository, 'getState' | 'getTurnLaunchAttempts'>,
  scope: Parameters<ChatStateV2Repository['getState']>[0],
  chatId: string,
  messageId: string,
): Promise<boolean> {
  const { tabsFile } = await repository.getState(scope, {
    chatIds: [chatId],
    messageAnchor: { messageId },
  });
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return (
    !tab ||
    tab.kind === 'file' ||
    sentFromDevice(
      tab,
      messageId,
      new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      ),
    )
  );
}

export function outsideAgentInputs(
  tab: ChatTab,
  messageId: string,
  delegateSent: (id: string) => boolean = () => false,
): readonly OutsideAgentInput[] {
  if (tab.kind === 'file') return [];
  const found: OutsideAgentInput[] = [];
  for (const id of turnInputs(tab, messageId)) {
    if (id !== messageId && delegateSent(id)) continue;
    const message = tab.messages.find((each) => each.id === id);
    if (!message || isSlackAmbientMessageId(id)) return [];
    const agent = message.agentSent;
    const row = tab.inputDelivery?.rows.find((each) => each.id === id);
    if (!agent) {
      if (
        messageStarter(tab, message, reachesStart(tab, id)) !== 'ordinary' ||
        (row && rowStarters(row).some((starter) => starter !== 'ordinary'))
      )
        return [];
      continue;
    }
    if (
      row !== undefined ||
      !isExternalAgentSent(agent) ||
      messageStarter(
        tab,
        { ...message, agentSent: undefined, userMessageSource: 'human' },
        false,
      ) !== 'ordinary'
    )
      return [];
    found.push({ id, connectionId: agent.connectionId });
  }
  return found;
}

export function queuedMessageStarter(
  tab: ChatTab,
  messageId: string,
  request: unknown,
  delegateSent: (id: string) => boolean,
): DaemonTurnStarter {
  if (tab.kind === 'file' || isSlackAmbientMessageId(messageId))
    return 'unknown';
  const saved =
    tab.messages.some(({ id }) => id === messageId) ||
    tab.inputDelivery?.rows.some(({ id }) => id === messageId) === true;
  const sent = requestStarter(request);
  return saved && mayUseChatTools(sent)
    ? chatTurnStarter(tab, messageId, delegateSent)
    : sent;
}

const AUTOMATION_FIELDS = [
  'automationName',
  'automationDispatch',
  'nativeAutomationRunInputId',
] as const;

export const sentByAutomation = (request: unknown): boolean =>
  [...AUTOMATION_FIELDS, 'nativeAutomationScheduleId'].some(
    (key) => field(request, key) !== undefined,
  );

export function chatTurnRunsAutomation(
  tab: ChatTab | undefined,
  messageId: string,
): boolean {
  if (!tab || tab.kind === 'file') return true;
  const automated = (send: unknown): boolean =>
    AUTOMATION_FIELDS.some((key) => field(send, key) !== undefined);
  return [...turnInputs(tab, messageId)].some((id) => {
    const message = tab.messages.find((each) => each.id === id);
    const row = tab.inputDelivery?.rows.find((each) => each.id === id);
    return (
      (!message && !row) ||
      tab.messages.some((each) => each.id === startNoticeId(id)) ||
      [
        message,
        row,
        row?.payload,
        ...(row?.attempts.map(({ payloadSnapshot }) => payloadSnapshot) ?? []),
      ].some(automated)
    );
  });
}

export function createDaemonTurnAutomationReader(
  getRepository: () => Pick<ChatStateV2Repository, 'getState'> | undefined,
): (scope: WorkerAgentTurnScope, messageId: string) => Promise<boolean> {
  return async ({ workspaceId, worktreeId, chatId }, messageId) => {
    try {
      const scope = { projectId: workspaceId, worktreeId };
      const state = await runWorkflowScopeHostWork([scope], () =>
        getRepository()?.getState(scope, { chatIds: [chatId] }),
      );
      return chatTurnRunsAutomation(
        state?.tabsFile.tabs.find((tab) => tab.id === chatId),
        messageId,
      );
    } catch {
      return true;
    }
  };
}

function someTurnInput(
  getRepository: Parameters<typeof createDaemonScheduleTurnReader>[0],
  { workspaceId, worktreeId, chatId }: WorkerAgentTurnScope,
  messageId: string,
  matches: (
    tab: ChatTab,
    id: string,
    attempt: ChatTurnLaunchAttemptRecord | undefined,
  ) => boolean,
  whenUnknown = true,
): Promise<boolean> {
  const scope = { projectId: workspaceId, worktreeId };
  return runWorkflowScopeHostWork([scope], async () => {
    const repository = getRepository();
    const state = await repository?.getState(scope, {
      chatIds: [chatId],
      messageAnchor: { messageId },
    });
    const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file') return whenUnknown;
    const view = new ChatTurnLaunchAttemptsView(
      await repository?.getTurnLaunchAttempts?.(scope),
      0,
    );
    return [...turnInputs(tab, messageId)].some((id) =>
      matches(tab, id, view.forMessage(chatId, id)),
    );
  });
}

export const turnRunsSchedule = (
  getRepository: Parameters<typeof createDaemonScheduleTurnReader>[0],
  scope: WorkerAgentTurnScope,
  messageId: string,
): Promise<boolean> =>
  someTurnInput(getRepository, scope, messageId, isAutomationsMessage);

export const turnSentBySchedule = (
  getRepository: Parameters<typeof createDaemonScheduleTurnReader>[0],
  scope: WorkerAgentTurnScope,
  messageId: string,
): Promise<boolean> =>
  someTurnInput(
    getRepository,
    scope,
    messageId,
    (_tab, _id, attempt) => attempt?.automationRun === true,
    false,
  );

export const turnMayMissPicks = (
  getRepository: Parameters<typeof createDaemonScheduleTurnReader>[0],
  scope: WorkerAgentTurnScope,
  messageId: string,
): Promise<boolean> =>
  someTurnInput(
    getRepository,
    scope,
    messageId,
    (tab, id, attempt) => {
      const message = tab.messages.find((each) => each.id === id);
      return (
        attempt?.automationRun === true ||
        attempt?.agentSend !== undefined ||
        attempt?.agentSent !== undefined ||
        attempt?.hiddenContext?.kind === 'canopy-watcher-event' ||
        message?.watcherFired !== undefined ||
        message?.agentSent !== undefined
      );
    },
    false,
  );

export const turnRunsWithoutPerson = (
  getRepository: Parameters<typeof createDaemonScheduleTurnReader>[0],
  scope: WorkerAgentTurnScope,
  messageId: string,
): Promise<boolean> =>
  someTurnInput(
    getRepository,
    scope,
    messageId,
    (tab, id, attempt) =>
      isAutomationsMessage(tab, id, attempt) ||
      sentToBotByOther(tab, id, attempt),
  );

export function createDaemonScheduleTurnReader(
  getRepository: () =>
    | (Pick<ChatStateV2Repository, 'getState'> &
        Partial<Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>>)
    | undefined,
): (scope: WorkerAgentTurnScope, messageId: string) => Promise<boolean> {
  return (scope, messageId) =>
    turnRunsSchedule(getRepository, scope, messageId).catch(() => true);
}

export interface DaemonOutsideEventLimits {
  readonly botModesOn: () => boolean;
  readonly storedMode: (
    scope: WorkerAgentTurnScope,
  ) => Promise<string | undefined>;
}

export function createDaemonTurnStarterReader(
  getRepository: () => TurnInputRepository | undefined,
  delegateSent?: (scope: WorkerAgentTurnScope, id: string) => boolean,
  limits?: DaemonOutsideEventLimits,
): (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<DaemonTurnStarter> {
  return async (turnScope, messageId) => {
    const { workspaceId, worktreeId, chatId } = turnScope;
    try {
      const scope = { projectId: workspaceId, worktreeId };
      const state = await runWorkflowScopeHostWork([scope], () => {
        const repository = getRepository();
        return repository
          ? readStateWithTurnInputs(repository, scope, chatId, messageId)
          : undefined;
      });
      const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
      const starter = chatTurnStarter(
        tab,
        messageId,
        (id) => delegateSent?.(turnScope, id) === true,
      );
      if (starter !== 'outside_event' || !state || !tab) return starter;
      if (!limits) return 'outside_event_held';
      if (
        !limits.botModesOn() ||
        (await limits.storedMode(turnScope)) === 'full-access'
      )
        return 'outside_event';
      const named = chatInputBotOriginsField(state, chatId, tab.messages);
      return named?.kind === 'set' && named.origins.length === 0
        ? 'outside_event'
        : 'outside_event_held';
    } catch {
      return 'unknown';
    }
  };
}

export type DaemonAutomationGrantsReader = (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<CoreChatAutomationGrants | undefined>;

export function createDaemonAutomationGrantsReader(
  getRepository: () =>
    | Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>
    | undefined,
): DaemonAutomationGrantsReader {
  return async ({ workspaceId, worktreeId, chatId }, messageId) => {
    const repository = getRepository();
    if (!repository) throw new Error('The chat store is not ready.');
    const scope = { projectId: workspaceId, worktreeId };
    const ledger = await runWorkflowScopeHostWork([scope], () =>
      repository.getTurnLaunchAttempts(scope, { initializeIfMissing: false }),
    );
    return automationGrantsIn(
      workspaceId,
      new ChatTurnLaunchAttemptsView(ledger, 0).forMessage(chatId, messageId)
        ?.automationGrants,
    );
  };
}

export type DaemonTurnStartedBy =
  | 'person'
  | 'outside_agent'
  | 'other'
  | 'unread'
  | 'resume_lost';

function savedAsOther(tab: ChatTab, id: string): boolean {
  const message = tab.messages.find((each) => each.id === id);
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  return (
    isSlackAmbientMessageId(id) ||
    tab.messages.some((each) => each.id === `${id}-automation-info`) ||
    knownNotByPerson(message) ||
    savedAsPersonsButAutomated(message) ||
    message?.scopedCaller !== undefined ||
    setStarter(message?.botModeOrigins) === 'bot' ||
    (row !== undefined && requestStarter(row.payload) === 'bot')
  );
}

export function sentByOther(
  record: ChatTurnLaunchAttemptRecord | undefined,
): boolean {
  return (
    record?.automationRun === true ||
    record?.scoped === true ||
    record?.agentSend !== undefined ||
    record?.agentSent !== undefined ||
    record?.hiddenContext?.kind === 'canopy-watcher-event' ||
    setStarter(record?.botModeOrigins) === 'bot'
  );
}

function sentToBotByOther(
  tab: ChatTab,
  id: string,
  record: ChatTurnLaunchAttemptRecord | undefined,
): boolean {
  if (savedAsOther(tab, id) || sentByOther(record)) return true;
  if (isResume(tab, id) || resumedBy(tab, id).length > 0) return false;
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  const savedAsPersonsByFeature = record?.automatic === true;
  return (
    isScheduledMessage(tab, id) ||
    savedAsPersonsByFeature ||
    (row !== undefined && !sentByPerson({ ...row.payload }))
  );
}

export function joinsBotTurnAsPerson(
  tab: ChatTab,
  request: { readonly userMessageId: string },
  launches: ChatTurnLaunchAttemptsView,
): boolean {
  const { userMessageId } = request;
  return (
    sentByPerson({ ...request }) &&
    queuedMessageStarter(tab, userMessageId, request, () => false) ===
      'ordinary' &&
    ![...turnInputs(tab, userMessageId)].some((id) =>
      sentToBotByOther(tab, id, launches.forMessage(tab.id, id)),
    )
  );
}

export function startedOnlyByOthers(
  tab: ChatTab,
  messageId: string,
  launches: ChatTurnLaunchAttemptsView,
): boolean {
  return [...turnInputs(tab, messageId)].every((id) =>
    isResume(tab, id)
      ? reachesStart(tab, id)
      : sentToBotByOther(tab, id, launches.forMessage(tab.id, id)),
  );
}

export function createDaemonTurnStartedByReader(
  getRepository: () =>
    | (Pick<ChatStateV2Repository, 'getState'> &
        Partial<Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>>)
    | undefined,
  isDelegateResult: (scope: WorkerAgentTurnScope, id: string) => boolean = () =>
    false,
): (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<DaemonTurnStartedBy> {
  return async ({ workspaceId, worktreeId, chatId }, messageId) => {
    const scope = { projectId: workspaceId, worktreeId };
    const isResult = (id: string): boolean =>
      id !== messageId &&
      isDelegateResult({ workspaceId, worktreeId, chatId }, id);
    const launchedByOther = async (ids: readonly string[]): Promise<boolean> =>
      runWorkflowScopeHostWork([scope], async () => {
        const view = new ChatTurnLaunchAttemptsView(
          await getRepository()?.getTurnLaunchAttempts?.(scope),
          0,
        );
        return ids.some((id) => sentByOther(view.forMessage(chatId, id)));
      }).catch(() => false);
    try {
      const state = await runWorkflowScopeHostWork([scope], () =>
        getRepository()?.getState(scope, {
          chatIds: [chatId],
          messageAnchor: { messageId },
        }),
      );
      const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
      const holds = (id: string): boolean =>
        tab?.messages.some((message) => message.id === id) === true ||
        tab?.inputDelivery?.rows.some((row) => row.id === id) === true;
      if (!tab || !holds(messageId)) return 'unread';
      const inputs = [...turnInputs(tab, messageId)].filter(
        (id) => !isResult(id),
      );
      if (inputs.some((id) => savedAsOther(tab, id))) return 'other';
      if (isBotProjectId(workspaceId)) {
        const launches = await runWorkflowScopeHostWork([scope], async () =>
          getRepository()?.getTurnLaunchAttempts?.(scope),
        );
        const view = new ChatTurnLaunchAttemptsView(launches, 0);
        if (
          inputs.some((id) =>
            sentToBotByOther(tab, id, view.forMessage(chatId, id)),
          )
        )
          return 'other';
      }
      if (!inputs.every((id) => holds(id) && reachesStart(tab, id)))
        return (await launchedByOther(inputs)) ? 'other' : 'resume_lost';
      return chatTurnStarter(tab, messageId, isResult) === 'ordinary'
        ? 'person'
        : 'other';
    } catch {
      return 'unread';
    }
  };
}

function savedAsWrittenByPerson(tab: ChatTab, id: string): boolean {
  const message = tab.messages.find((each) => each.id === id);
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  return (message ?? row?.payload)?.writtenByPerson === true;
}

export function createDaemonAskedByPersonReader(
  getRepository: Parameters<typeof createDaemonTurnStartedByReader>[0],
  isDelegateResult?: Parameters<typeof createDaemonTurnStartedByReader>[1],
): (scope: WorkerAgentTurnScope, messageId: string) => Promise<boolean> {
  const startedBy = createDaemonTurnStartedByReader(
    getRepository,
    isDelegateResult,
  );
  return async (scope, messageId) =>
    (await startedBy(scope, messageId)) === 'person' &&
    !(await someTurnInput(
      getRepository,
      scope,
      messageId,
      (tab, id) =>
        !savedAsWrittenByPerson(tab, id) &&
        !isResume(tab, id) &&
        !(id !== messageId && isDelegateResult?.(scope, id)),
    ));
}

export function isSchedulesSend(agentSend: unknown): boolean {
  const provenance = field(agentSend, 'provenance');
  const sender = field(provenance, 'sender');
  return (
    field(sender, 'kind') === 'pipeline' &&
    typeof field(sender, 'automationId') === 'string' &&
    field(provenance, 'agentOrigin') === undefined
  );
}

function sentAsSchedule(
  message: ChatTab['messages'][number] | undefined,
  record: ChatTurnLaunchAttemptRecord | undefined,
): boolean {
  if (
    !message ||
    message.watcherFired !== undefined ||
    message.scopedCaller !== undefined ||
    message.botModeOriginsUnrecorded !== undefined ||
    setStarter(message.botModeOrigins) !== 'ordinary' ||
    record?.automationRun !== true ||
    record.scoped !== undefined ||
    record.agentSent !== undefined ||
    record.hiddenContext?.kind === 'canopy-watcher-event' ||
    !['unmarked', 'ordinary'].includes(setStarter(record.botModeOrigins))
  )
    return false;
  return record.agentSend === undefined || isSchedulesSend(record.agentSend);
}

export function createDaemonOwnScheduleReader(
  getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState' | 'getTurnLaunchAttempts'>
    | undefined,
): (scope: WorkerAgentTurnScope, messageId: string) => Promise<boolean> {
  return async ({ workspaceId, worktreeId, chatId }, messageId) => {
    if (isBotProjectId(workspaceId)) return false;
    const scope = { projectId: workspaceId, worktreeId };
    try {
      const repository = getRepository();
      if (!repository) return false;
      const [state, ledger] = await runWorkflowScopeHostWork([scope], () =>
        Promise.all([
          repository.getState(scope, {
            chatIds: [chatId],
            messageAnchor: { messageId },
          }),
          repository.getTurnLaunchAttempts(scope),
        ]),
      );
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab || chatTurnStarter(tab, messageId) !== 'ordinary') return false;
      const launches = new ChatTurnLaunchAttemptsView(ledger, 0);
      return [...turnInputs(tab, messageId)].every(
        (id) =>
          isResume(tab, id) ||
          sentAsSchedule(
            tab.messages.find((each) => each.id === id),
            launches.forMessage(chatId, id),
          ),
      );
    } catch {
      return false;
    }
  };
}

export const startNoticeId = (messageId: string): string =>
  `${messageId}-automation-info`;

function startNotice(
  { messages }: Pick<ChatTab, 'messages'>,
  id: string,
): { readonly named: boolean } | undefined {
  const blocks = messages
    .filter(
      (message) =>
        message.id === startNoticeId(id) && message.role === 'system',
    )
    .flatMap((message) => message.blocks)
    .filter((block) => block.type === 'automation_info');
  return blocks.length === 0
    ? undefined
    : { named: blocks.some((block) => !!field(block, 'activityName')) };
}

export function isScheduledMessage(
  tab: Pick<ChatTab, 'messages'>,
  id: string,
): boolean {
  return id.startsWith('automation-') || startNotice(tab, id) !== undefined;
}

export function isAutomationsMessage(
  tab: Pick<ChatTab, 'messages'>,
  id: string,
  attempt:
    | Pick<ChatTurnLaunchAttemptRecord, 'automationRun' | 'agentSend'>
    | undefined,
): boolean {
  const provenance = attempt?.agentSend?.provenance;
  return (
    attempt?.automationRun === true ||
    field(field(provenance, 'sender'), 'automationId') !== undefined ||
    field(provenance, 'automationContinuation') === true ||
    id.startsWith('automation-') ||
    startNotice(tab, id)?.named === true
  );
}

export function chatTurnStartedByPerson(
  tab: ChatTab | undefined,
  messageId: string,
  attempt:
    | Pick<
        ChatTurnLaunchAttemptRecord,
        'automatic' | 'continuesAutomated' | 'scoped'
      >
    | undefined,
): boolean {
  if (
    !tab ||
    tab.kind === 'file' ||
    attempt?.automatic ||
    attempt?.continuesAutomated ||
    attempt?.scoped
  )
    return false;
  const message = tab.messages.find(({ id }) => id === messageId);
  if (
    message?.role !== 'user' ||
    message.userMessageSource !== 'human' ||
    savedAsPersonsButAutomated(message) ||
    message.agentSent !== undefined ||
    message.watcherFired !== undefined ||
    message.scopedCaller !== undefined ||
    message.botModeOriginsUnrecorded !== undefined ||
    isScheduledMessage(tab, messageId)
  )
    return false;
  const row = tab.inputDelivery?.rows.find(({ id }) => id === messageId);
  const sends: unknown[] = row
    ? [row.payload, ...row.attempts.map((attempt) => attempt.payloadSnapshot)]
    : [];
  return sends.every((send) => {
    const source = field(send, 'initiationSource');
    return (
      (source === undefined || source === 'user') &&
      [
        'agentSent',
        'automationName',
        'watcherFired',
        'botModeOriginsUnrecorded',
      ].every((key) => field(send, key) === undefined)
    );
  });
}

export function createDaemonTurnPersonReader(
  getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState' | 'getTurnLaunchAttempts'>
    | undefined,
): (scope: WorkerAgentTurnScope, messageId: string) => Promise<boolean> {
  return async ({ workspaceId, worktreeId, chatId }, messageId) => {
    try {
      const repository = getRepository();
      if (!repository) return false;
      const scope = { projectId: workspaceId, worktreeId };
      const [state, ledger] = await runWorkflowScopeHostWork([scope], () =>
        Promise.all([
          repository.getState(scope, { chatIds: [chatId] }),
          repository.getTurnLaunchAttempts(scope),
        ]),
      );
      const attempts = new ChatTurnLaunchAttemptsView(ledger, 0);
      return chatTurnStartedByPerson(
        state.tabsFile.tabs.find((tab) => tab.id === chatId),
        messageId,
        attempts.forMessage(chatId, messageId),
      );
    } catch {
      return false;
    }
  };
}
