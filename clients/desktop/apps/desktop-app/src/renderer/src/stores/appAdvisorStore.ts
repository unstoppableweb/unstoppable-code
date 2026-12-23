/**
 * App Advisor window/session store.
 *
 * After the Work Entries workspace rework this store owns ONLY:
 *  (a) popout window/session state (visibility mirror + legacy persisted
 *      bounds preference);
 *  (b) pending ask-user questions raised by the App Advisor tool runtime;
 *  (c) global App Advisor preference defaults consumed by existing entry
 *      points (quick prompts, automations, settings surfaces).
 *
 * Chat data lives EXCLUSIVELY in the standard chat store's entry-keyed
 * slices (`chatStore.worktreeChats['app-advisor/<entryId>']`) — there is no
 * tab/message mirroring or sentinel-slice hydration here anymore. The main
 * renderer aggregates nav status by listing Work Entries and loading each
 * entry's tab metadata ({@link AppAdvisorStore.hydrateForNavigation}).
 */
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

/**
 * Legacy-named persisted window bounds for the standalone App Advisor
 * BrowserWindow. The preference key is `appAdvisorDialogBounds`, retained
 * from the original floating-dialog implementation to avoid a preference
 * migration; today the value is the BrowserWindow bounds owned by the main
 * process. The renderer no longer reads or writes this from the panel — it
 * remains exported for hydration/test compatibility.
 */
export interface AppAdvisorDialogBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AppAdvisorPendingQuestion {
  requestId: string;
  question: AppAdvisorAskUserQuestion;
  /**
   * The App Advisor chat tab that asked, when main reports it; its composer
   * asks the question. Without one, any App Advisor composer may ask it.
   */
  chatId?: string;
  /**
   * The Bot that asked, when main reports it: only that Bot's composers ask
   * the question (CAN-9867). An Orchestrator card also names the Work Entry
   * that asked, and only that one's composers ask it (CAN-9517). While the
   * page can't show the Primary or a custom Bot (Bots off), the composers it
   * does show ask their questions. A card from a chat outside every Bot has
   * no scope.
   */
  scope?: AppAdvisorQuestionScope;
}

/**
 * The Bot a question came from, and for the Orchestrator also the Work
 * Entry: a custom Bot's card names its project alone (CAN-9867).
 */
export type AppAdvisorQuestionScope =
  | { readonly kind: 'bot'; readonly projectId: string }
  | {
      readonly kind: 'entry';
      readonly projectId: typeof APP_ADVISOR_PROJECT_ID;
      readonly worktreeId: string;
    };

/** The composer a pending question may be asked in. */
export interface AppAdvisorQuestionComposer {
  readonly projectId: string;
  readonly worktreeId: string | undefined;
  /** The chat tab this composer writes to. */
  readonly chatId: string | undefined;
  /** The chat tabs of this composer's Work Entry. */
  readonly entryTabIds: readonly string[];
  /**
   * Whether this Bot's page can show its Primary chat and the custom Bots.
   * The Orchestrator page leaves both once Bots is off (BOTS-20), though a
   * turn one of them started keeps running.
   */
  readonly primaryShown: boolean;
}

/** Whether the Bot or Work Entry a question names lets `composer` ask it. */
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

