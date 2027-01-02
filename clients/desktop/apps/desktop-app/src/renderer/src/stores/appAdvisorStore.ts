import { reuseEqualValue } from '@canopy/app-state';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import {
  APP_ADVISOR_FLOATING_DEFAULT_SIZE,
  APP_ADVISOR_PROJECT_ID,
  DEFAULT_APP_ADVISOR_MODEL,
  type AppAdvisorFloatingSize,
  type AppAdvisorAskUserAnswer,
  type AppAdvisorAskUserQuestion,
  type AppAdvisorUiStateEnvelope,
  type AppAdvisorWindowCloseOptions,
  type AppAdvisorDockOnlyCloseOutcome,
  type AppAdvisorWindowCloseResult,
  type AppAdvisorWindowLayout,
  type AppAdvisorWindowOpenRequest,
  type AppAdvisorWindowState,
  type BotSettingsFocus,
  type ChatInterfaceMode,
  type ChatModel,
  type ChatTabPluginSelections,
  type PreferencesData,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { activeBotProjectId } from '@/lib/bots/active-bot';
import { useChatStore } from '@/stores/chatStore';
import { questionWindowOpen } from '@/lib/bots/question-window-open';
import { hasComposerDraft } from '@/lib/release-highlights/composer-activity';
import {
  botScopeLandingChatId,
  seenBotChat,
  seenPrimaryScopeChatId,
} from '@/lib/bots/bot-chat-seen';
import { configuredBotStartSelection } from '@/stores/chat/defaults';
import {
  leaveFirstJobOpening,
  useFirstJobOpeningStore,
} from '@/stores/firstJobOpeningStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  beginAppAdvisorDockRequest,
  useAppAdvisorDockIntentStore,
} from '@/stores/appAdvisorDockIntent';
import {
  applyBotOpeningWindowState,
  beginBotOpening,
  type BotOpening,
  UNTRACKED_BOT_OPENING,
} from '@/stores/botOpeningStore';
import { getEffectiveClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import { normalizeAppAdvisorPluginSelections } from '@/lib/appAdvisorPluginSelections';

export interface AppAdvisorDialogBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AppAdvisorPendingQuestion {
  requestId: string;
  question: AppAdvisorAskUserQuestion;
  chatId?: string;
  scope?: AppAdvisorQuestionScope;
}

export type AppAdvisorQuestionScope =
  | { readonly kind: 'bot'; readonly projectId: string }
  | {
      readonly kind: 'entry';
      readonly projectId: typeof APP_ADVISOR_PROJECT_ID;
      readonly worktreeId: string;
    };

export interface AppAdvisorQuestionComposer {
  readonly projectId: string;
  readonly worktreeId: string | undefined;
  readonly chatId: string | undefined;
  readonly entryTabIds: readonly string[];
  readonly primaryShown: boolean;
}

function questionScopeAllows(
  scope: AppAdvisorPendingQuestion['scope'],
  composer: AppAdvisorQuestionComposer,
): boolean {
  if (scope === undefined) return true;
  if (scope.kind === 'bot') {
    return scope.projectId === composer.projectId || !composer.primaryShown;
  }
  return (
    scope.projectId === composer.projectId &&
    (scope.worktreeId === composer.worktreeId ||
      (scope.worktreeId === BOT_PRIMARY_SCOPE_ID && !composer.primaryShown))
  );
}

export function pendingQuestionForComposer(
  pendingQuestions: readonly AppAdvisorPendingQuestion[],
  composer: AppAdvisorQuestionComposer,
): AppAdvisorPendingQuestion | undefined {
  const allowed = pendingQuestions.filter((entry) =>
    questionScopeAllows(entry.scope, composer),
  );
  return (
    allowed.find(
      (entry) => entry.chatId !== undefined && entry.chatId === composer.chatId,
    ) ??
    allowed.find(
      (entry) =>
        entry.chatId === undefined ||
        !composer.entryTabIds.includes(entry.chatId),
    )
  );
}

export interface AppAdvisorStore {
  open: boolean;
  layout: AppAdvisorWindowLayout;
  floatingSize: AppAdvisorFloatingSize;
  setFloatingSize: (size: AppAdvisorFloatingSize) => void;
  minimized: boolean;
  bounds: AppAdvisorDialogBounds | null;
  pendingQuestions: AppAdvisorPendingQuestion[];
  appAdvisorModel: ChatModel;
  appAdvisorThinkingLevel: ThinkingLevel;
  appAdvisorPluginSelections: ChatTabPluginSelections;
  appAdvisorDefaultInterfaceMode: ChatInterfaceMode;
  hydrateForNavigation: () => Promise<void>;
  syncWindowState: (state: AppAdvisorWindowState) => void;
  openDialog: () => void;
  openDocked: (
    request?: Pick<
      AppAdvisorWindowOpenRequest,
      | 'botId'
      | 'contextProjectId'
      | 'chatId'
      | 'workEntryId'
      | 'newWorkEntry'
      | 'openSettings'
      | 'settingsFocus'
      | 'archivedOverview'
      | 'forBotWork'
    >,
  ) => void;
  openBot: (
    botId: string,
    options: {
      readonly docked: boolean;
      readonly contextProjectId?: string;
      readonly chatId?: string;
      readonly workEntryId?: string;
      readonly openSettings?: boolean;
      readonly settingsFocus?: BotSettingsFocus;
      readonly forBotWork?: boolean;
    },
  ) => void;
  expandDialog: () => void;
  closeDialog: () => void;
  closeDockedDialog: () => Promise<AppAdvisorDockOnlyCloseOutcome>;
  minimizeDialog: () => void;
  toggleDialog: () => void;
  setBounds: (bounds: AppAdvisorDialogBounds) => void;
  askUserQuestion: (
    requestId: string,
    question: AppAdvisorAskUserQuestion,
    chatId?: string,
    originProjectId?: string,
    originWorktreeId?: string,
    presentation?: 'background',
  ) => Promise<AppAdvisorAskUserAnswer | null>;
  answerQuestion: (requestId: string, answer: AppAdvisorAskUserAnswer) => void;
  dismissQuestion: (requestId: string) => void;
  dismissAllQuestions: () => void;
  applyPreferences: (
    prefs: Pick<
      PreferencesData,
      | 'appAdvisorModel'
      | 'appAdvisorThinkingLevel'
      | 'appAdvisorPluginSelections'
      | 'defaultAppAdvisorInterfaceMode'
    >,
  ) => void;
  readEnvelopeAfterFlush: () => Promise<AppAdvisorUiStateEnvelope>;
}

const pendingQuestionResolvers = new Map<
  string,
  Array<(answer: AppAdvisorAskUserAnswer | null) => void>
>();

const CACHED_QUESTION_ANSWER_LIMIT = 100;

const cachedQuestionAnswers = new Map<string, AppAdvisorAskUserAnswer | null>();

function rememberCachedQuestionAnswer(
  requestId: string,
  answer: AppAdvisorAskUserAnswer | null,
): void {
  if (cachedQuestionAnswers.has(requestId)) {
    cachedQuestionAnswers.delete(requestId);
  }
  cachedQuestionAnswers.set(requestId, answer);
  if (cachedQuestionAnswers.size > CACHED_QUESTION_ANSWER_LIMIT) {
    const firstKey = cachedQuestionAnswers.keys().next().value;
    if (firstKey !== undefined) {
      cachedQuestionAnswers.delete(firstKey);
    }
  }
}

export function markSeenBotChatRead(): void {
  const seen = seenBotChat();
  if (seen === null) return;
  const chats = useChatStore.getState();
  if (seen.worktreeId !== BOT_PRIMARY_SCOPE_ID) {
    chats.markTargetRead(seen.projectId, seen.worktreeId, { allTabs: true });
    return;
  }
  const scope = chats.worktreeChats[`${seen.projectId}/${seen.worktreeId}`];
  const tabId =
    botScopeLandingChatId(seen.projectId, scope) ??
    seenPrimaryScopeChatId(scope?.activeTabId);
  if (tabId !== null)
    chats.markTargetRead(seen.projectId, seen.worktreeId, { tabId });
}

function initialAppAdvisorLayout(): AppAdvisorWindowLayout {
  const api =
    typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
  return api?.initialLayout ?? 'full';
}

function startBotOpening(botId: string | undefined): BotOpening | null {
  return botId === undefined ? UNTRACKED_BOT_OPENING : beginBotOpening(botId);
}

function closeRequest(
  state: Pick<AppAdvisorStore, 'open' | 'layout'>,
): (answer: AppAdvisorWindowState | null) => void {
  return isAppAdvisorDocked(state) ||
    useAppAdvisorDockIntentStore.getState().docked === true
    ? beginAppAdvisorDockRequest({ docked: false })
    : (): void => undefined;
}

function hideAppAdvisorWindow(
  options: AppAdvisorWindowCloseOptions | undefined,
  sync: (state: AppAdvisorWindowState) => void,
): Promise<AppAdvisorWindowCloseResult | null> {
  return window.api.appAdvisor
    .closeWindow(options)
    .then((state) => {
      sync(state);
      return state;
    })
    .catch(() => null);
}

export const useAppAdvisorStore = create<AppAdvisorStore>((set, get) => ({
  open: false,
  layout: initialAppAdvisorLayout(),
  floatingSize: APP_ADVISOR_FLOATING_DEFAULT_SIZE,
  minimized: false,
  bounds: null,
  pendingQuestions: [],
  appAdvisorModel: DEFAULT_APP_ADVISOR_MODEL,
  appAdvisorThinkingLevel: 'high',
  appAdvisorPluginSelections: normalizeAppAdvisorPluginSelections(undefined),
  appAdvisorDefaultInterfaceMode: 'canopy',
  applyPreferences: (prefs): void => {
    set({
      appAdvisorModel: prefs.appAdvisorModel,
      appAdvisorThinkingLevel: prefs.appAdvisorThinkingLevel,
      appAdvisorPluginSelections: reuseEqualValue(
        get().appAdvisorPluginSelections,
        normalizeAppAdvisorPluginSelections(prefs.appAdvisorPluginSelections),
      ),
      appAdvisorDefaultInterfaceMode:
        prefs.defaultAppAdvisorInterfaceMode ?? 'canopy',
    });
  },
  hydrateForNavigation: async (): Promise<void> => {
    try {
      const prefs = await window.api.loadPreferences();
      const appAdvisorModel =
        prefs.appAdvisorModel ?? DEFAULT_APP_ADVISOR_MODEL;
      const appAdvisorThinkingLevel = prefs.appAdvisorThinkingLevel ?? 'high';
      const appAdvisorPluginSelections = normalizeAppAdvisorPluginSelections(
        prefs.appAdvisorPluginSelections,
      );
      const appAdvisorDefaultInterfaceMode =
        prefs.defaultAppAdvisorInterfaceMode ?? 'canopy';
      const effectiveAppAdvisorInterfaceMode =
        getEffectiveClaudeChatInterfaceMode(appAdvisorDefaultInterfaceMode);
      get().applyPreferences({
        appAdvisorModel,
        appAdvisorThinkingLevel,
        appAdvisorPluginSelections,
        defaultAppAdvisorInterfaceMode: appAdvisorDefaultInterfaceMode,
      });

      const listResponse = await window.api.workEntries.list({
        projectId: APP_ADVISOR_PROJECT_ID,
      });
      const newChatStart = configuredBotStartSelection(prefs);
      await Promise.all(
        listResponse.entries.map((entry) =>
          useChatStore
            .getState()
            .loadTabsForTarget(APP_ADVISOR_PROJECT_ID, entry.id, {
              model: newChatStart.model,
              thinkingLevel: newChatStart.thinkingLevel,
              pluginSelections: appAdvisorPluginSelections,
              defaultChatInterfaceMode: effectiveAppAdvisorInterfaceMode,
            })
            .catch(() => undefined),
        ),
      );
      markSeenBotChatRead();
    } catch {}
  },
  syncWindowState: (state): void => {
    applyBotOpeningWindowState(state);
    const layout = state.layout ?? 'full';
    set({
      open: state.open,
      layout,
      floatingSize: state.floatingSize ?? APP_ADVISOR_FLOATING_DEFAULT_SIZE,
      minimized: state.minimized === true,
    });
    const mainWindowOpen = state.mainWindowOpen !== false;
    useNavigationStore.setState((nav) => ({
      appAdvisorOpen: state.open,
      appAdvisorFocused: state.open && state.focused,
      appAdvisorOnScreen: state.open && (state.onScreen ?? state.focused),
      appAdvisorMainWindowOpen: mainWindowOpen,
      appAdvisorLayout: layout,
      appAdvisorMainWindowDownCount: mainWindowOpen
        ? nav.appAdvisorMainWindowDownCount
        : nav.appAdvisorMainWindowDownCount + 1,
    }));
    useCurrentUiStateStore
      .getState()
      .updateSlice('appAdvisor.dialogOpen', state.open);
    useCurrentUiStateStore
      .getState()
      .updateSlice('appAdvisor.dialogLayout', layout);
    markSeenBotChatRead();
  },
  openDialog: (): void => {
    void window.api.appAdvisor
      .openWindow({ focus: true, focusComposer: true })
      .then((state) => get().syncWindowState(state))
      .catch(() => undefined);
  },
  expandDialog: (): void => {
    const answered = beginAppAdvisorDockRequest({ docked: true });
    void window.api.appAdvisor
      .openWindow({ layout: 'docked', focus: true })
      .then((state) => {
        get().syncWindowState(state);
        answered(state);
      })
      .catch(() => answered(null));
  },
  closeDialog: (): void => {
    leaveFirstJobOpening();
    const answered = closeRequest(get());
    void hideAppAdvisorWindow(undefined, (state) =>
      get().syncWindowState(state),
    ).then(answered);
  },
  closeDockedDialog: (): Promise<AppAdvisorDockOnlyCloseOutcome> => {
    leaveFirstJobOpening();
    const answered = closeRequest(get());
    return hideAppAdvisorWindow({ onlyIfDocked: true }, (state) =>
      get().syncWindowState(state),
    ).then((state) => {
      answered(state);
      return state?.dockOnlyClose ?? 'refused';
    });
  },
  minimizeDialog: (): void => {
    void window.api.appAdvisor
      .closeWindow({ minimize: true })
      .then((state) => get().syncWindowState(state))
      .catch(() => undefined);
  },
  setFloatingSize: (size): void => {
    void window.api.appAdvisor
      .setFloatingSize(size)
      .then((state) => get().syncWindowState(state))
      .catch(() => undefined);
  },
  toggleDialog: (): void => {
    void window.api.appAdvisor
      .toggleWindow({ focus: true })
      .then((state) => get().syncWindowState(state))
      .catch(() => undefined);
  },
  setBounds: (bounds): void => {
    set({ bounds });
    void window.api
      .savePreferences({ appAdvisorDialogBounds: bounds })
      .catch(() => {});
  },
  askUserQuestion: (
    requestId,
    question,
    chatId,
    originProjectId,
    originWorktreeId,
    presentation,
  ): Promise<AppAdvisorAskUserAnswer | null> => {
    if (cachedQuestionAnswers.has(requestId)) {
      return Promise.resolve(cachedQuestionAnswers.get(requestId) ?? null);
    }
    openQuestionCard(
      askingBotIdFor(originProjectId),
      chatId,
      presentation === 'background',
      get,
    );
    return new Promise((resolve) => {
      const existingResolvers = pendingQuestionResolvers.get(requestId);
      if (existingResolvers) {
        existingResolvers.push(resolve);
        return;
      }
      pendingQuestionResolvers.set(requestId, [resolve]);
      set((s) => {
        const exists = s.pendingQuestions.some(
          (entry) => entry.requestId === requestId,
        );
        if (exists) return {};
        return {
          pendingQuestions: [
            ...s.pendingQuestions,
            {
              requestId,
              question,
              ...(chatId ? { chatId } : {}),
              ...questionScope(originProjectId, originWorktreeId),
            },
          ],
        };
      });
    });
  },
  answerQuestion: (requestId, answer): void => {
    const resolvers = pendingQuestionResolvers.get(requestId) ?? [];
    pendingQuestionResolvers.delete(requestId);
    rememberCachedQuestionAnswer(requestId, answer);
    set((s) => ({
      pendingQuestions: s.pendingQuestions.filter(
        (entry) => entry.requestId !== requestId,
      ),
    }));
    for (const resolve of resolvers) {
      resolve(answer);
    }
  },
  dismissQuestion: (requestId): void => {
    const resolvers = pendingQuestionResolvers.get(requestId) ?? [];
    pendingQuestionResolvers.delete(requestId);
    rememberCachedQuestionAnswer(requestId, null);
    set((s) => ({
      pendingQuestions: s.pendingQuestions.filter(
        (entry) => entry.requestId !== requestId,
      ),
    }));
    for (const resolve of resolvers) {
      resolve(null);
    }
  },
  dismissAllQuestions: (): void => {
    for (const requestId of Array.from(pendingQuestionResolvers.keys())) {
      rememberCachedQuestionAnswer(requestId, null);
    }
    for (const resolvers of Array.from(pendingQuestionResolvers.values())) {
      for (const resolve of resolvers) {
        resolve(null);
      }
    }
    pendingQuestionResolvers.clear();
    set({ pendingQuestions: [] });
  },
  readEnvelopeAfterFlush: async (): Promise<AppAdvisorUiStateEnvelope> => {
    await Promise.resolve();
    return useCurrentUiStateStore.getState().getEnvelope();
  },
  openDocked: (request): void => {
    leaveFirstJobOpening();
    const opensBotOnly =
      request === undefined ||
      (request.workEntryId === undefined &&
        request.chatId === undefined &&
        request.newWorkEntry === undefined &&
        request.openSettings === undefined &&
        request.archivedOverview === undefined);
    const opening = startBotOpening(opensBotOnly ? request?.botId : undefined);
    if (opening === null) return;
    const answered = beginAppAdvisorDockRequest({
      docked: true,
      ...(request?.botId === undefined ? {} : { botId: request.botId }),
    });
    void window.api.appAdvisor
      .openWindow({
        ...request,
        layout: 'docked',
        focus: true,
        focusComposer: opensBotOnly,
      })
      .then((state) => {
        get().syncWindowState(state);
        opening.settled(state);
        answered(state);
      })
      .catch((error: unknown) => {
        opening.failed();
        answered(null);
        reportClientAppError(error);
      });
  },
  openBot: (botId, options): void => {
    const context =
      options.contextProjectId === undefined
        ? {}
        : { contextProjectId: options.contextProjectId };
    const selection = {
      ...(options.chatId === undefined ? {} : { chatId: options.chatId }),
      ...(options.workEntryId === undefined
        ? {}
        : { workEntryId: options.workEntryId }),
      ...(options.openSettings === true ? { openSettings: true } : {}),
      ...(options.openSettings === true && options.settingsFocus !== undefined
        ? { settingsFocus: options.settingsFocus }
        : {}),
      ...(options.forBotWork === true ? { forBotWork: true } : {}),
    };
    if (options.docked) {
      get().openDocked({ botId, ...context, ...selection });
      return;
    }
    const opensBotOnly =
      options.chatId === undefined &&
      options.workEntryId === undefined &&
      options.openSettings !== true;
    const opening = startBotOpening(opensBotOnly ? botId : undefined);
    if (opening === null) return;
    void window.api.appAdvisor
      .openWindow({
        botId,
        ...context,
        ...selection,
        focus: true,
        focusComposer: opensBotOnly,
      })
      .then((state) => {
        get().syncWindowState(state);
        opening.settled(state);
      })
      .catch((error: unknown) => {
        opening.failed();
        reportClientAppError(error);
      });
  },
}));

function askingBotIdFor(originProjectId: string | undefined): string {
  return (
    (originProjectId === undefined
      ? null
      : botIdForProjectId(originProjectId)) ?? APP_ADVISOR_BOT_ID
  );
}

function questionScope(
  originProjectId: string | undefined,
  originWorktreeId: string | undefined,
): Pick<AppAdvisorPendingQuestion, 'scope'> {
  if (originProjectId === undefined) return {};
  if (originProjectId !== APP_ADVISOR_PROJECT_ID) {
    return { scope: { kind: 'bot', projectId: originProjectId } };
  }
  return originWorktreeId === undefined
    ? {}
    : {
        scope: {
          kind: 'entry',
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: originWorktreeId,
        },
      };
}

function shownBotChatId(): string | undefined {
  const seen = seenBotChat();
  if (seen === null) return undefined;
  const scope =
    useChatStore.getState().worktreeChats[
      `${seen.projectId}/${seen.worktreeId}`
    ];
  if (seen.worktreeId !== BOT_PRIMARY_SCOPE_ID) return scope?.activeTabId;
  return (
    botScopeLandingChatId(seen.projectId, scope) ??
    seenPrimaryScopeChatId(scope?.activeTabId) ??
    undefined
  );
}

function openQuestionCard(
  askingBotId: string,
  askingChatId: string | undefined,
  background: boolean,
  get: () => AppAdvisorStore,
): void {
  const { open, layout } = get();
  const presentation = questionWindowOpen({
    askingBotId,
    askingChatId,
    background,
    onScreen:
      open &&
      (layout === 'docked' || (layout === 'full' && document.hasFocus())),
    shownBotId: botIdForProjectId(activeBotProjectId()) ?? APP_ADVISOR_BOT_ID,
    shownChatId: shownBotChatId(),
    composerHasDraft: hasComposerDraft(document),
  });
  if (presentation === 'waits') return;
  void window.api.appAdvisor
    .openWindow(presentation)
    .then((opened) => get().syncWindowState(opened))
    .catch((error: unknown) => {
      reportClientAppError(error);
    });
}

export function isAppAdvisorDocked(
  state: Pick<AppAdvisorStore, 'open' | 'layout'>,
): boolean {
  return state.open && state.layout === 'docked';
}

export function leaveFirstJobPage(): void {
  if (useFirstJobOpeningStore.getState().opening === null) return;
  const advisor = useAppAdvisorStore.getState();
  if (
    isAppAdvisorDocked(advisor) ||
    useAppAdvisorDockIntentStore.getState().docked === true
  )
    advisor.closeDialog();
  else leaveFirstJobOpening();
}

export function leaveFirstJobPageForBack(): boolean {
  if (
    useFirstJobOpeningStore.getState().opening === null ||
    isAppAdvisorDocked(useAppAdvisorStore.getState())
  )
    return false;
  leaveFirstJobPage();
  return true;
}

export function closeDockedAppAdvisorForBack(): Promise<AppAdvisorDockOnlyCloseOutcome> | null {
  const advisor = useAppAdvisorStore.getState();
  if (!isAppAdvisorDocked(advisor)) return null;
  return advisor.closeDockedDialog();
}
