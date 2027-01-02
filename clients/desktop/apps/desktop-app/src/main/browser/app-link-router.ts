import { randomUUID } from 'node:crypto';
import { isGitHubPullRequestUrl } from '@canopy/protocol/portable-tasks/pull-request-reference';
import {
  IPC_CHANNELS,
  type AppLinkBrowserEvent,
  type AppLinkOpenRequestSource,
  type BrowserOpenLinkRequestResolution,
} from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../lib/preferences-store';
import { openExternalGuarded } from '../lib/open-external';
import {
  normalizeSafeExternalBrowserUrl,
  resolveAppLinkTarget,
  type AppLinkTarget,
} from './browser-url-policy';
import { sendToWebContents } from '../lib/web-contents-send';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import { resolveWebSettingsLink } from './web-settings-link';

const RENDERER_RESPONSE_TIMEOUT_MS = 1_500;
const RENDERER_DELIVERY_TIMEOUT_MS = 30_000;

export interface AppLinkRendererTarget {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, event: AppLinkBrowserEvent): void;
}

interface PendingRequest {
  senderId: number;
  resolve: (handled: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  awaitCompletion: boolean;
  acknowledged: boolean;
  reserved: boolean;
}

const pendingRequests = new Map<string, PendingRequest>();

function requestRendererDecision(
  sender: AppLinkRendererTarget | null,
  buildEvent: (requestId: string) => AppLinkBrowserEvent,
  awaitCompletion: boolean,
): Promise<boolean> {
  if (sender === null || sender.isDestroyed()) return Promise.resolve(false);
  const requestId = randomUUID();
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve(false);
    }, RENDERER_RESPONSE_TIMEOUT_MS);
    pendingRequests.set(requestId, {
      senderId: sender.id,
      resolve,
      timer,
      awaitCompletion,
      acknowledged: false,
      reserved: false,
    });
    try {
      sendToWebContents(
        sender,
        IPC_CHANNELS.browserEvent,
        buildEvent(requestId),
      );
    } catch {
      pendingRequests.delete(requestId);
      clearTimeout(timer);
      resolve(false);
    }
  });
}

function requestRendererOpen(
  sender: AppLinkRendererTarget | null,
  url: string,
  source: AppLinkOpenRequestSource,
  openInApp: boolean,
): Promise<boolean> {
  const awaitCompletion = source === 'system-default' && openInApp;
  return requestRendererDecision(
    sender,
    (requestId) => ({
      type: 'app-link-open-requested',
      requestId,
      url,
      source,
      awaitCompletion,
      openInApp,
    }),
    awaitCompletion,
  );
}

function requestRendererSettingsOpen(
  sender: AppLinkRendererTarget | null,
  url: string,
  path: string,
): Promise<boolean> {
  return requestRendererDecision(
    sender,
    (requestId) => ({
      type: 'settings-link-open-requested',
      requestId,
      url,
      path,
    }),
    false,
  );
}

function resolveSettingsHandoffPath(
  url: string,
  source: AppLinkOpenRequestSource,
): string | null {
  if (source !== 'app-link') return null;
  try {
    return resolveWebSettingsLink(url, getCanopyCloudBaseUrl());
  } catch {
    return null;
  }
}