/**
 * The question a Bot composer asks: the one its chat asked, or, when there is
 * none, one whose chat is not among its Work Entry's tabs (or names none), so
 * a question is never out of sight. A question is never asked in another
 * Bot's composer (CAN-9867), nor an Orchestrator question in another Work
 * Entry's (CAN-9517), unless it came from a custom Bot or the Primary and the
 * page can't show those: then the composers it shows ask it, so it never
 * waits where no one can answer it.
 */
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
  /** Mount point in the main sidebar for the docked page's local controls. */
  dockActionsHost: HTMLDivElement | null;
  /**
   * Mirror of the main-process App Advisor BrowserWindow visibility, kept
   * in sync via {@link syncWindowState}. Both renderers read this from
   * `useNavigationStore.appAdvisorOpen`; the field on this store exists
   * for backwards compatibility with existing selectors.
   */
  open: boolean;
  /**
   * Mirror of the App Advisor window's layout: the early access floating
   * chat or the full window. Until the main process reports one, the layout
   * its page was made for (early access), else `full`.
   */
  layout: AppAdvisorWindowLayout;
  /** Mirror of the floating panel's size (CSS px at 100%). */
  floatingSize: AppAdvisorFloatingSize;
  /** Resizes the floating panel (early access). */
  setFloatingSize: (size: AppAdvisorFloatingSize) => void;
  /**
   * Mirror of the floating panel being minimized to its bubble in the main
   * window (early access).
   */
  minimized: boolean;
  bounds: AppAdvisorDialogBounds | null;
  pendingQuestions: AppAdvisorPendingQuestion[];
  appAdvisorModel: ChatModel;
  appAdvisorThinkingLevel: ThinkingLevel;
  appAdvisorPluginSelections: ChatTabPluginSelections;
  appAdvisorDefaultInterfaceMode: ChatInterfaceMode;
  /**
   * Cross-renderer App Advisor aggregation. Loads preferences, lists Work
   * Entries, and hydrates each entry's tab metadata. The main renderer uses
   * the read-only mirrors for Sidebar status; the authoritative App Advisor
   * renderer uses the same complete set to persist seen-entry unread clears.
   * Idempotent and safe to call repeatedly (`loadTabsForTarget` short-circuits
   * hydrated slices).
   */
  hydrateForNavigation: () => Promise<void>;
  /**
   * Apply a window-state broadcast from the main process. Updates the
   * local `open` mirror, `useNavigationStore.appAdvisorOpen`,
   * `useNavigationStore.appAdvisorFocused`, the App Advisor UI-state
   * slice, and clears unread on the seen Bot chat ({@link markSeenBotChatRead};
   * the chat-store helper's surface guard decides whether it is persisted).
   */
  syncWindowState: (state: AppAdvisorWindowState) => void;
  openDialog: () => void;
  /**
   * Opens the Orchestrator as a page in the main window, in the normal chat
   * layout (the docked placement). `request` selects what it opens on.
   */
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
    >,
  ) => void;
  /**
   * Opens a Bot in the one Bot renderer (BOTS-09): the Orchestrator page
   * when `docked`, otherwise the window as it is placed. A custom Bot opens
   * on its Primary chat, or on the chat or Task named here, which must be
   * the Bot's own (CAN-8614); main refuses one that is not available.
   */
  openBot: (
    botId: string,
    options: {
      readonly docked: boolean;
      /** A project the composer offers as a removable context chip. */
      readonly contextProjectId?: string;
      /** One of this Bot's chats to open instead of its Primary. */
      readonly chatId?: string;
      /** One of this Bot's Tasks to open instead of its Primary. */
      readonly workEntryId?: string;
      /**
       * Opens this Bot's settings, as the Bot page header's gear does
       * (CAN-7405); the window keeps the Bot it shows.
       */
      readonly openSettings?: boolean;
      /** With `openSettings`: the control to scroll to (CAN-10290). */
      readonly settingsFocus?: BotSettingsFocus;
    },
  ) => void;
  /** Turns the floating chat into the Orchestrator page in the main window. */
  expandDialog: () => void;
  closeDialog: () => void;
  /**
   * Closes the page only if main still has it docked (CAN-9059: Back).
   * Otherwise main changes nothing, so a floating panel or separate window
   * opened meanwhile stays open. Resolves main's outcome (CAN-9261): `closed`
   * when this request closed the docked page, `already_hidden` when main
   * says the page was already hidden, and `refused` for any other refusal,
   * a reply without an outcome, or a failed request.
   */
  closeDockedDialog: () => Promise<AppAdvisorDockOnlyCloseOutcome>;
  /** Minimizes the floating chat to its bubble in the main window. */
  minimizeDialog: () => void;
  toggleDialog: () => void;
  setBounds: (bounds: AppAdvisorDialogBounds) => void;
  askUserQuestion: (
    requestId: string,
    question: AppAdvisorAskUserQuestion,
    chatId?: string,
    /** Project of the asking Bot; the default Bot's when absent (BOTS-09). */
    originProjectId?: string,
    /** Work Entry of the asking chat (CAN-9517). */
    originWorktreeId?: string,
    /** Main's mark for a turn the person didn't start (CAN-10533). */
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
  /**
   * Returns the latest envelope after yielding a microtask so any
   * synchronous reporter updates from the same user gesture are applied
   * first. Exposed for callers (e.g., the pipeline-debug action handler)
   * that mutate UI state and then call `sendMessage` in the same tick.
   */
  readEnvelopeAfterFlush: () => Promise<AppAdvisorUiStateEnvelope>;
}

const pendingQuestionResolvers = new Map<
  string,
  Array<(answer: AppAdvisorAskUserAnswer | null) => void>
>();

const CACHED_QUESTION_ANSWER_LIMIT = 100;

/**
 * Cached ask-user responses keyed by `requestId`. When the App Advisor
 * renderer is re-asked the same question (e.g. a tool retried after a hide
 * cycle), the cached answer is re-emitted so the tool handler stays
 * idempotent without re-prompting the user.
 */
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

