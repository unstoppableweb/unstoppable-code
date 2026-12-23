import type {
  DesktopBillingDeepLink,
  DesktopDeepLink,
  DesktopOrgProjectDeepLink,
  DesktopSettingsDeepLink,
  DesktopSettingsDeepLinkSection,
  DesktopShareDeepLink,
  DesktopShareUpdateRequiredDeepLink,
  OrgProjectDeepLinkOpenEvent,
} from '@canopy/protocol';
import type { ShareHandoffEventInput } from '../canopy-cloud/share-handoff-events';
import type { NewBotSetupRequest } from '@canopy/desktop-shared/types';
import { buildShareHandoffAppOpenedEvent } from './share-handoff-app-opened';

export type DesktopNavigationDeepLink =
  | DesktopDeepLink
  | { destination: 'workflow-draft'; botId: string }
  | { destination: 'new-bot-setup'; request: NewBotSetupRequest };

export type PrivacyOptInDeepLinkPayload = NonNullable<
  DesktopSettingsDeepLink['optIn']
>;

export interface DeepLinkDeliveryWindow<
  TWebContents extends { isDestroyed(): boolean } = {
    isDestroyed(): boolean;
  },
> {
  id: number;
  isDestroyed(): boolean;
  webContents: TWebContents;
}

export interface OrgProjectDeepLinkDeliveryDeps<
  TWebContents extends { isDestroyed(): boolean } = {
    isDestroyed(): boolean;
  },
> {
  getMainWindow: () => DeepLinkDeliveryWindow<TWebContents> | null;
  isMainWindowRendererReady: () => boolean;
  sendOrgProjectOpen: (
    webContents: TWebContents,
    event: OrgProjectDeepLinkOpenEvent,
  ) => void;
}

export interface DeepLinkDeliveryDeps<
  TWebContents extends { isDestroyed(): boolean } = {
    isDestroyed(): boolean;
  },
> {
  getMainWindow: () => DeepLinkDeliveryWindow<TWebContents> | null;
  isMainWindowRendererReady: () => boolean;
  focusMainWindow: () => void;
  handleOrgProjectDeepLink: (link: DesktopOrgProjectDeepLink) => void;
  sendWorkflowDraftOpen: (
    webContents: TWebContents,
    payload: { botId: string },
  ) => void;
  sendNewBotSetupOpen: (
    webContents: TWebContents,
    request: NewBotSetupRequest,
  ) => void;
  sendPrivacyOptInOpen: (
    webContents: TWebContents,
    payload: PrivacyOptInDeepLinkPayload,
  ) => void;
  sendSettingsOpen: (
    webContents: TWebContents,
    section: DesktopSettingsDeepLinkSection,
  ) => void;
  recordSettingsLinkDelivered: (windowId: number) => void;
  sendRemoteControlOpen: (webContents: TWebContents) => void;
  /** The invite email's Join (CAN-10741): open this share once listed. */
  sendLiveCollaborationOpen: (
    webContents: TWebContents,
    shareId: string,
  ) => void;
  sendShareOpen: (
    webContents: TWebContents,
    link: DesktopShareDeepLink | DesktopShareUpdateRequiredDeepLink,
  ) => void;
  reportShareHandoffEvent: (event: ShareHandoffEventInput) => unknown;
}

export interface BillingReturnDeepLinkDeliveryDeps<
  TWebContents extends { isDestroyed(): boolean } = {
    isDestroyed(): boolean;
  },
> {
  getMainWindow: () => DeepLinkDeliveryWindow<TWebContents> | null;
  isMainWindowRendererReady: () => boolean;
  focusMainWindow: () => void;
  sendBillingUnlocked: (
    webContents: TWebContents,
    link: DesktopBillingDeepLink,
  ) => void;
}

export function deliverOrgProjectDeepLink<
  TWebContents extends { isDestroyed(): boolean },
