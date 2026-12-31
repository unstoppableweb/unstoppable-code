import {
  parseDesktopBillingDeepLink,
  parseDesktopLiveCollaborationDeepLink,
  parseDesktopRemoteControlDeepLink,
  parseDesktopOrgProjectDeepLink,
  parseDesktopSettingsDeepLink,
  parseDesktopShareDeepLink,
  parseDesktopShareUpdateRequiredDeepLink,
  type DesktopBillingDeepLink,
  type DesktopDeepLink,
} from '@canopy/protocol';
import type { NewBotSetupRequest } from '@canopy/desktop-shared/types';

type DesktopNavigationLink =
  | DesktopDeepLink
  | { destination: 'workflow-draft'; botId: string }
  | { destination: 'new-bot-setup'; request: NewBotSetupRequest };

export type DeepLinkSender = (link: DesktopNavigationLink) => boolean;
export type WebLinkSender = (url: string) => Promise<boolean>;
export type BillingReturnSender = (link: DesktopBillingDeepLink) => boolean;
export type DeepLinkSchemes = string | readonly string[];

type PendingProtocolLink =
  | { kind: 'deep-link'; link: DesktopNavigationLink }
  | { kind: 'web-link'; url: string };

interface DeepLinkServiceState {
  pendingLink: PendingProtocolLink | null;
  unlocked: boolean;
  sender: DeepLinkSender | null;
  webLinkSender: WebLinkSender | null;
  deliveringWebLink: PendingProtocolLink | null;
  pendingBillingReturn: DesktopBillingDeepLink | null;
  billingReturnSender: BillingReturnSender | null;
}

const state: DeepLinkServiceState = {
  pendingLink: null,
  unlocked: false,
  sender: null,
  webLinkSender: null,
  deliveringWebLink: null,
  pendingBillingReturn: null,
  billingReturnSender: null,
};

function flushPendingBillingReturn(): void {
  const pending = state.pendingBillingReturn;
  if (!state.unlocked || pending === null) return;
  if (
    state.billingReturnSender?.(pending) === true &&
    state.pendingBillingReturn === pending
  ) {
    state.pendingBillingReturn = null;
  }
}

function flushPendingDeepLink(): void {
  flushPendingBillingReturn();
  if (!state.unlocked || state.pendingLink === null) {
    return;
  }
  const pending = state.pendingLink;
  if (pending.kind === 'deep-link') {
    if (
      state.sender?.(pending.link) === true &&
      state.pendingLink === pending
    ) {
      state.pendingLink = null;
    }
    return;
  }
  if (state.webLinkSender === null || state.deliveringWebLink !== null) return;
  state.deliveringWebLink = pending;
  void state
    .webLinkSender(pending.url)
    .then((delivered) => {
      if (delivered && state.pendingLink === pending) {
        state.pendingLink = null;
      }
    })
    .catch(() => undefined)
    .finally(() => {
      if (state.deliveringWebLink === pending) {
        state.deliveringWebLink = null;
      }
      if (state.pendingLink !== null && state.pendingLink !== pending) {
        flushPendingDeepLink();
      }
    });
}

export function extractDeepLinkUrlFromArgv(
  argv: readonly string[],
  schemes: DeepLinkSchemes,
): string | null {
  const prefixes = (typeof schemes === 'string' ? [schemes] : schemes).map(
    (scheme) => `${scheme.toLowerCase()}://`,
  );
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const arg = argv[i];
    if (
      typeof arg === 'string' &&
      prefixes.some((prefix) => arg.toLowerCase().startsWith(prefix))
    ) {
      return arg;
    }
  }
  return null;
}

export function handleDeepLinkUrl(
  rawUrl: string,
  schemes: DeepLinkSchemes,
): void {
  const acceptedSchemes = typeof schemes === 'string' ? [schemes] : schemes;
  const billingReturn = acceptedSchemes.reduce<DesktopBillingDeepLink | null>(
    (parsed, scheme) => parsed ?? parseDesktopBillingDeepLink(rawUrl, scheme),
    null,
  );
  if (billingReturn !== null) {
    state.pendingBillingReturn = billingReturn;
    flushPendingBillingReturn();
    return;
  }
  const link = acceptedSchemes.reduce<DesktopDeepLink | null>(
    (parsed, scheme) =>
      parsed ??
      parseDesktopOrgProjectDeepLink(rawUrl, scheme) ??
      parseDesktopLiveCollaborationDeepLink(rawUrl, scheme) ??
      parseDesktopRemoteControlDeepLink(rawUrl, scheme) ??
      parseDesktopSettingsDeepLink(rawUrl, scheme) ??
      parseDesktopShareDeepLink(rawUrl, scheme) ??
      parseDesktopShareUpdateRequiredDeepLink(rawUrl, scheme),
    null,
  );
  if (link === null) return;
  queueNavigationLink(link);
}

function queueNavigationLink(link: DesktopNavigationLink): void {
  state.pendingLink = { kind: 'deep-link', link };
  flushPendingDeepLink();
}

export function queueWorkflowDraftOpen(botId: string): void {
  queueNavigationLink({ destination: 'workflow-draft', botId });
}

export function queueNewBotSetupOpen(request: NewBotSetupRequest): void {
  queueNavigationLink({ destination: 'new-bot-setup', request });
}

export function handleProtocolUrl(
  rawUrl: string,
  deepLinkSchemes: DeepLinkSchemes,
): void {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      state.pendingLink = { kind: 'web-link', url: rawUrl };
      flushPendingDeepLink();
      return;
    }
  } catch {
    return;
  }
  handleDeepLinkUrl(rawUrl, deepLinkSchemes);
}

export function handleProtocolArgv(
  argv: readonly string[],
  deepLinkSchemes: DeepLinkSchemes,
): void {
  const schemes =
    typeof deepLinkSchemes === 'string'
      ? [deepLinkSchemes, 'http', 'https']
      : [...deepLinkSchemes, 'http', 'https'];
  const rawUrl = extractDeepLinkUrlFromArgv(argv, schemes);
  if (rawUrl !== null) {
    handleProtocolUrl(rawUrl, deepLinkSchemes);
  }
}

export function setDeepLinkSender(sender: DeepLinkSender): void {
  state.sender = sender;
  flushPendingDeepLink();
}

export function setBillingReturnSender(sender: BillingReturnSender): void {
  state.billingReturnSender = sender;
  flushPendingBillingReturn();
}

export function setWebLinkSender(sender: WebLinkSender): void {
  state.webLinkSender = sender;
  flushPendingDeepLink();
}

export function notifyDeepLinkStartupUnlocked(): void {
  state.unlocked = true;
  flushPendingDeepLink();
}

export function resetDeepLinkServiceForTests(): void {
  state.pendingLink = null;
  state.unlocked = false;
  state.sender = null;
  state.webLinkSender = null;
  state.deliveringWebLink = null;
  state.pendingBillingReturn = null;
  state.billingReturnSender = null;
}