export function resolveAppLinkRequest(
  sender: Pick<AppLinkRendererTarget, 'id'>,
  response: BrowserOpenLinkRequestResolution,
): boolean {
  if (pendingTerminalRequests.has(response.requestId)) {
    return resolveTerminalPageRequest(sender, response);
  }
  const pending = pendingRequests.get(response.requestId);
  if (!pending || pending.senderId !== sender.id) return false;
  if (!pending.awaitCompletion) {
    if (response.phase !== 'acknowledge') return false;
    pendingRequests.delete(response.requestId);
    clearTimeout(pending.timer);
    pending.resolve(response.handled);
    return true;
  }
  if (response.phase === 'acknowledge') {
    if (pending.acknowledged) return false;
    if (!response.handled) {
      pendingRequests.delete(response.requestId);
      clearTimeout(pending.timer);
      pending.resolve(false);
      return true;
    }
    pending.acknowledged = true;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      pendingRequests.delete(response.requestId);
      pending.resolve(false);
    }, RENDERER_DELIVERY_TIMEOUT_MS);
    return true;
  }
  if (response.phase === 'reserve') {
    if (!pending.acknowledged || pending.reserved || !response.handled) {
      return false;
    }
    pending.reserved = true;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      pendingRequests.delete(response.requestId);
      pending.resolve(false);
    }, RENDERER_DELIVERY_TIMEOUT_MS);
    return true;
  }
  if (response.phase !== 'complete' || !pending.reserved) return false;
  pendingRequests.delete(response.requestId);
  clearTimeout(pending.timer);
  pending.resolve(response.handled);
  return true;
}

export async function routeAppLink(args: {
  url: string;
  sender: AppLinkRendererTarget | null;
  source: AppLinkOpenRequestSource;
}): Promise<AppLinkTarget> {
  const url = normalizeSafeExternalBrowserUrl(args.url);
  if (url === null) {
    throw new Error('Invalid url: must be an http or https URL');
  }
  const settingsPath = resolveSettingsHandoffPath(url, args.source);
  if (
    settingsPath !== null &&
    (await requestRendererSettingsOpen(args.sender, url, settingsPath))
  ) {
    return 'settings';
  }
  if (
    args.source === 'app-link' &&
    isGitHubPullRequestUrl(url.replace(/^http:/, 'https:'))
  ) {
    await openExternalGuarded(url);
    return 'external';
  }
  const preferences = await readPreferencesFile();
  const openInBuiltInBrowser =
    preferences.openAppLinksInBuiltInBrowser === true ||
    (args.source === 'system-default' &&
      preferences.useAsSystemDefaultBrowser === true);
  const target = resolveAppLinkTarget({
    url,
    openAppLinksInBuiltInBrowser: openInBuiltInBrowser,
    localServersOnly: preferences.inAppBrowserLocalServersOnly === true,
    hasWorktreeContext: args.sender !== null && !args.sender.isDestroyed(),
  });

  if (target === 'in-app') {
    const handled = await requestRendererOpen(
      args.sender,
      url,
      args.source,
      true,
    );
    if (handled) return 'in-app';
    await openExternalGuarded(url);
    return 'external';
  }

  if (target === 'external-blocked-by-local-only') {
    const hasWorktreeContext = await requestRendererOpen(
      args.sender,
      url,
      args.source,
      false,
    );
    await openExternalGuarded(url);
    if (!hasWorktreeContext) {
      return 'external';
    }
    if (args.sender !== null && !args.sender.isDestroyed()) {
      try {
        sendToWebContents(args.sender, IPC_CHANNELS.browserEvent, {
          type: 'app-link-local-only-conflict',
          url,
        });
      } catch {}
    }
    return target;
  }

  await openExternalGuarded(url);
  return target;
}

export async function openLinkInBuiltInBrowser(args: {
  url: string;
  sender: AppLinkRendererTarget | null;
}): Promise<boolean> {
  const url = normalizeSafeExternalBrowserUrl(args.url);
  if (url === null) return false;
  return requestRendererOpen(args.sender, url, 'link-context-menu', true);
}

export async function routeSafeNavigation(args: {
  url: string;
  sender: AppLinkRendererTarget | null;
  source: AppLinkOpenRequestSource;
}): Promise<AppLinkTarget> {
  let protocol: string;
  try {
    protocol = new URL(args.url).protocol;
  } catch {
    throw new Error('Invalid navigation URL');
  }
  if (protocol === 'mailto:') {
    await openExternalGuarded(args.url);
    return 'external';
  }
  return routeAppLink(args);
}

export type TerminalPageRouting = 'placed' | 'unplaced' | 'unconfirmed';

const TERMINAL_ACKNOWLEDGE_TIMEOUT_MS = 1_500;
const TERMINAL_RESERVE_TIMEOUT_MS = 10_000;
const TERMINAL_COMPLETE_TIMEOUT_MS = 20_000;

