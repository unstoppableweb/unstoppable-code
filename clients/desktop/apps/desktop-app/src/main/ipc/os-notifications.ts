import { BrowserWindow, Notification, shell, type WebContents } from 'electron';
import {
  IPC_CHANNELS,
  OS_NOTIFICATION_CLOSE_MAX_IDS,
  type OsNotificationClickEvent,
  type OsNotificationCloseEvent,
  type OsNotificationOptInResponse,
  type OsNotificationShowRequest,
  type OsNotificationShowResponse,
} from '@canopy/desktop-shared/types';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX } from '@canopy/desktop-shared/lib/linux-update-copy';
import {
  resolveOsNotificationSoundForPlatform,
  windowsToastSoundEvent,
} from '@canopy/desktop-shared/notification-sounds';
import { BRAND } from '@canopy/brand/current';
import {
  projectPreferencesForRuntime,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { broadcastPreferencesSynced } from '../lib/preferences-broadcast';
import { requestActivationRecompute } from '../notifications/campaigns/scheduler';
import {
  handleCampaignNotificationClick,
  NOTIFICATION_ID_PREFIX,
} from '../notifications/campaigns/click-router';
import { sendToWindow } from '../lib/window-send';
import { noteUserActivation } from '../lib/main-window-focus';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';

const NOTIFICATION_BODY_MAX_LENGTH = 240;

const activeNotifications = new Map<string, Notification>();
const NOTIFICATION_RETENTION_MS = 10 * 60 * 1000;

const teardownBanners = new Map<number, Map<string, Notification>>();

function closeTeardownBanners(senderId: number, ids?: readonly string[]): void {
  const banners = teardownBanners.get(senderId);
  if (!banners) return;
  for (const id of ids ?? [...banners.keys()]) {
    banners.get(id)?.close();
    banners.delete(id);
  }
}

function holdTeardownBanner(
  sender: WebContents,
  id: string,
  notification: Notification,
): void {
  const senderId = sender.id;
  let banners = teardownBanners.get(senderId);
  if (!banners) {
    banners = new Map();
    teardownBanners.set(senderId, banners);
    sender.once('destroyed', () => {
      closeTeardownBanners(senderId);
      teardownBanners.delete(senderId);
    });
    sender.on('did-navigate', () => closeTeardownBanners(senderId));
  }
  banners.set(id, notification);
  const oldest = banners.keys().next().value;
  if (banners.size > OS_NOTIFICATION_CLOSE_MAX_IDS && oldest !== undefined)
    closeTeardownBanners(senderId, [oldest]);
}

const CAMPAIGN_NOTIFICATION_RETENTION_MS = 24 * 60 * 60 * 1000;

function retentionMsFor(id: string): number {
  return id.startsWith(NOTIFICATION_ID_PREFIX) ||
    id.startsWith(INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX)
    ? CAMPAIGN_NOTIFICATION_RETENTION_MS
    : NOTIFICATION_RETENTION_MS;
}

export function closeOsNotification(id: string): void {
  const key = `main:${id}`;
  activeNotifications.get(key)?.close();
  activeNotifications.delete(key);
}

function truncateBody(text: string): string {
  if (text.length <= NOTIFICATION_BODY_MAX_LENGTH) return text;
  return `${text.slice(0, NOTIFICATION_BODY_MAX_LENGTH - 3)}...`;
}

function isXmlChar(codePoint: number): boolean {
  return (
    codePoint === 0x9 ||
    codePoint === 0xa ||
    codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

function escapeXml(text: string): string {
  return Array.from(text)
    .filter((char) => isXmlChar(char.codePointAt(0) ?? 0))
    .join('')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildWindowsToastXml(
  title: string,
  body: string,
  soundEvent: string,
): string {
  return (
    '<toast><visual><binding template="ToastGeneric">' +
    `<text>${escapeXml(title)}</text><text>${escapeXml(body)}</text>` +
    `</binding></visual><audio src="ms-winsoundevent:${soundEvent}"/></toast>`
  );
}

interface PlatformSoundOptions {
  sound?: string;
  toastXml?: string;
}

function platformSoundOptions(
  request: OsNotificationShowRequest,
  body: string,
): PlatformSoundOptions {
  if (!request.sound || request.silent) return {};
  const hostOs = hostOperatingSystem() ?? undefined;
  const sound = resolveOsNotificationSoundForPlatform(request.sound, hostOs);
  if (sound === 'System') return {};
  if (hostOs === 'win32') {
    const soundEvent = windowsToastSoundEvent(sound);
    return soundEvent
      ? { toastXml: buildWindowsToastXml(request.title, body, soundEvent) }
      : {};
  }
  return { sound };
}

export function registerOsNotificationHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  registerIpcHandler<[OsNotificationShowRequest], OsNotificationShowResponse>(
    IPC_CHANNELS.osNotificationShow,
    (event, request) => {
      if (request.closeOnTeardown === true && event.senderFrame === null)
        return { shown: false, reason: 'unsupported' };
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      return showOsNotification(
        request,
        () =>
          senderWindow && !senderWindow.isDestroyed()
            ? senderWindow
            : getWindow(),
        undefined,
        event.sender,
      );
    },
  );

  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.osNotificationClose,
    (event, ids) => {
      if (!Array.isArray(ids) || ids.length > OS_NOTIFICATION_CLOSE_MAX_IDS)
        throw new Error(
          `Invalid notification ids: a list of at most ${OS_NOTIFICATION_CLOSE_MAX_IDS}`,
        );
      const listed: unknown[] = ids;
      const valid: string[] = [];
      for (const id of listed) {
        validateId(id, 'notification id');
        valid.push(id);
      }
      closeTeardownBanners(event.sender.id, valid);
    },
  );

  registerIpcHandler<[], OsNotificationOptInResponse>(
    IPC_CHANNELS.osNotificationOptIn,
    () => enableOsNotificationsWithProbe(getWindow),
  );

  registerIpcHandler<[], void>(
    IPC_CHANNELS.osNotificationOpenSystemSettings,
    async () => {
      await openOsNotificationSettings();
    },
  );
}

const OPT_IN_PROBE_FAILURE_WINDOW_MS = 1_500;

function isAuthorizationFailure(error: Error): boolean {
  return /UNErrorDomain error 1\b/.test(error.message);
}

export async function openOsNotificationSettings(): Promise<void> {
  const macBundleId = process.defaultApp ? 'com.github.Electron' : BRAND.appId;
  const target =
    process.platform === 'darwin'
      ? `x-apple.systempreferences:com.apple.preference.notifications?id=${encodeURIComponent(macBundleId)}`
      : 'ms-settings:notifications';
  try {
    await shell.openExternal(target);
  } catch {}
}

export async function enableOsNotificationsWithProbe(
  getWindow: () => BrowserWindow | null,
): Promise<OsNotificationOptInResponse> {
  await updatePreferencesFile((current) => ({
    osNotifications: { ...current.osNotifications, enabled: true },
    osNotificationsDeniedAt: undefined,
  }));

  requestActivationRecompute();

  const failure = await new Promise<Error | null>((resolve) => {
    const timer = setTimeout(
      () => resolve(null),
      OPT_IN_PROBE_FAILURE_WINDOW_MS,
    );
    const response = showOsNotification(
      {
        id: 'os-notification-opt-in-probe',
        title: `${BRAND.displayName} notifications are on`,
        body: 'You will hear about finished runs and things that need you.',
      },
      getWindow,
      (error) => {
        clearTimeout(timer);
        void recordOsNotificationRefusal(error);
        resolve(error);
      },
    );
    if (!response.shown) {
      clearTimeout(timer);
      resolve(new Error(response.reason ?? 'error'));
    }
  });

  if (failure === null) return { enabled: true, delivered: true };
  return {
    enabled: true,
    delivered: false,
    reason: isAuthorizationFailure(failure)
      ? 'os-denied'
      : failure.message === 'unsupported'
        ? 'unsupported'
        : 'error',
  };
}

export async function recordOsNotificationRefusal(
  failure: Error,
): Promise<void> {
  if (!isAuthorizationFailure(failure)) return;
  try {
    const next = await updatePreferencesFile(() => ({
      osNotificationsDeniedAt: new Date().toISOString(),
    }));
    broadcastPreferencesSynced(next, projectPreferencesForRuntime);
  } catch {}
}

export function showOsNotification(
  request: OsNotificationShowRequest,
  getWindow: () => BrowserWindow | null,
  onFailed?: (error: Error) => void,
  sender?: WebContents,
): OsNotificationShowResponse {
  if (!Notification.isSupported()) {
    // eslint-disable-next-line no-console
    console.warn(
      '[os-notifications] Notification.isSupported() returned false',
    );
    return { shown: false, reason: 'unsupported' };
  }

  try {
    const body = truncateBody(request.body);
    const notification = new Notification({
      title: request.title,
      body,
      silent: request.silent ?? false,
      ...platformSoundOptions(request, body),
    });

    const key = `${sender?.id ?? 'main'}:${request.id}`;
    activeNotifications.set(key, notification);
    const teardown = request.closeOnTeardown === true && sender !== undefined;
    if (teardown) holdTeardownBanner(sender, request.id, notification);
    const retentionTimer = setTimeout(() => {
      if (activeNotifications.get(key) !== notification) return;
      if (request.id.startsWith(INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX)) {
        notification.close();
      }
      activeNotifications.delete(key);
    }, retentionMsFor(request.id));

    notification.on('click', () => {
      const window = getWindow();
      noteUserActivation();
      if (window && !window.isDestroyed()) {
        if (window.isMinimized()) {
          window.restore();
        }
        window.show();
        window.focus();
      }
      const payload: OsNotificationClickEvent = { id: request.id };
      sendToWindow(window, IPC_CHANNELS.osNotificationClicked, payload);
      handleCampaignNotificationClick(request.id);
    });

    notification.on('close', () => {
      clearTimeout(retentionTimer);
      if (activeNotifications.get(key) === notification)
        activeNotifications.delete(key);
      const payload: OsNotificationCloseEvent = { id: request.id };
      sendToWindow(getWindow(), IPC_CHANNELS.osNotificationClosed, payload);
    });

    notification.on('failed', (_event, error) => {
      clearTimeout(retentionTimer);
      if (activeNotifications.get(key) === notification)
        activeNotifications.delete(key);
      const banners = teardown ? teardownBanners.get(sender.id) : undefined;
      if (banners?.get(request.id) === notification) banners.delete(request.id);
      // eslint-disable-next-line no-console
      console.error('[os-notifications] failed to display', error);
      onFailed?.(new Error(String(error)));
    });

    notification.show();
    // eslint-disable-next-line no-console
    console.log(
      `[os-notifications] shown: id=${request.id} title=${JSON.stringify(request.title)}`,
    );
    return { shown: true };
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[os-notifications] error showing notification', error);
    return { shown: false, reason: 'error' };
  }
}
