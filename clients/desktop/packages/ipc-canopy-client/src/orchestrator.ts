/**
 * The paired computer's Orchestrator (App Advisor) over desktop IPC
 * (CAN-5985), following mobile's Computer Connect Orchestrator:
 *
 * - Chats live in the computer's Orchestrator Work Entries
 *   (`APP_ADVISOR_PROJECT_ID`, one Work Entry per nav row). `appAdvisor.chats`
 *   reads `work-entries:list` and each entry's `chat:get-state`; sends use
 *   `chat:send-message` (the composer path that records this controller as
 *   the chat's driver, so the computer routes its renderer tools here), and
 *   stops use `chat:cancel`.
 * - Ask-user questions arrive on the controller's App Advisor surface (a
 *   second transport, the `appAdvisorTransport` port). Subscribing to
 *   `appAdvisor.changed` declares that surface ready, so the computer
 *   delivers the questions already waiting, and keeps them per chat. Answers
 *   and dismissals go back on that surface (`app-advisor:tool-response`) with
 *   the question's chat. Any other renderer request (file panels, browser
 *   tools) is refused at once, as mobile refuses them, rather than left to
 *   time out.
 * - Persisted async questions belong to the chat. They come from its state
 *   snapshot and settle through `chat:command`.
 *
 * Without the surface port the client reports no `appAdvisorChats` and every
 * operation here refuses before the transport.
 *
 * Bots (CAN-7400): a missing `botId` or the default Bot's reaches the
 * Orchestrator's project. Another Bot's reaches that Bot's project
 * (`projectIdForBotId`) only when the computer's session announced Bot
 * targets (`features.bots`, read at call time); otherwise the operation
 * refuses before the transport, as an older computer would run it as an
 * Orchestrator turn. The chat list reads the visible Bots first, so a Bot
 * hidden by the Bots experiment lists nothing; it also lists the Bot's
 * Primary chat from its Primary scope, which is not a Work Entry. Sends,
 * new chats and Stop add no Bot check of their own: the computer admits them
 * as it admits its own windows' (unknown Bot, Bots off, or a scope that is
 * not the Bot's own are refused there).
 */
import type {
  CommandMap,
  DomainEventMap,
  QueryMap,
  ShellCommandReceipt,
  SubscriptionFilter,
  Unsubscribe,
} from '@canopy/app-core';
import {
  readClaudeConnectorAvailability,
  type RemoteControlAppAdvisorChatSummary,
  type RemoteControlAppAdvisorWorkEntry,
  type RemoteControlAskUserQuestion,
  type RemoteControlAskUserQuestionAnswer,
  type RemoteControlAskUserQuestionState,
  type RemoteControlChatFileReference,
} from '@canopy/protocol/remote-control/shell';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { REMOTE_IPC_CHANNELS as C } from '@canopy/protocol/remote-control/channels';
import {
  UnsupportedOperationError,
  type ChannelClient,
} from './channel-client';
import { isRecord, recordWith, recordWithArray, reply } from './decoders';
import type {
  WireAppAdvisorToolCancellation,
  WireBotList,
  WireAppAdvisorToolRequest,
  WireChatCommandResult,
  WireChatSendResult,
  WireChatState,
  WireCreatedWorkEntry,
  WirePendingQuestion,
  WireWorkEntry,
  WireWorkEntryList,
} from './wire';

type OrchestratorCommandName =
  | 'appAdvisor.send'
  | 'appAdvisor.cancel'
  | 'appAdvisor.setModel'
  | 'appAdvisor.createTab'
  | 'appAdvisor.answerQuestion'
  | 'appAdvisor.dismissQuestion';

export type OrchestratorCommandHandlers = {
  [K in OrchestratorCommandName]: (
    args: CommandMap[K]['args'],
  ) => Promise<CommandMap[K]['result']>;
};

export interface OrchestratorDeps {
  readonly channels: ChannelClient;
  /** The controller's App Advisor surface; null when the host has none. */
  readonly surface: ChannelClient | null;
  readonly randomId: () => string;
  readonly now: () => string;
  /** A concrete model's provider from the computer's registry, or null. */
  readonly modelProvider: (
    model: string,
    projectId?: string,
  ) => Promise<string | null>;
  /** This client's `@` references as computer paths; null when one is unknown. */
  readonly resolveReferences: (
    refs: readonly RemoteControlChatFileReference[] | undefined,
  ) => Record<string, unknown>[] | null | undefined;
  /**
   * Whether the computer's session announced Bot targets now. Absent or
   * false: only the default Bot is reachable.
   */
  readonly botsAnnounced?: () => boolean;
}