/**
 * Clears unread on every tab of the seen Bot chat (CAN-9868,
 * `bot-chat-seen.ts`): the selected entry of the Bot the open, on-screen page
 * shows, whatever has keyboard focus. Entries not on screen stay unread. A
 * Bot's Primary scope holds its Primary and the chats added beside it, so
 * only its chat on screen is read there: opening a Bot on its Primary leaves
 * the others unread (CAN-10248). A Bot chat's canonical unread clears only by
 * this read command, never by a new turn. The chat-store helper's
 * `__chatStoreSurface` guard decides whether the clear is durable: the Bot
 * renderer issues the canonical read command; the main renderer only updates
 * its in-memory mirror so the Sidebar amber treatment drops immediately.
 */
export function markSeenBotChatRead(): void {
  const seen = seenBotChat();
  if (seen === null) return;
  const chats = useChatStore.getState();
  if (seen.worktreeId !== BOT_PRIMARY_SCOPE_ID) {
    chats.markTargetRead(seen.projectId, seen.worktreeId, { allTabs: true });
    return;
  }
  const scope = chats.worktreeChats[`${seen.projectId}/${seen.worktreeId}`];
  // While the page moves onto one of its chats, that chat is what it shows.
  const tabId =
    botScopeLandingChatId(seen.projectId, scope) ??
    seenPrimaryScopeChatId(scope?.activeTabId);
  if (tabId !== null)
    chats.markTargetRead(seen.projectId, seen.worktreeId, { tabId });
}

/**
 * The layout before the main process reports one: early access gives App
 * Advisor's own page the layout it opens in, so its first frame is already
 * in it. Everywhere else, `full`.
 */
function initialAppAdvisorLayout(): AppAdvisorWindowLayout {
  const api =
    typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
  return api?.initialLayout ?? 'full';
}

/**
 * Tracks an open of a Bot alone (a Bot row's click) as opening; an open of a
 * chat, Task or settings is never ignored or shown as opening. Null means the
 * Bot is already opening and this open does nothing.
 */
function startBotOpening(botId: string | undefined): BotOpening | null {
  return botId === undefined ? UNTRACKED_BOT_OPENING : beginBotOpening(botId);
}

/**
 * Records a close of the docked page, or of one still opening, for
 * navigation history; a close of a floating panel or separate window leaves
 * the dock as it is.
 */
function closeRequest(
  state: Pick<AppAdvisorStore, 'open' | 'layout'>,
): (answer: AppAdvisorWindowState | null) => void {
  return isAppAdvisorDocked(state) ||
    useAppAdvisorDockIntentStore.getState().docked === true
    ? beginAppAdvisorDockRequest({ docked: false })
    : (): void => undefined;
}

/**
 * Hide-only close through main, then applies the state main reports. Do NOT
 * call `dismissAllQuestions()` here: pending questions, transcripts, and
 * sessions must survive a user-visible close because the BrowserWindow
 * remains alive in main. Resolves with the state main reported (after
 * applying it), or null when the request failed.
 */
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
  dockActionsHost: null,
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
      appAdvisorPluginSelections: normalizeAppAdvisorPluginSelections(
        prefs.appAdvisorPluginSelections,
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

      // Aggregate: list Work Entries and hydrate each entry's tab metadata
      // into the read-only mirror. No sentinel slice is involved.
      const listResponse = await window.api.workEntries.list({
        projectId: APP_ADVISOR_PROJECT_ID,
      });
      // A tab without a stored model is a new chat: it starts where every
      // new Bot chat does (the Default Bot model with Bots on).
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
    } catch {
      // Preference/entry loading is best-effort; nav-status derivation falls
      // back to "no App Advisor activity" until the next attempt.
    }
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
      // A state without `onScreen` (a remote window) falls back to focus.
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
    // An open, shown page reads its seen entry, focused or not (CAN-9868).
    markSeenBotChatRead();
  },
  openDialog: (): void => {
    void window.api.appAdvisor
      .openWindow({ focus: true, focusComposer: true })
      .then((state) => get().syncWindowState(state))
      .catch(() => undefined);
  },
  expandDialog: (): void => {
    // Open full window opens the Orchestrator page in the main window.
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
    const answered = closeRequest(get());
    void hideAppAdvisorWindow(undefined, (state) =>
      get().syncWindowState(state),
    ).then(answered);
  },
  closeDockedDialog: (): Promise<AppAdvisorDockOnlyCloseOutcome> => {
    const answered = closeRequest(get());
    return hideAppAdvisorWindow({ onlyIfDocked: true }, (state) =>
      get().syncWindowState(state),
    ).then((state) => {
      answered(state);
      return state?.dockOnlyClose ?? 'refused';
    });
  },
  minimizeDialog: (): void => {
    // Hide-only, like closeDialog; the main window then shows the bubble.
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
      .catch(() => {
        // Persisting bounds is best-effort.
      });
  },
  askUserQuestion: (
    requestId,
    question,
    chatId,
    originProjectId,
    originWorktreeId,
    presentation,
  ): Promise<AppAdvisorAskUserAnswer | null> => {
    // Re-asks for an already-answered requestId resolve immediately with
    // the cached answer so tool handlers stay idempotent across retries
    // and across hide/show cycles.
    if (cachedQuestionAnswers.has(requestId)) {
      return Promise.resolve(cachedQuestionAnswers.get(requestId) ?? null);
    }
    // The card shows in the asking chat. Bring it into view where that
    // doesn't take the person away from what they are doing (BOTS-09,
    // CAN-9517).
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
        // Idempotency: if a card is already mounted for this requestId,
        // don't append a duplicate.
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
    // Opening a Bot alone focuses its composer, as a bare open does.
    const opensBotOnly =
      request === undefined ||
      (request.workEntryId === undefined &&
        request.chatId === undefined &&
        request.newWorkEntry === undefined &&
        request.openSettings === undefined &&
        request.archivedOverview === undefined);
    // A Bot row's open shows the Bot as opening until its chat shows, and a
    // repeat click meanwhile does nothing (CAN-8917).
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
    };
    if (options.docked) {
      get().openDocked({ botId, ...context, ...selection });
      return;
    }
    // Opening the Bot alone focuses its composer, as a bare open does.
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

