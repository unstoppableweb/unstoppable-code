import { useMemo, type MouseEvent } from 'react';
import type {
  ChatMessageLinkActions,
  ChatMessageLookUpSelection,
} from '@canopy/ui-shared/components';
import { isMacPlatform } from '@canopy/ui-shared/lib/shortcut-platform';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  isExternalBrowserOpenAvailable,
  isInAppBrowserAvailable,
} from '@/lib/remote-control/in-app-browser-availability';
import { openAppLinkInWorktreeBrowser } from '@/stores/browserEventSubscription';
import { isSyntheticChatTarget } from '@/stores/chat/surface';
import { parseSettingsRoutePath } from '@canopy/protocol/settings';
import { parseSharedArtifactShareUrl } from '@canopy/protocol/shared-artifacts';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { resolveHostedSettingsHref } from '@/components/settings/hosted/hosted-settings-location';

async function openResponseWebLink(href: string): Promise<void> {
  const url = new URL(href);
  if (parseSettingsRoutePath(url.pathname, url.search) !== null) {
    const cloudBaseUrl = await window.api
      .getCanopyCloudBaseUrl()
      .catch((error: unknown): null => {
        reportClientAppError(error);
        return null;
      });
    if (
      cloudBaseUrl &&
      resolveHostedSettingsHref(href, cloudBaseUrl, '/').kind === 'settings'
    ) {
      await window.api.browser.openLink({ url: href });
      return;
    }
  }
  await window.api.browser.openExternal({ url: href });
}

function hasSharedArtifactPath(anchor: HTMLAnchorElement): boolean {
  return parseSharedArtifactShareUrl(anchor.href, anchor.origin) !== null;
}

const openingSharedArtifacts = new Set<string>();

function openClickedSharedArtifact(
  event: MouseEvent<HTMLAnchorElement>,
  plainClick: 'link-preference' | 'default-browser',
): boolean {
  if (
    event.defaultPrevented ||
    !event.nativeEvent.isTrusted ||
    event.button !== 0 ||
    event.shiftKey ||
    event.altKey ||
    readRemoteControlContext().mode === 'remote'
  ) {
    return false;
  }
  if (!hasSharedArtifactPath(event.currentTarget)) return false;
  event.preventDefault();
  const url = event.currentTarget.href;
  if (openingSharedArtifacts.has(url)) return true;
  openingSharedArtifacts.add(url);
  const request = { url, signInToSharedArtifact: true };
  const opened =
    plainClick === 'default-browser' || event.metaKey || event.ctrlKey
      ? window.api.browser.openExternal(request)
      : window.api.browser.openLink(request);
  void opened
    .catch(reportClientAppError)
    .finally(() => openingSharedArtifacts.delete(url));
  return true;
}

export function openChatWebLink(event: MouseEvent<HTMLAnchorElement>): void {
  openClickedSharedArtifact(event, 'link-preference');
}

export function openOrchestratorResponseLink(
  event: MouseEvent<HTMLAnchorElement>,
): void {
  if (openClickedSharedArtifact(event, 'default-browser')) return;
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  const href = event.currentTarget.href;
  event.preventDefault();
  void openResponseWebLink(href).catch(reportClientAppError);
}

export function useChatMessageLinkActions(
  worktreeTarget: { projectId: string; worktreeId: string } | null,
): ChatMessageLinkActions {
  const projectId = worktreeTarget?.projectId ?? null;
  const worktreeId = worktreeTarget?.worktreeId ?? null;
  return useMemo((): ChatMessageLinkActions => {
    const actions: ChatMessageLinkActions = {};
    if (isExternalBrowserOpenAvailable()) {
      actions.openExternal = (url: string): void => {
        void window.api.browser.openExternal({ url }).catch(() => undefined);
      };
    }
    if (
      projectId !== null &&
      worktreeId !== null &&
      !isSyntheticChatTarget(projectId, worktreeId) &&
      isInAppBrowserAvailable()
    ) {
      actions.openInBrowser = (url: string): void => {
        void openAppLinkInWorktreeBrowser(projectId, worktreeId, url);
      };
    }
    return actions;
  }, [projectId, worktreeId]);
}

function lookUpSelectionInFocusedWindow(): void {
  void window.api.lookUpSelection().catch((error: unknown) => {
    reportClientAppError(error);
  });
}

export function chatMessageLookUpSelection(): ChatMessageLookUpSelection | null {
  return isMacPlatform() ? lookUpSelectionInFocusedWindow : null;
}
