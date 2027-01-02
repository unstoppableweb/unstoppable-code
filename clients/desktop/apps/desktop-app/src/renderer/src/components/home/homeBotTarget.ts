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
import {
  resolvePromptOwner,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { BOT_FIRST_ONBOARDING_MARKER } from '../onboarding/first-run-marker';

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
      reportClientAppError(cause);
      if (read === latestRead) settleBotFirstOnboarding(last());
    });
}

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

export function refreshBotFirstOnboarding(): void {
  queueRead();
}

export interface HomeBotTarget {
  readonly target: BotTarget | null;
  readonly selected: boolean;
  readonly pending: boolean;
}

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

let botSendIds: {
  readonly draftGeneration: number;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly chatId: string;
  readonly userMessageId: string;
} | null = null;

useWorkspaceContextStore.subscribe((next, previous) => {
  if (next.accountEpoch !== previous.accountEpoch) botSendIds = null;
});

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
    const stamp = await resolvePromptOwner(accountEpoch);
    if (
      stamp === null &&
      useWorkspaceContextStore.getState().accountEpoch !== accountEpoch
    )
      return false;
    if (stamp === null) throw new Error('Workspace identity unavailable.');
    const state = await window.api.appAdvisor.openWindow({
      botId: APP_ADVISOR_BOT_ID,
      layout: 'docked',
      focus: true,
      focusComposer: true,
      quickPrompt: text,
      ...(stamp !== undefined && { promptOwner: stamp }),
      quickPromptChatId: ids.chatId,
      quickPromptUserMessageId: ids.userMessageId,
      ...(fileMentions.length > 0
        ? { quickPromptFileReferences: fileMentions }
        : {}),
    });
    if (useWorkspaceContextStore.getState().accountEpoch !== accountEpoch)
      return false;
    useAppAdvisorStore.getState().syncWindowState(state);
    botSendIds = null;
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
    if (useWorkspaceContextStore.getState().accountEpoch !== accountEpoch)
      return false;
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
    if (useWorkspaceContextStore.getState().accountEpoch === accountEpoch)
      useHomeComposerStore.setState({ isSending: false });
  }
}