/**
 * The Bot whose chat asked: the Bot of the project main reports, or the
 * Orchestrator when it reports none (BOTS-09).
 */
function askingBotIdFor(originProjectId: string | undefined): string {
  return (
    (originProjectId === undefined
      ? null
      : botIdForProjectId(originProjectId)) ?? APP_ADVISOR_BOT_ID
  );
}

/**
 * The composers a question's card is kept to: an Orchestrator card to its
 * Work Entry, where it waits unopened (CAN-9517), and a custom Bot's to that
 * Bot (CAN-9867). Main names no project for a chat outside every Bot, so
 * that card has no scope.
 */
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

/**
 * The Bot chat this renderer shows on screen now: the active tab of the seen
 * Bot entry, or the chat its Primary scope is moving onto (CAN-10248).
 */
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

/**
 * Brings a question's card into view when `questionWindowOpen` says to
 * (CAN-9517, CAN-10675), from the Bot and chat that asked and what this
 * renderer shows now. The page counts as in view when it is docked in the
 * main window, or when its separate window has focus: a separate window
 * behind the main one would be raised over what the person is doing.
 */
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
  // `waits`: the card waits in its chat, whose row shows the question
  // waiting from the turn's open question pause (`chatAwaitsQuestion`).
  if (presentation === 'waits') return;
  void window.api.appAdvisor
    .openWindow(presentation)
    .then((opened) => get().syncWindowState(opened))
    .catch((error: unknown) => {
      reportClientAppError(error);
    });
}

/**
 * True while the Orchestrator page is docked in the main window, as main last
 * reported it. The floating panel and the separate window don't count.
 */
export function isAppAdvisorDocked(
  state: Pick<AppAdvisorStore, 'open' | 'layout'>,
): boolean {
  return state.open && state.layout === 'docked';
}

/**
 * CAN-9059: Back closes the docked Orchestrator page. The Back chord pressed
 * inside the docked page's own renderer always uses this rule; the main
 * window's Back inputs (`navigationHistoryStore.goBack`: the titlebar
 * button, the main window's chord and `navigation.go_back`) use it only
 * while history holds no step for the page (`backClosesDockedPage`), and
 * otherwise step history off it. Decided now from main's last
 * report: null when Back doesn't go to the dock; otherwise main's outcome
 * for the close (see `closeDockedDialog`). History is never touched here:
 * the main window's history reads the close as a step back.
 * The close is dock-only: if main no longer has the page docked when the
 * request lands, main does nothing and says why: `already_hidden` (a second
 * Back on stale state) or `refused` (a floating panel or window opened
 * meanwhile, CAN-9261). Key and click callers claim the gesture from the
 * decision; `navigation.go_back` awaits the outcome.
 */
export function closeDockedAppAdvisorForBack(): Promise<AppAdvisorDockOnlyCloseOutcome> | null {
  const advisor = useAppAdvisorStore.getState();
  if (!isAppAdvisorDocked(advisor)) return null;
  return advisor.closeDockedDialog();
}