export const ORCHESTRATOR_UNAVAILABLE =
  "The Orchestrator isn't available on this connection.";
const CHAT_NOT_FOUND = 'This Orchestrator chat is no longer available.';
const QUESTION_GONE = 'This question is no longer waiting for an answer.';
const UNKNOWN_MODEL = "This model isn't available on this computer.";
const FILE_REFERENCE_UNKNOWN = 'Pick the file again, then send.';
const OTHER_BOT_UNAVAILABLE =
  'Only the Orchestrator is available here. Open other Bots on the computer.';
const BOT_NOT_VISIBLE = "This Bot isn't available on this computer.";
const UNSUPPORTED_VIEW =
  'This view is unavailable in the browser. Open it on your computer.';

/**
 * At most this many Work Entries are read for one chat list; a list this
 * long may have been cut, so a reader can't call the Bot idle from it.
 */
export const APP_ADVISOR_CHATS_MAX_ENTRIES = 100;

const ACTIVE_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const isWorkEntryList = recordWithArray<WireWorkEntryList>('entries');
const isChatState = reply<WireChatState>(
  (value) =>
    isRecord(value) &&
    isRecord(value.tabsFile) &&
    Array.isArray(value.tabsFile.tabs),
);
const isCreatedWorkEntry = reply<WireCreatedWorkEntry>(
  (value) =>
    isRecord(value) &&
    isRecord(value.entry) &&
    typeof value.entry.id === 'string',
);
const isChatCommandResult = recordWith<WireChatCommandResult>('outcome');
const isBotList = recordWithArray<WireBotList>('bots');
const isChatSendResult = reply<WireChatSendResult>(
  (value) => value === undefined || value === null || isRecord(value),
);
const isAnyReply = reply<unknown>(() => true);
const isToolRequest = reply<WireAppAdvisorToolRequest>(
  (value) =>
    isRecord(value) &&
    typeof value.requestId === 'string' &&
    typeof value.kind === 'string',
);
const isToolCancellation = reply<WireAppAdvisorToolCancellation>(
  (value) => isRecord(value) && typeof value.requestId === 'string',
);

function isAskUserQuestion(
  value: unknown,
): value is RemoteControlAskUserQuestion {
  return (
    isRecord(value) &&
    typeof value.question === 'string' &&
    Array.isArray(value.options) &&
    value.options.every((option: unknown) => typeof option === 'string')
  );
}

function unsupported(operation: string, message: string): Promise<never> {
  return Promise.reject(new UnsupportedOperationError(operation, message));
}

/**
 * Whether a caller's `botId` names the default Bot. It takes `unknown`
 * because payloads arrive from untyped callers too.
 */
export function isDefaultBotTarget(botId: unknown): boolean {
  return botId === undefined || botId === APP_ADVISOR_BOT_ID;
}

function accepted(
  commandId: string,
  result: Record<string, unknown> = {},
  chatId?: string,
): ShellCommandReceipt {
  return {
    commandId,
    queuedWhileReconnecting: false,
    ok: true,
    ...(chatId === undefined ? {} : { chatId }),
    result: { ok: true, ...result },
  };
}

function refused(commandId: string, error: string): ShellCommandReceipt {
  return { commandId, queuedWhileReconnecting: false, ok: false, error };
}

function isApplied(result: WireChatCommandResult): boolean {
  return result.outcome === 'applied' || result.outcome === 'already_applied';
}

type ChatTab = WireChatState['tabsFile']['tabs'][number];

/** A Bot project's chat scope: a Work Entry, or a custom Bot's Primary scope. */
interface ChatScope {
  readonly projectId: string;
  readonly entryId: string;
}

function isChatTab(tab: ChatTab): boolean {
  return (tab.kind ?? 'chat') === 'chat' && tab.archivedAt === undefined;
}

function chatOwnedQuestions(
  state: WireChatState,
  chatId: string,
): readonly WirePendingQuestion[] {
  return (state.tabsFile.pendingQuestions ?? []).filter(
    (entry) =>
      entry.chatId === chatId &&
      entry.delivery === 'async' &&
      entry.questions.every(
        (question) => !question.secret && question.secretRequest === undefined,
      ),
  );
}

