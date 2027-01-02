import { shareInstallActionLabel } from '@canopy/ui-app/sharing/share-install-copy';
import type { ReactNode } from 'react';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import { useChatStore } from '@/stores/chatStore';
import { isEditableChatTab } from '@/stores/chat/tab-utils';
import { worktreeKey } from '@/stores/chat/utils';
import { useGitHubStore } from '@/stores/githubStore';
import {
  toastStack,
  useToastStore,
  type ToastAction,
} from '@/stores/toastStore';
import {
  useNavigationStore,
  type NavigationPage,
} from '@/stores/navigationStore';

export interface ShareChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly tabId: string;
}

const SHARE_CHAT_PAGES: ReadonlySet<NavigationPage> = new Set(['main']);

export function activeChatTarget(
  pages: ReadonlySet<NavigationPage>,
): ShareChatTarget | null {
  const navigation = useNavigationStore.getState();
  if (
    !pages.has(navigation.activePage) ||
    navigation.settingsOpen ||
    navigation.remoteControlDialogOpen
  ) {
    return null;
  }
  const { selectedWorktree, worktreeChats } = useChatStore.getState();
  if (!selectedWorktree) return null;
  const chats = worktreeChats[worktreeKey(selectedWorktree)];
  if (!chats) return null;
  const activeTab = chats.tabs.find((tab) => tab.id === chats.activeTabId);
  if (!isEditableChatTab(activeTab)) return null;
  return {
    projectId: selectedWorktree.projectId,
    worktreeId: selectedWorktree.worktreeId,
    tabId: activeTab.id,
  };
}

export function captureShareChatTarget(): ShareChatTarget | null {
  const target = activeChatTarget(SHARE_CHAT_PAGES);
  if (target === null) return null;
  const visible = Array.from(
    document.querySelectorAll<HTMLElement>('[data-chat-composer-tab-id]'),
  ).some(
    (node): boolean =>
      node.dataset.chatComposerTabId === target.tabId &&
      node.getClientRects().length > 0 &&
      node.querySelector('[data-chat-textarea][contenteditable="true"]') !==
        null,
  );
  if (!visible) return null;
  return target;
}

export function isSameChatTarget(
  current: ShareChatTarget | null,
  target: ShareChatTarget,
): boolean {
  return (
    current !== null &&
    current.projectId === target.projectId &&
    current.worktreeId === target.worktreeId &&
    current.tabId === target.tabId
  );
}

function hasCurrentIdentity(target: ShareChatTarget): boolean {
  return isSameChatTarget(activeChatTarget(SHARE_CHAT_PAGES), target);
}

export function isShareChatTargetCurrent(target: ShareChatTarget): boolean {
  return isSameChatTarget(captureShareChatTarget(), target);
}

export function watchChatTarget(
  isCurrent: () => boolean,
  onInvalid: () => void,
): () => void {
  let active = true;
  const check = (): void => {
    if (!active || isCurrent()) return;
    stop();
    onInvalid();
  };
  const unsubscribeChat = useChatStore.subscribe(check);
  const unsubscribeNavigation = useNavigationStore.subscribe(check);
  function stop(): void {
    active = false;
    unsubscribeChat();
    unsubscribeNavigation();
  }
  return stop;
}

export function watchShareChatTarget(
  target: ShareChatTarget,
  onInvalid: () => void,
): () => void {
  return watchChatTarget(() => hasCurrentIdentity(target), onInvalid);
}

function skillInvocationText(skillName: string): string | null {
  return skillName === '' || /\s/.test(skillName) ? null : `/${skillName} `;
}

export type ShareChatInsertOutcome =
  | 'inserted'
  | 'stale'
  | 'unhandled'
  | 'invalid';

export function insertSkillInvocation(
  target: ShareChatTarget,
  skillName: string,
): ShareChatInsertOutcome {
  const text = skillInvocationText(skillName);
  if (text === null) return 'invalid';
  if (!isShareChatTargetCurrent(target)) return 'stale';
  let handled = false;
  const detail: InsertChatTextDetail = {
    text,
    targetTabId: target.tabId,
    markHandled: (): void => {
      handled = true;
    },
  };
  document.dispatchEvent(new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }));
  return handled ? 'inserted' : 'unhandled';
}

export function notifyUseInChatFailure(
  outcome: Exclude<ShareChatInsertOutcome, 'inserted'>,
): void {
  useGitHubStore
    .getState()
    .addToast(
      outcome === 'stale'
        ? 'That chat is no longer open. Type / in a chat to use the skill.'
        : 'Couldn’t add the skill to the chat. Type / in a chat to use it.',
      'warning',
      undefined,
      { forceInApp: true, suppressOsNotification: true },
    );
}

export interface UseInChatOffer {
  message: string;
  target: ShareChatTarget;
  stage: () => ShareChatInsertOutcome | Promise<ShareChatInsertOutcome>;
}

export interface ChatActionOffer<
  Outcome extends string,
  Succeeded extends Outcome,
> {
  message: string;
  label: ReactNode;
  busyLabel?: string;
  target: ShareChatTarget;
  watch: (target: ShareChatTarget, onInvalid: () => void) => () => void;
  stage: () => Outcome | Promise<Outcome>;
  succeeded: Succeeded;
  onFailure: (outcome: Exclude<Outcome, Succeeded>) => void;
}

function isFailure<Outcome extends string, Succeeded extends Outcome>(
  outcome: Outcome,
  succeeded: Succeeded,
): outcome is Exclude<Outcome, Succeeded> {
  return outcome !== succeeded;
}

export function offerChatAction<
  Outcome extends string,
  Succeeded extends Outcome,
>({
  message,
  label,
  busyLabel,
  target,
  watch,
  stage,
  succeeded,
  onFailure,
}: ChatActionOffer<Outcome, Succeeded>): void {
  let settled = false;
  let stopWatching = (): void => undefined;
  let stopReview = (): void => undefined;
  const settle = (): void => {
    settled = true;
    stopWatching();
    stopReview();
  };
  const action: ToastAction = {
    label,
    ...(busyLabel === undefined ? {} : { busyLabel }),
    onClick: async (): Promise<void> => {
      if (settled) return;
      settle();
      const outcome = await stage();
      if (isFailure(outcome, succeeded)) onFailure(outcome);
    },
  };
  const github = useGitHubStore.getState();
  github.addToast(
    message,
    'success',
    undefined,
    {
      action,
      keepUntilDismissed: true,
      forceInApp: true,
      suppressOsNotification: true,
    },
    settle,
  );
  const { notifications } = useToastStore.getState();
  const toastId = [...toastStack.getSnapshot(), ...notifications].find(
    (toast) => toast.meta?.action === action,
  )?.id;
  const invalidate = (): void => {
    if (settled) return;
    settle();
    if (toastId !== undefined) useToastStore.getState().dismissToast(toastId);
  };
  stopWatching = watch(target, invalidate);
  stopReview = useNavigationStore.subscribe((state): void => {
    if (state.pendingShareInstall !== undefined) invalidate();
  });
}

export function offerUseInChat({
  message,
  target,
  stage,
}: UseInChatOffer): void {
  offerChatAction({
    message,
    label: shareInstallActionLabel('skill', 'use-in-chat'),
    target,
    watch: watchShareChatTarget,
    stage,
    succeeded: 'inserted',
    onFailure: notifyUseInChatFailure,
  });
}