interface PendingTerminalRequest {
  senderId: number;
  resolve: (routing: TerminalPageRouting) => void;
  timer: ReturnType<typeof setTimeout>;
  phase: 'sent' | 'acknowledged' | 'reserved';
}

const pendingTerminalRequests = new Map<string, PendingTerminalRequest>();
const refusedBrowserCreates = new Set<string>();

export function noteBrowserCreateRefused(browserId: string): void {
  if (pendingTerminalRequests.size > 0) refusedBrowserCreates.add(browserId);
}

export function noteBrowserCreateAdmitted(browserId: string): void {
  refusedBrowserCreates.delete(browserId);
}

function settleTerminalRequest(
  requestId: string,
  routing: TerminalPageRouting,
): void {
  const pending = pendingTerminalRequests.get(requestId);
  if (!pending) return;
  pendingTerminalRequests.delete(requestId);
  if (pendingTerminalRequests.size === 0) refusedBrowserCreates.clear();
  clearTimeout(pending.timer);
  pending.resolve(routing);
}

function armTerminalTimer(
  requestId: string,
  pending: PendingTerminalRequest,
  ms: number,
  routing: TerminalPageRouting,
): void {
  clearTimeout(pending.timer);
  pending.timer = setTimeout(
    () => settleTerminalRequest(requestId, routing),
    ms,
  );
}

function resolveTerminalPageRequest(
  sender: Pick<AppLinkRendererTarget, 'id'>,
  response: BrowserOpenLinkRequestResolution,
): boolean {
  const pending = pendingTerminalRequests.get(response.requestId);
  if (!pending || pending.senderId !== sender.id) return false;
  if (response.phase === 'acknowledge') {
    if (pending.phase !== 'sent') return false;
    if (!response.handled) {
      settleTerminalRequest(response.requestId, 'unplaced');
      return true;
    }
    pending.phase = 'acknowledged';
    armTerminalTimer(
      response.requestId,
      pending,
      TERMINAL_RESERVE_TIMEOUT_MS,
      'unplaced',
    );
    return true;
  }
  if (response.phase === 'reserve') {
    if (pending.phase !== 'acknowledged' || !response.handled) return false;
    pending.phase = 'reserved';
    armTerminalTimer(
      response.requestId,
      pending,
      TERMINAL_COMPLETE_TIMEOUT_MS,
      'unconfirmed',
    );
    return true;
  }
  if (pending.phase !== 'reserved') return false;
  const notStarted =
    response.outcome === 'not-started' ||
    (response.failedBrowserId !== undefined &&
      refusedBrowserCreates.has(response.failedBrowserId));
  settleTerminalRequest(
    response.requestId,
    response.handled && response.outcome === 'loaded'
      ? 'placed'
      : notStarted
        ? 'unplaced'
        : 'unconfirmed',
  );
  return true;
}

export function requestTerminalPageOpen(args: {
  url: string;
  projectId: string;
  worktreeId: string;
  sender: AppLinkRendererTarget | null;
}): Promise<TerminalPageRouting> {
  const { sender } = args;
  if (sender === null || sender.isDestroyed()) {
    return Promise.resolve('unplaced');
  }
  const requestId = randomUUID();
  return new Promise<TerminalPageRouting>((resolve) => {
    pendingTerminalRequests.set(requestId, {
      senderId: sender.id,
      resolve,
      timer: setTimeout(
        () => settleTerminalRequest(requestId, 'unplaced'),
        TERMINAL_ACKNOWLEDGE_TIMEOUT_MS,
      ),
      phase: 'sent',
    });
    try {
      sendToWebContents(sender, IPC_CHANNELS.browserEvent, {
        type: 'terminal-page-open-requested',
        requestId,
        url: args.url,
        projectId: args.projectId,
        worktreeId: args.worktreeId,
      });
    } catch {
      settleTerminalRequest(requestId, 'unplaced');
    }
  });
}