function messageCountOf(tab: ChatTab): number {
  return (
    tab.transcript?.messageCount ??
    tab.transcript?.committedMessageCount ??
    tab.messages?.length ??
    0
  );
}

/** One pending question, keyed by its chat and request. */
interface PendingQuestion {
  readonly chatId: string;
  readonly state: RemoteControlAskUserQuestionState;
}

export interface OrchestratorHandlers {
  readonly query: (
    args: QueryMap['appAdvisor.chats']['args'],
  ) => Promise<QueryMap['appAdvisor.chats']['result']>;
  readonly commands: OrchestratorCommandHandlers;
  readonly subscribe: (
    handler: (event: DomainEventMap['appAdvisor.changed']) => void,
    filter?: SubscriptionFilter,
  ) => Unsubscribe;
}

export function createOrchestratorHandlers(
  deps: OrchestratorDeps,
): OrchestratorHandlers {
  const { channels, surface, randomId } = deps;
  const pending = new Map<string, PendingQuestion>();
  const questionKey = (chatId: string, requestId: string): string =>
    `${chatId}\u0000${requestId}`;
  // Keep only the routing information from the last complete projection.
  // Settlement always checks the host's current record.
  let questionEntries = new Map<string, ChatScope>();
  // List reads overlap (a Bot page's beside a hover card's, CAN-10656): a
  // project's routes come only from a read started after the one that last
  // set them, so an older read finishing last never drops a newer question.
  let listReadsStarted = 0;
  const routesFromRead = new Map<string, number>();

  /**
   * The project an operation's `botId` reaches, or null when this client
   * must refuse it: the default Bot always; another Bot only while the
   * computer's session announces Bot targets.
   */
  const projectFor = (botId: unknown): string | null => {
    if (isDefaultBotTarget(botId)) return APP_ADVISOR_PROJECT_ID;
    if (
      typeof botId !== 'string' ||
      !isBotId(botId) ||
      deps.botsAnnounced?.() !== true
    )
      return null;
    return projectIdForBotId(botId);
  };

  // One surface listener however many subscribers; dropped with the last.
  const subscribers = new Set<
    (event: DomainEventMap['appAdvisor.changed']) => void
  >();
  let stopListening: Unsubscribe | null = null;
  const notify = (): void => {
    const event: DomainEventMap['appAdvisor.changed'] = {
      reason: 'question',
      occurredAt: deps.now(),
    };
    for (const subscriber of [...subscribers]) subscriber(event);
  };
  const refuseRequest = (
    on: ChannelClient,
    request: WireAppAdvisorToolRequest,
  ): void => {
    const payload = request.payload;
    const payloadOrigin =
      isRecord(payload) && isRecord(payload.origin)
        ? payload.origin.chatTabId
        : undefined;
    const origin =
      request.originChatTabId ??
      (typeof payloadOrigin === 'string' ? payloadOrigin : undefined);
    void on
      .invokeVoid(C.appAdvisorToolResponse, {
        requestId: request.requestId,
        ...(origin === undefined ? {} : { originChatId: origin }),
        ok: false,
        error: { code: 'unsupported_action', message: UNSUPPORTED_VIEW },
      })
      .catch(() => undefined);
  };
  const startListening = (on: ChannelClient): Unsubscribe => {
    const stopRequests = on.listen(
      C.appAdvisorToolRequest,
      isToolRequest,
      (request) => {
        if (
          request.kind === 'ask_user_question' &&
          request.chatId !== undefined &&
          isAskUserQuestion(request.question)
        ) {
          const key = questionKey(request.chatId, request.requestId);
          if (pending.has(key)) return;
          pending.set(key, {
            chatId: request.chatId,
            state: {
              requestId: request.requestId,
              questions: [request.question],
              answered: false,
            },
          });
          notify();
          return;
        }
        refuseRequest(on, request);
      },
    );
    const stopCancellations = on.listen(
      C.appAdvisorToolRequestCancelled,
      isToolCancellation,
      (cancellation) => {
        let changed = false;
        for (const [key, question] of pending) {
          if (
            question.state.requestId === cancellation.requestId &&
            (cancellation.originChatId === undefined ||
              cancellation.originChatId === question.chatId)
          ) {
            pending.delete(key);
            changed = true;
          }
        }
        if (changed) notify();
      },
    );
    // After the listeners: the computer delivers waiting questions again.
    void on.invokeVoid(C.appAdvisorWindowRendererReady).catch(() => undefined);
    return (): void => {
      stopRequests();
      stopCancellations();
    };
  };

  const subscribe = (
    handler: (event: DomainEventMap['appAdvisor.changed']) => void,
  ): Unsubscribe => {
    // Without the surface no question can arrive: nothing to report.
    if (surface === null) return (): void => undefined;
    subscribers.add(handler);
    stopListening ??= startListening(surface);
    let active = true;
    return (): void => {
      if (!active) return;
      active = false;
      subscribers.delete(handler);
      if (subscribers.size === 0 && stopListening !== null) {
        stopListening();
        stopListening = null;
        pending.clear();
      }
    };
  };

  const listEntries = async (
    projectId: string,
  ): Promise<readonly WireWorkEntry[]> =>
    (
      await channels.invoke(C.workEntriesList, isWorkEntryList, { projectId })
    ).entries.slice(0, APP_ADVISOR_CHATS_MAX_ENTRIES);

  const readEntry = (scope: ChatScope): Promise<WireChatState> =>
    channels.invoke(C.chatGetState, isChatState, {
      projectId: scope.projectId,
      worktreeId: scope.entryId,
    });

  /** A Bot's Primary scope, the Orchestrator's included (BOTS-20). */
  const primaryScope = (projectId: string): ChatScope => ({
    projectId,
    entryId: BOT_PRIMARY_SCOPE_ID,
  });

  /** The visible Bot's name and current Primary chat, else null. */
  const visibleBot = async (
    botId: string | undefined,
  ): Promise<{ name: string; primaryChatId: string | null } | null> => {
    if (botId === undefined) return null;
    const listed = (await channels.invoke(C.botsList, isBotList)).bots.find(
      (bot) => bot.botId === botId,
    );
    return listed === undefined
      ? null
      : {
          name: listed.name ?? '',
          primaryChatId: listed.primaryChatId ?? null,
        };
  };

  /**
   * The Orchestrator with its Primary, or null: the computer must announce
   * Bots and list a Primary for it, which its host does only while the Bots
   * experiment is on (BOTS-20 slice 2). A failed read answers null, so the
   * Orchestrator keeps its Work Entries as before.
   */
  const visibleOrchestrator = async (): Promise<{
    name: string;
    primaryChatId: string;
  } | null> => {
    if (deps.botsAnnounced?.() !== true) return null;
    try {
      const bot = await visibleBot(APP_ADVISOR_BOT_ID);
      return bot === null || bot.primaryChatId === null
        ? null
        : { name: bot.name, primaryChatId: bot.primaryChatId };
    } catch {
      return null;
    }
  };

  /**
   * The Work Entry (or a Bot's Primary scope) that holds `chatId`, or null.
   * The Primary scope resolves only the registry's current Primary: a tab
   * demoted by a Primary repair stays there unarchived, and the host refuses
   * a send to it.
   */
  const findEntry = async (
    projectId: string,
    chatId: string,
    botId: string | undefined,
  ): Promise<string | null> => {
    const holds = (state: WireChatState): boolean =>
      state.tabsFile.tabs.some((tab) => tab.id === chatId && isChatTab(tab));
    const primary = primaryScope(projectId);
    if (projectId === APP_ADVISOR_PROJECT_ID) {
      // The Orchestrator's Work Entries first, so a chat in one reads as
      // before; its Primary only while the computer lists it.
      for (const entry of await listEntries(projectId)) {
        if (holds(await readEntry({ projectId, entryId: entry.id })))
          return entry.id;
      }
      return (await visibleOrchestrator())?.primaryChatId === chatId &&
        holds(await readEntry(primary))
        ? primary.entryId
        : null;
    }
    if (
      (await visibleBot(botId))?.primaryChatId === chatId &&
      holds(await readEntry(primary))
    )
      return primary.entryId;
    for (const entry of await listEntries(projectId)) {
      if (holds(await readEntry({ projectId, entryId: entry.id })))
        return entry.id;
    }
    return null;
  };

  const chatCommand = async (
    scope: ChatScope,
    command: Record<string, unknown>,
  ): Promise<{ commandId: string; reply: WireChatCommandResult }> => {
    const commandId = randomId();
    const reply = await channels.invoke(C.chatCommand, isChatCommandResult, {
      schemaVersion: 1,
      commandId,
      projectId: scope.projectId,
      worktreeId: scope.entryId,
      command,
    });
    return { commandId, reply };
  };

  const createEntry = async (
    projectId: string,
    sidebarItemGroupId: string | undefined,
  ): Promise<string> =>
    (
      await channels.invoke(C.workEntriesCreate, isCreatedWorkEntry, {
        projectId,
        ...(sidebarItemGroupId === undefined ? {} : { sidebarItemGroupId }),
      })
    ).entry.id;

  const query = async (
    args: QueryMap['appAdvisor.chats']['args'],
  ): Promise<QueryMap['appAdvisor.chats']['result']> => {
    listReadsStarted += 1;
    const read = listReadsStarted;
    const projectId = projectFor(args.botId);
    if (projectId === null) {
      return unsupported('appAdvisor.chats', OTHER_BOT_UNAVAILABLE);
    }
    if (surface === null) {
      return unsupported('appAdvisor.chats', ORCHESTRATOR_UNAVAILABLE);
    }
    // A custom Bot lists only while the computer shows it with a Primary:
    // with the Bots experiment off the read answers the default Bot alone,
    // and the host leaves out a Bot whose Primary it cannot repair. The
    // Orchestrator always lists, with its Primary only while the computer
    // names one (BOTS-20 slice 2).
    const defaultBot = projectId === APP_ADVISOR_PROJECT_ID;
    const bot = defaultBot
      ? await visibleOrchestrator()
      : await visibleBot(args.botId);
    if (!defaultBot && (bot === null || bot.primaryChatId === null)) {
      return unsupported('appAdvisor.chats', BOT_NOT_VISIBLE);
    }
    const primary = bot === null ? null : primaryScope(projectId);
    const botName = bot?.name ?? null;
    const entries = await listEntries(projectId);
    const chats: RemoteControlAppAdvisorChatSummary[] = [];
    const projectedQuestionEntries = new Map<string, ChatScope>();
    // Every entry, so one whose chats all closed stays in the nav (CAN-7604).
    const workEntries: RemoteControlAppAdvisorWorkEntry[] = entries.map(
      (entry, order) => ({
        id: entry.id,
        title: entry.title,
        createdAt: entry.createdAt,
        ...(entry.lastMessageAt === undefined
          ? {}
          : { lastMessageAt: entry.lastMessageAt }),
        order,
      }),
    );
    // The Bot's Primary scope first: not a Work Entry, so no nav row of its
    // own, and its chats carry the Bot's name as their entry title.
    const sources: {
      readonly scope: ChatScope;
      readonly entry: WireWorkEntry | null;
      readonly entryOrder?: number;
    }[] = [
      ...(primary === null ? [] : [{ scope: primary, entry: null }]),
      ...entries.map((entry, entryOrder) => ({
        scope: { projectId, entryId: entry.id },
        entry,
        entryOrder,
      })),
    ];
    for (const { scope, entry, entryOrder } of sources) {
      const state = await readEntry(scope);
      const unread = new Set(
        (entry?.unreadChats ?? []).map((chat) => chat.chatId),
      );
      // The Primary scope shows only the registry's current Primary.
      const tabs = state.tabsFile.tabs.filter(
        (tab) =>
          isChatTab(tab) && (entry !== null || tab.id === bot?.primaryChatId),
      );
      for (const [order, tab] of tabs.entries()) {
        const runtime = state.runtimeByChatId?.[tab.id];
        const claudeConnectorAvailability = readClaudeConnectorAvailability(
          'claudeConnectorAvailability' in tab
            ? tab.claudeConnectorAvailability
            : undefined,
        );
        const questions = [...pending.values()]
          .filter((question) => question.chatId === tab.id)
          .map((question) => question.state);
        for (const question of chatOwnedQuestions(state, tab.id)) {
          const key = questionKey(tab.id, question.requestId);
          if (question.dismissedAt !== undefined || pending.has(key)) {
            continue;
          }
          projectedQuestionEntries.set(key, scope);
          questions.push({
            requestId: question.requestId,
            ...(question.toolUseId === undefined
              ? {}
              : { toolUseId: question.toolUseId }),
            questions: question.questions,
            answered: question.answeredAt !== undefined,
            ...(question.answeredAt !== undefined && question.answers
              ? { answers: question.answers }
              : {}),
          });
        }
        chats.push({
          localId: tab.id,
          chatId: tab.id,
          title: tab.customTitle?.trim() || tab.title || 'New chat',
          ...(tab.customTitle === undefined
            ? {}
            : { customTitle: tab.customTitle }),
          ...(tab.createdAt === undefined ? {} : { createdAt: tab.createdAt }),
          order,
          active: state.tabsFile.activeTabId === tab.id,
          messageCount: messageCountOf(tab),
          ...(tab.model === undefined ? {} : { model: tab.model }),
          ...(tab.providerType === undefined
            ? {}
            : { providerType: tab.providerType }),
          ...(claudeConnectorAvailability
            ? { claudeConnectorAvailability }
            : {}),
          turnActive:
            runtime?.status !== undefined &&
            ACTIVE_RUNTIME_STATUSES.has(runtime.status),
          hasUnread: unread.has(tab.id),
          ...(questions.length === 0 ? {} : { pendingQuestions: questions }),
          workEntryId: scope.entryId,
          ...(entry === null
            ? {
                ...(botName ? { workEntryTitle: botName } : {}),
                ...(tab.role === 'primary' ? { role: 'primary' as const } : {}),
              }
            : {
                workEntryTitle: entry.title,
                workEntryCreatedAt: entry.createdAt,
                ...(entry.lastMessageAt === undefined
                  ? {}
                  : { workEntryLastMessageAt: entry.lastMessageAt }),
                ...(entryOrder === undefined
                  ? {}
                  : { workEntryOrder: entryOrder }),
              }),
        });
      }
    }
    // Each Bot's list replaces only its own question routes.
    if (read < (routesFromRead.get(projectId) ?? 0))
      return { chats, workEntries };
    routesFromRead.set(projectId, read);
    questionEntries = new Map([
      ...[...questionEntries].filter(
        ([, scope]) => scope.projectId !== projectId,
      ),
      ...projectedQuestionEntries,
    ]);
    return { chats, workEntries };
  };

  const settleStoredQuestion = async (
    projectId: string,
    commandId: string,
    chatId: string,
    requestId: string,
    answers: RemoteControlAskUserQuestionAnswer[] | undefined,
  ): Promise<ShellCommandReceipt> => {
    const scope = questionEntries.get(questionKey(chatId, requestId));
    if (scope === undefined || scope.projectId !== projectId)
      return refused(commandId, QUESTION_GONE);
    const readQuestion = async (): Promise<WirePendingQuestion | undefined> => {
      const state = await readEntry(scope);
      if (
        !state.tabsFile.tabs.some((tab) => tab.id === chatId && isChatTab(tab))
      ) {
        return undefined;
      }
      return chatOwnedQuestions(state, chatId).find(
        (entry) => entry.requestId === requestId,
      );
    };
    const stored = await readQuestion();
    if (stored === undefined) return refused(commandId, QUESTION_GONE);
    if (stored.answeredAt !== undefined || stored.dismissedAt !== undefined) {
      return accepted(commandId);
    }
    try {
      const result = await chatCommand(
        scope,
        answers === undefined
          ? { type: 'chat.dismiss_question', chatId, questionId: requestId }
          : {
              type: 'chat.answer_question',
              chatId,
              questionId: requestId,
              answers,
            },
      );
      if (!isApplied(result.reply)) {
        return refused(result.commandId, result.reply.reason ?? QUESTION_GONE);
      }
      notify();
      return accepted(result.commandId);
    } catch (error) {
      // A dropped reply can follow a committed answer. Reconcile before
      // letting the composer present a retry.
      const current = await readQuestion().catch(() => undefined);
      if (
        current?.answeredAt !== undefined ||
        current?.dismissedAt !== undefined
      ) {
        notify();
        return accepted(commandId);
      }
      throw error;
    }
  };

  const settleQuestion = async (
    projectId: string,
    botId: string | undefined,
    chatId: string,
    requestId: string,
    answers?: RemoteControlAskUserQuestionAnswer[],
  ): Promise<ShellCommandReceipt> => {
    const on = surface;
    if (on === null) {
      return unsupported(
        answers === undefined
          ? 'appAdvisor.dismissQuestion'
          : 'appAdvisor.answerQuestion',
        ORCHESTRATOR_UNAVAILABLE,
      );
    }
    const commandId = randomId();
    const key = questionKey(chatId, requestId);
    const question = pending.get(key);
    if (question === undefined) {
      return settleStoredQuestion(
        projectId,
        commandId,
        chatId,
        requestId,
        answers,
      );
    }
    // A live question carries no project: an addressed Bot settles it only
    // while the Bot holds its chat. A caller that names no Bot keeps the
    // earlier behaviour.
    if (
      botId !== undefined &&
      (await findEntry(projectId, chatId, botId)) === null
    ) {
      return refused(commandId, QUESTION_GONE);
    }
    const first = answers?.[0];
    if (
      answers !== undefined &&
      (first === undefined || answers.length !== 1)
    ) {
      return refused(commandId, 'Answer the question before continuing.');
    }
    await on.invoke(C.appAdvisorToolResponse, isAnyReply, {
      requestId,
      originChatId: chatId,
      ...(first === undefined
        ? {
            ok: false,
            error: {
              code: 'cancelled',
              message: 'User dismissed the question.',
            },
          }
        : {
            ok: true,
            answer: {
              ...(first.questionId === undefined
                ? {}
                : { questionId: first.questionId }),
              question: first.question,
              selectedOptions: first.selectedOptions,
              ...(first.freeformText === undefined
                ? {}
                : { freeformText: first.freeformText }),
            },
          }),
    });
    if (pending.get(key) === question) {
      pending.delete(key);
      notify();
    }
    return accepted(commandId);
  };

  const commands: OrchestratorCommandHandlers = {
    'appAdvisor.send': async ({ payload }) => {
      const projectId = projectFor(payload.botId);
      if (projectId === null) {
        return unsupported('appAdvisor.send', OTHER_BOT_UNAVAILABLE);
      }
      if (surface === null) {
        return unsupported('appAdvisor.send', ORCHESTRATOR_UNAVAILABLE);
      }
      const fileReferences = deps.resolveReferences(payload.fileReferences);
      if (fileReferences === null) {
        return unsupported('appAdvisor.send', FILE_REFERENCE_UNKNOWN);
      }
      const commandId = randomId();
      let providerType: string | undefined;
      if (payload.model !== undefined) {
        const provider =
          payload.providerType ??
          (await deps.modelProvider(payload.model, projectId));
        if (provider === null) return refused(commandId, UNKNOWN_MODEL);
        providerType = provider;
      }
      let entryId: string | null = payload.workEntryId ?? null;
      let chatId = payload.chatId;
      if (chatId !== undefined && entryId === null) {
        entryId = await findEntry(projectId, chatId, payload.botId);
        if (entryId === null) return refused(commandId, CHAT_NOT_FOUND);
      }
      entryId ??= await createEntry(projectId, undefined);
      if (chatId === undefined) {
        // Portal's computer mints the tab; here the client does, first.
        const minted = randomId();
        const created = await chatCommand(
          { projectId, entryId },
          {
            type: 'chat.create_tab',
            tabId: minted,
          },
        );
        if (!isApplied(created.reply)) {
          return refused(
            created.commandId,
            created.reply.reason ?? CHAT_NOT_FOUND,
          );
        }
        chatId = created.reply.entityId ?? minted;
      }
      const userMessageId = payload.userMessageId ?? randomId();
      const result = await channels.invoke(
        C.chatSendMessage,
        isChatSendResult,
        {
          projectId,
          worktreeId: entryId,
          chatId,
          userMessageId,
          text: payload.text,
          ...(fileReferences === undefined ? {} : { fileReferences }),
          ...(payload.attachmentPaths === undefined ||
          payload.attachmentPaths.length === 0
            ? {}
            : { attachmentPaths: payload.attachmentPaths }),
          ...(payload.model === undefined ? {} : { model: payload.model }),
          ...(providerType === undefined ? {} : { providerType }),
          ...(payload.modelConfig === undefined
            ? {}
            : { modelConfig: payload.modelConfig }),
          ...(payload.pluginSelections === undefined
            ? {}
            : { pluginSelections: payload.pluginSelections }),
          ...(payload.inputMode === undefined
            ? {}
            : { inputMode: payload.inputMode }),
          // A custom Bot's project chip only; the Orchestrator's sends stay
          // as before (CAN-8412).
          ...(payload.contextProjectId === undefined ||
          isDefaultBotTarget(payload.botId)
            ? {}
            : { contextProjectId: payload.contextProjectId }),
        },
      );
      if (
        isRecord(result) &&
        result.refusedAuthDependencies !== undefined &&
        result.refusedAuthDependencies !== null
      ) {
        return refused(
          commandId,
          'Sign in to the required provider on your computer, then try again.',
        );
      }
      // Refused before anything was saved (CAN-6701); the host's sentence
      // names the organization and its gateway.
      if (
        isRecord(result) &&
        isRecord(result.refusedSend) &&
        typeof result.refusedSend.message === 'string'
      ) {
        return refused(commandId, result.refusedSend.message);
      }
      return accepted(commandId, { userMessageId }, chatId);
    },
    'appAdvisor.cancel': async ({ payload }) => {
      const projectId = projectFor(payload.botId);
      if (projectId === null) {
        return unsupported('appAdvisor.cancel', OTHER_BOT_UNAVAILABLE);
      }
      if (surface === null) {
        return unsupported('appAdvisor.cancel', ORCHESTRATOR_UNAVAILABLE);
      }
      const commandId = randomId();
      const entryId = await findEntry(projectId, payload.chatId, payload.botId);
      if (entryId === null) return refused(commandId, CHAT_NOT_FOUND);
      await channels.invoke(C.chatCancel, isAnyReply, {
        projectId,
        worktreeId: entryId,
        chatId: payload.chatId,
      });
      return accepted(commandId);
    },
    'appAdvisor.setModel': async ({ payload }) => {
      const projectId = projectFor(payload.botId);
      if (projectId === null) {
        return unsupported('appAdvisor.setModel', OTHER_BOT_UNAVAILABLE);
      }
      if (surface === null) {
        return unsupported('appAdvisor.setModel', ORCHESTRATOR_UNAVAILABLE);
      }
      const commandId = randomId();
      const entryId = await findEntry(projectId, payload.chatId, payload.botId);
      if (entryId === null) return refused(commandId, CHAT_NOT_FOUND);
      const providerType = await deps.modelProvider(payload.model, projectId);
      if (providerType === null) return refused(commandId, UNKNOWN_MODEL);
      const changed = await chatCommand(
        { projectId, entryId },
        {
          type: 'chat.set_model',
          tabId: payload.chatId,
          model: payload.model,
          providerType,
          ...(payload.executionHarness === undefined
            ? {}
            : { executionHarness: payload.executionHarness }),
        },
      );
      return isApplied(changed.reply)
        ? accepted(changed.commandId)
        : refused(
            changed.commandId,
            changed.reply.reason ??
              'The selected model is unavailable for this chat.',
          );
    },
    'appAdvisor.createTab': async ({ payload }) => {
      const projectId = projectFor(payload.botId);
      if (projectId === null) {
        return unsupported('appAdvisor.createTab', OTHER_BOT_UNAVAILABLE);
      }
      if (surface === null) {
        return unsupported('appAdvisor.createTab', ORCHESTRATOR_UNAVAILABLE);
      }
      const entryId =
        payload.workEntryId ??
        (await createEntry(projectId, payload.sidebarItemGroupId));
      const created = await chatCommand(
        { projectId, entryId },
        {
          type: 'chat.create_tab',
          tabId: payload.chatId,
        },
      );
      return isApplied(created.reply)
        ? accepted(created.commandId, { workEntryId: entryId })
        : refused(created.commandId, created.reply.reason ?? CHAT_NOT_FOUND);
    },
    'appAdvisor.answerQuestion': ({ payload }) => {
      const projectId = projectFor(payload.botId);
      if (projectId === null) {
        return unsupported('appAdvisor.answerQuestion', OTHER_BOT_UNAVAILABLE);
      }
      return settleQuestion(
        projectId,
        payload.botId,
        payload.chatId,
        payload.requestId,
        payload.answers,
      );
    },
    'appAdvisor.dismissQuestion': ({ payload }) => {
      const projectId = projectFor(payload.botId);
      if (projectId === null) {
        return unsupported('appAdvisor.dismissQuestion', OTHER_BOT_UNAVAILABLE);
      }
      return settleQuestion(
        projectId,
        payload.botId,
        payload.chatId,
        payload.requestId,
      );
    },
  };

  return { query, commands, subscribe };
}
