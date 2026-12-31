import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  SHARE_INSTALL_TURNING_ON_LABEL,
  shareInstallTurnOnInChatFailureCopy,
} from '@canopy/ui-app/sharing/share-install-copy';
import { unionPluginSelections } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  CHAT_PLUGINS_BUSY_MESSAGE,
  editChatPlugins,
} from '@/lib/chatPluginEditing';
import { getChatTabLabel } from '@/lib/chatTabLabel';
import { navigateToWorktreeChat, useChatStore } from '@/stores/chatStore';
import type { ChatTab } from '@/stores/chat/types';
import { worktreeKey } from '@/stores/chat/utils';
import { useGitHubStore } from '@/stores/githubStore';
import {
  useNavigationStore,
  type NavigationPage,
} from '@/stores/navigationStore';
import {
  activeChatTarget,
  isSameChatTarget,
  offerChatAction,
  watchChatTarget,
  type ShareChatTarget,
} from './shareChatTarget';
import { renderTurnOnInChatLabel } from './TurnOnInChatLabel';

const PLUGIN_CHAT_PAGES: ReadonlySet<NavigationPage> = new Set([
  'main',
  'plugins',
]);

export function capturePluginChatTarget(): ShareChatTarget | null {
  return activeChatTarget(PLUGIN_CHAT_PAGES);
}

export function isPluginChatTargetCurrent(target: ShareChatTarget): boolean {
  return isSameChatTarget(activeChatTarget(PLUGIN_CHAT_PAGES), target);
}

export function watchPluginChatTarget(
  target: ShareChatTarget,
  onInvalid: () => void,
): () => void {
  return watchChatTarget(() => isPluginChatTargetCurrent(target), onInvalid);
}

function pluginChatTargetTab(target: ShareChatTarget): ChatTab | undefined {
  return useChatStore
    .getState()
    .worktreeChats[worktreeKey(target)]?.tabs.find(
      (tab) => tab.id === target.tabId,
    );
}

export function pluginChatTabTitle(tab: ChatTab | undefined): string {
  if (tab === undefined) return '';
  const label = getChatTabLabel(tab);
  return label === tab.id ? '' : label;
}

export function pluginChatTargetTitle(target: ShareChatTarget): string {
  return pluginChatTabTitle(pluginChatTargetTab(target));
}

export type PluginChatEnableOutcome = 'enabled' | 'stale' | 'busy' | 'failed';

export async function enablePluginInChat(
  target: ShareChatTarget,
  plugin: { readonly marketplaceId: string; readonly pluginName: string },
): Promise<PluginChatEnableOutcome> {
  if (!isPluginChatTargetCurrent(target)) return 'stale';
  const tab = pluginChatTargetTab(target);
  if (tab === undefined) return 'stale';
  if (
    tab.readOnly ||
    tab.pendingInitialCreation ||
    tab.status === 'streaming'
  ) {
    return 'busy';
  }
  const added = {
    ...normalizePluginSelections(undefined),
    pluginRefs: [
      { marketplaceId: plugin.marketplaceId, pluginName: plugin.pluginName },
    ],
  };
  try {
    await editChatPlugins(
      useChatStore.getState,
      {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.tabId,
      },
      (current) => unionPluginSelections(current, added),
    );
  } catch (error) {
    if (error instanceof Error && error.message === CHAT_PLUGINS_BUSY_MESSAGE) {
      return 'busy';
    }
    reportClientAppError(error);
    return 'failed';
  }
  return 'enabled';
}

export function notifyTurnOnInChatFailure(
  outcome: Exclude<PluginChatEnableOutcome, 'enabled'>,
): void {
  useGitHubStore
    .getState()
    .addToast(
      shareInstallTurnOnInChatFailureCopy(outcome),
      'warning',
      undefined,
      {
        forceInApp: true,
        suppressOsNotification: true,
      },
    );
}

const FOCUS_ATTEMPTS = 120;

function requestTargetComposerFocus(tabId: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    requestAnimationFrame(() => {
      let handled = false;
      document.dispatchEvent(
        new CustomEvent('canopy:focus-chat-input', {
          detail: {
            targetTabId: tabId,
            markHandled: (): void => {
              handled = true;
            },
          },
        }),
      );
      resolve(handled);
    });
  });
}

export async function returnToPluginChat(
  target: ShareChatTarget,
): Promise<void> {
  try {
    if (!isPluginChatTargetCurrent(target)) return;
    const isCurrent = (): boolean => isPluginChatTargetCurrent(target);
    await navigateToWorktreeChat(
      {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.tabId,
      },
      isCurrent,
    );
    for (let attempt = 0; attempt < FOCUS_ATTEMPTS; attempt += 1) {
      if (useNavigationStore.getState().activePage !== 'main' || !isCurrent()) {
        return;
      }
      if (await requestTargetComposerFocus(target.tabId)) return;
    }
  } catch (error) {
    reportClientAppError(error);
  }
}

export interface TurnOnInChatOffer {
  message: string;
  target: ShareChatTarget;
  title: string;
  stage: () => Promise<PluginChatEnableOutcome>;
}

export function offerTurnOnInChat({
  message,
  target,
  title,
  stage,
}: TurnOnInChatOffer): void {
  offerChatAction({
    message,
    label: renderTurnOnInChatLabel(title),
    busyLabel: SHARE_INSTALL_TURNING_ON_LABEL,
    target,
    watch: watchPluginChatTarget,
    stage: async (): Promise<PluginChatEnableOutcome> => {
      const outcome = await stage();
      if (outcome === 'enabled') await returnToPluginChat(target);
      return outcome;
    },
    succeeded: 'enabled',
    onFailure: notifyTurnOnInChatFailure,
  });
}
