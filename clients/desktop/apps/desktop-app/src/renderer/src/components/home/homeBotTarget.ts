import { useEffect } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/shallow';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import type { CanopyApi, FileReference } from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { useOrchestratorTarget } from '@canopy/ui-app/orchestrator';
import type { BotTarget } from '@canopy/ui-shared/components';
import { inlineFailure } from '@/lib/inline-app-error';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { BOT_FIRST_ONBOARDING_MARKER } from '../onboarding/first-run-marker';

/**
 * Whether this profile finished bot-first onboarding: the saved
 * `onboardingCompleted` list holds {@link BOT_FIRST_ONBOARDING_MARKER}.
 * Read once Home asks, and again on every preference broadcast and save, so
 * the marker the onboarding writes reaches a Home that is already mounted.
 * `read` turns true once the first read settles; a failed or unconfirmed
 * read settles it with the last answer.
 */
const useBotFirstOnboardingStore = create<{
  readonly done: boolean;
  readonly read: boolean;
}>(() => ({ done: false, read: false }));

function settleBotFirstOnboarding(done: boolean): void {
  const current = useBotFirstOnboardingStore.getState();
  if (current.done !== done || !current.read)
    useBotFirstOnboardingStore.setState({ done, read: true });
}

let following = false;
let latestRead = 0;
let readQueued = false;

/**
 * How long Home holds its composer for the first marker read. A read that
 * never answers then settles with the last answer, Chats by default.
 */
const FIRST_READ_HOLD_MS = 1_000;

function readBotFirstOnboarding(): void {
  const read = ++latestRead;
  const api: Partial<Pick<CanopyApi, 'loadPreferences'>> = window.api;
  const last = (): boolean => useBotFirstOnboardingStore.getState().done;
  if (!api.loadPreferences) {
    settleBotFirstOnboarding(last());
    return;
  }
  api
    .loadPreferences()
    .then((preferences) => {
      if (read !== latestRead) return;
      if (preferences.__preferencesUnconfirmed === true) {
        settleBotFirstOnboarding(last());
        return;
      }
      settleBotFirstOnboarding(
        Array.isArray(preferences.onboardingCompleted) &&
          preferences.onboardingCompleted.includes(BOT_FIRST_ONBOARDING_MARKER),
      );
    })
    .catch((cause: unknown) => {
      // Home keeps its last answer, Chats by default.
      reportClientAppError(cause);
      if (read === latestRead) settleBotFirstOnboarding(last());
    });
}

/** One read for a burst: a save arrives as a broadcast and a local event. */
function queueRead(): void {
  if (readQueued) return;
  readQueued = true;
  queueMicrotask(() => {
    readQueued = false;
    readBotFirstOnboarding();
  });
}

function followBotFirstOnboarding(): void {
  if (following) return;
  following = true;
  const api: Partial<
    Pick<CanopyApi, 'onPreferencesSynced' | 'onPreferencesChanged'>
  > = window.api;
  api.onPreferencesSynced?.(queueRead);
  api.onPreferencesChanged?.(queueRead);
  subscribePreferencesUpdated(queueRead);
  queueRead();
  setTimeout(() => {
    if (!useBotFirstOnboardingStore.getState().read)
      settleBotFirstOnboarding(false);
  }, FIRST_READ_HOLD_MS);
}

/**
 * Reads the bot-first onboarding marker again. For the onboarding that
 * writes it from this renderer, whose own save sends it no broadcast.
 */
export function refreshBotFirstOnboarding(): void {
  queueRead();
}

export interface HomeBotTarget {
  /** The Orchestrator as Home offers it; `null` while Bots is off. */
  readonly target: BotTarget | null;
  /** Home's sends go to the Orchestrator. */
  readonly selected: boolean;
  /**
   * The default could be the bot but the marker is not read yet: Home holds
   * its composer for that moment rather than show one target, then another.
   */
  readonly pending: boolean;
}

/**
 * Home's Orchestrator target (CAN-10441). Offered in chat mode while Bots is
 * on. Selected when the person chose it, or, before they choose anything,
 * for a profile that finished bot-first onboarding.
 */