>(
  event: OrgProjectDeepLinkOpenEvent,
  deps: OrgProjectDeepLinkDeliveryDeps<TWebContents>,
): boolean {
  const target = deps.getMainWindow();
  // A window that exists is not a window that can receive: IPC sent before
  // the renderer's listener attaches goes nowhere and is not replayed. Same
  // readiness gate the auto-archive notification buffer uses, so an
  // undelivered result is retried from `notifyStartupUnlocked`.
  if (
    !deps.isMainWindowRendererReady() ||
    !target ||
    target.isDestroyed() ||
    target.webContents.isDestroyed()
  ) {
    return false;
  }
  deps.sendOrgProjectOpen(target.webContents, event);
  return true;
}

export function deliverDeepLink<
  TWebContents extends { isDestroyed(): boolean },
>(
  link: DesktopNavigationDeepLink,
  deps: DeepLinkDeliveryDeps<TWebContents>,
): boolean {
  const window = deps.getMainWindow();
  if (!window || window.isDestroyed()) return false;
  deps.focusMainWindow();
  if (isShareLink(link)) {
    deps.sendShareOpen(window.webContents, link);
    const shareHandoffEvent = buildShareHandoffAppOpenedEvent(link);
    if (shareHandoffEvent) {
      void deps.reportShareHandoffEvent(shareHandoffEvent);
    }
    return true;
  }
  if (link.destination === 'org-project') {
    // Authorization is asynchronous, so the result is delivered through the
    // host's own buffer against whatever window is current then — this
    // `window` may be gone by the time there is one.
    deps.handleOrgProjectDeepLink(link);
    return true;
  }
  if (link.destination === 'workflow-draft') {
    if (!deps.isMainWindowRendererReady() || window.webContents.isDestroyed())
      return false;
    deps.sendWorkflowDraftOpen(window.webContents, { botId: link.botId });
    return true;
  }
  if (link.destination === 'new-bot-setup') {
    if (!deps.isMainWindowRendererReady() || window.webContents.isDestroyed())
      return false;
    deps.sendNewBotSetupOpen(window.webContents, link.request);
    return true;
  }
  if (link.destination === 'settings') {
    if (!deps.isMainWindowRendererReady() || window.webContents.isDestroyed())
      return false;
    if (link.section === 'privacy' && link.optIn) {
      deps.sendPrivacyOptInOpen(window.webContents, link.optIn);
    } else {
      deps.sendSettingsOpen(window.webContents, link.section);
    }
    deps.recordSettingsLinkDelivered(window.id);
    return true;
  }
  if (link.destination === 'share-update-required') {
    // CAN-10074: the closed notice rides the share channel. It carries nothing
    // from the link, so no share handoff event is reported for it.
    if (!deps.isMainWindowRendererReady() || window.webContents.isDestroyed())
      return false;
    deps.sendShareOpen(window.webContents, link);
    return true;
  }
  if (link.destination === 'remote-control') {
    deps.sendRemoteControlOpen(window.webContents);
    return true;
  }
  if (link.destination === 'live-collaboration') {
    if (!deps.isMainWindowRendererReady() || window.webContents.isDestroyed())
      return false;
    deps.sendLiveCollaborationOpen(window.webContents, link.shareId);
    return true;
  }
  // Every destination is routed above; a new one must be added there, never
  // fall through to a share link or to Remote Control.
  const unrouted: never = link;
  return unrouted;
}

/** A share link is the one navigation link without a `destination`. */
function isShareLink(
  link: DesktopNavigationDeepLink,
): link is DesktopShareDeepLink {
  return !('destination' in link);
}

export function deliverBillingReturnDeepLink<
  TWebContents extends { isDestroyed(): boolean },
>(
  link: DesktopBillingDeepLink,
  deps: BillingReturnDeepLinkDeliveryDeps<TWebContents>,
): boolean {
  const window = deps.getMainWindow();
  if (
    !window ||
    window.isDestroyed() ||
    !deps.isMainWindowRendererReady() ||
    window.webContents.isDestroyed()
  )
    return false;
  deps.focusMainWindow();
  deps.sendBillingUnlocked(window.webContents, link);
  return true;
}