export function useHomeBotTarget(): HomeBotTarget {
  useEffect(followBotFirstOnboarding, []);
  const target = useOrchestratorTarget();
  const { botFirst, read } = useBotFirstOnboardingStore(
    useShallow((state) => ({ botFirst: state.done, read: state.read })),
  );
  const { choice, chatMode } = useHomeComposerStore(
    useShallow((state) => ({
      choice: state.botTargetChoice,
      chatMode: state.mode === 'chat',
    })),
  );
  const offered = target !== null && chatMode;
  return {
    target: offered ? target : null,
    selected: offered && (choice === 'bot' || (choice === null && botFirst)),
    pending: offered && choice === null && !read,
  };
}

/**
 * The ids a draft's send to the bot uses, kept while that draft stays the
 * same, so a send retried after a failed answer names the same chat and
 * message rather than starting a second one.
 */
let botSendIds: {
  readonly draftGeneration: number;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly chatId: string;
  readonly userMessageId: string;
} | null = null;

function botSendIdsFor(
  draftGeneration: number,
  text: string,
  fileReferences: readonly FileReference[],
): { readonly chatId: string; readonly userMessageId: string } {
  if (
    botSendIds === null ||
    botSendIds.draftGeneration !== draftGeneration ||
    botSendIds.text !== text ||
    botSendIds.fileReferences !== fileReferences
  )
    botSendIds = {
      draftGeneration,
      text,
      fileReferences,
      chatId: globalThis.crypto.randomUUID(),
      userMessageId: globalThis.crypto.randomUUID(),
    };
  return botSendIds;
}

/**
 * Sends Home's draft to the Orchestrator through the quick prompt on its
 * window request, the route the app already uses to send to it without
 * typing: main opens the Orchestrator on a new chat beside its Primary chat
 * and sends the message there. On success the draft clears and the target
 * stays on the bot; on failure the draft stays and Home shows why.
 */
export async function sendHomeDraftToBot(): Promise<boolean> {
  const {
    text,
    fileReferences,
    attachments,
    cloudFiles,
    pendingAttachmentImportIds,
    scheduledSendDraft,
    draftGeneration,
    isSending,
  } = useHomeComposerStore.getState();
  if (isSending || text.trim().length === 0) return false;
  // Only text reaches the bot: anything else in the draft stays for Chats
  // or a project rather than being dropped by the send.
  if (
    attachments.length > 0 ||
    cloudFiles.length > 0 ||
    pendingAttachmentImportIds.length > 0 ||
    scheduledSendDraft !== null
  ) {
    useHomeComposerStore
      .getState()
      .setSendError(
        'To send files or schedule a message, choose Chats or a project.',
      );
    return false;
  }
  const accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
  // A mentioned file or folder is a path the bot can read; other mentions
  // (saved prompts, plugins) belong to the project Home would send to.
  const fileMentions = fileReferences.filter(
    (reference) =>
      reference.kind === undefined ||
      reference.kind === 'file' ||
      reference.kind === 'folder',
  );
  const ids = botSendIdsFor(draftGeneration, text, fileReferences);
  useHomeComposerStore.setState({ isSending: true });
  useHomeComposerStore.getState().setSendError(null);
  try {
    // Docked, as the Bot's sidebar row opens it: a page in this window.
    const state = await window.api.appAdvisor.openWindow({
      botId: APP_ADVISOR_BOT_ID,
      layout: 'docked',
      focus: true,
      focusComposer: true,
      quickPrompt: text,
      quickPromptChatId: ids.chatId,
      quickPromptUserMessageId: ids.userMessageId,
      ...(fileMentions.length > 0
        ? { quickPromptFileReferences: fileMentions }
        : {}),
    });
    useAppAdvisorStore.getState().syncWindowState(state);
    botSendIds = null;
    // Clear only the draft that was sent: not one edited meanwhile, nor one
    // that belongs to an account signed in since.
    const now = useHomeComposerStore.getState();
    if (
      now.draftGeneration === draftGeneration &&
      now.text === text &&
      now.fileReferences === fileReferences &&
      useWorkspaceContextStore.getState().accountEpoch === accountEpoch
    )
      now.clearSubmittedDraft();
    return true;
  } catch (error) {
    const appError = toAppError(resolveClientAppError(error));
    useHomeComposerStore
      .getState()
      .setSendError(
        appError
          ? inlineFailure(appError, 'Couldn’t send the message.')
          : 'Couldn’t send the message.',
      );
    return false;
  } finally {
    useHomeComposerStore.setState({ isSending: false });
  }
}
