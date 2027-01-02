import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import type {
  InAppNotificationPlacement,
  InAppNotificationPreferences,
  NotificationCategoryKey,
  OsNotificationCategorySound,
  OsNotificationClickEvent,
  OsNotificationCloseEvent,
  OsNotificationNamedSound,
  OsNotificationPreferences,
  OsNotificationTopLevelSound,
} from '@canopy/desktop-shared/types';
import { OS_NOTIFICATION_CLOSE_MAX_IDS } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import type { ToastCategory } from '@/stores/toastStore';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { noteOsNotificationOfferCompletion } from '@/lib/osNotificationOffer';

const CATEGORY_TO_PREF_KEY: Partial<
  Record<ToastCategory, NotificationCategoryKey>
> = {
  Chat: 'chat',
  Script: 'script',
  Hook: 'hook',
  'Git Commit': 'gitCommit',
  'Git Push': 'gitPush',
  'Git Pull': 'gitPush',
  'Git Merge': 'gitCommit',
  'PR Create': 'prCreate',
  'Split PR': 'prCreate',
  Pipeline: 'pipeline',
  Terminal: 'terminal',
  'Run Comment': 'runComment',
  'Bot Login': 'botLogin',
  'Bot Decision': 'botDecision',
};

export interface OsNotificationPayload {
  title: string;
  body: string;
  category?: ToastCategory;
  toastId?: string;
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  onClick?: () => void;
  silent?: boolean;
  sound?: OsNotificationNamedSound;
  agentCompletion?: boolean;
  visible?: boolean;
}

export function toastCategoryLabel(category: ToastCategory): string {
  return category === 'Pipeline' || category === 'Automation'
    ? WORKFLOW_ITEM_LABEL
    : category;
}

const OFFER_CATEGORIES: ReadonlySet<ToastCategory> = new Set<ToastCategory>([
  'Chat',
  'Pipeline',
]);

interface ResolvedSound {
  silent: boolean;
  sound?: OsNotificationNamedSound;
}

function resolveSoundFromTopLevel(
  value: OsNotificationTopLevelSound,
): ResolvedSound {
  if (value === 'None') return { silent: true };
  if (value === 'System') return { silent: false };
  return { silent: false, sound: value };
}

function resolveCategorySound(
  prefs: OsNotificationPreferences,
  categoryKey: keyof OsNotificationPreferences['categorySounds'],
): ResolvedSound {
  const raw: OsNotificationCategorySound = prefs.categorySounds[categoryKey];
  if (raw === 'Default') {
    return resolveSoundFromTopLevel(prefs.defaultSound);
  }
  return resolveSoundFromTopLevel(raw);
}

export interface OsNotificationNavigationTarget {
  projectId: string;
  worktreeId: string;
  chatId?: string;
}

interface VisibleContext {
  worktreeKey: string | null;
  chatId: string | null;
}

interface PendingNotification {
  onClick?: () => void;
  navigationTarget: OsNotificationNavigationTarget | null;
  firedAt: number;
}

let cachedOsPreferences: OsNotificationPreferences | null = null;
let cachedInAppPreferences: InAppNotificationPreferences | null = null;
let visibleContext: VisibleContext = { worktreeKey: null, chatId: null };
let navigationHandler:
  | ((target: OsNotificationNavigationTarget) => void)
  | null = null;
const inAppNotificationListeners = new Set<() => void>();

const pendingNotifications = new Map<string, PendingNotification>();
const PENDING_TTL_MS = 5 * 60 * 1000;
const pairedBanners = new Map<string, string>();
const PAIRED_BANNER_IDS = 4096;
registerPairedTeardown('pending OS notifications', (drops) => {
  for (const [id, entry] of pendingNotifications)
    if (drops(entry.navigationTarget?.projectId))
      pendingNotifications.delete(id);
  const closing: string[] = [];
  for (const [id, projectId] of pairedBanners)
    if (drops(projectId)) {
      pairedBanners.delete(id);
      closing.push(id);
    }
  for (let at = 0; at < closing.length; at += OS_NOTIFICATION_CLOSE_MAX_IDS)
    void window.api
      ?.closeOsNotifications?.(
        closing.slice(at, at + OS_NOTIFICATION_CLOSE_MAX_IDS),
      )
      .catch(reportClientAppError);
});
let pendingSweepTimer: ReturnType<typeof setInterval> | null = null;
let clickListenerUnsubscribe: (() => void) | null = null;
let closeListenerUnsubscribe: (() => void) | null = null;
let notificationCounter = 0;

function generateNotificationId(): string {
  notificationCounter += 1;
  return `osn-${Date.now()}-${notificationCounter}`;
}

function sweepPending(): void {
  const now = Date.now();
  const expiredIds: string[] = [];
  pendingNotifications.forEach((entry, id) => {
    if (now - entry.firedAt > PENDING_TTL_MS) {
      expiredIds.push(id);
    }
  });
  for (const id of expiredIds) {
    pendingNotifications.delete(id);
  }
  if (pendingNotifications.size === 0 && pendingSweepTimer) {
    clearInterval(pendingSweepTimer);
    pendingSweepTimer = null;
  }
}

function ensureSweepTimer(): void {
  if (pendingSweepTimer || typeof setInterval === 'undefined') return;
  pendingSweepTimer = setInterval(sweepPending, PENDING_TTL_MS);
  if (
    typeof pendingSweepTimer === 'object' &&
    'unref' in pendingSweepTimer &&
    typeof pendingSweepTimer.unref === 'function'
  ) {
    pendingSweepTimer.unref();
  }
}

function ensureEventSubscriptions(): void {
  if (typeof window === 'undefined' || !window.api) return;

  if (!clickListenerUnsubscribe && window.api.onOsNotificationClicked) {
    clickListenerUnsubscribe = window.api.onOsNotificationClicked(
      (event: OsNotificationClickEvent) => {
        const entry = pendingNotifications.get(event.id);
        if (!entry) return;
        pendingNotifications.delete(event.id);
        if (entry.onClick) {
          entry.onClick();
          return;
        }
        if (entry.navigationTarget) {
          navigationHandler?.(entry.navigationTarget);
        }
      },
    );
  }

  if (!closeListenerUnsubscribe && window.api.onOsNotificationClosed) {
    closeListenerUnsubscribe = window.api.onOsNotificationClosed(
      (event: OsNotificationCloseEvent) => {
        pendingNotifications.delete(event.id);
      },
    );
  }
}

export function refreshOsNotificationPrefs(
  next: OsNotificationPreferences,
): void {
  cachedOsPreferences = next;
}

export function refreshInAppNotificationPrefs(
  next: InAppNotificationPreferences,
): void {
  cachedInAppPreferences = next;
  inAppNotificationListeners.forEach((listener) => {
    listener();
  });
}

export function subscribeToInAppNotificationPrefs(
  listener: () => void,
): () => void {
  inAppNotificationListeners.add(listener);
  return (): void => {
    inAppNotificationListeners.delete(listener);
  };
}

export function whenInAppNotificationPrefsLoaded(run: () => void): () => void {
  if (cachedInAppPreferences !== null) {
    run();
    return (): void => undefined;
  }
  const unsubscribe = subscribeToInAppNotificationPrefs(() => {
    unsubscribe();
    run();
  });
  return unsubscribe;
}

export function getInAppNotificationPlacement():
  | InAppNotificationPlacement
  | undefined {
  return cachedInAppPreferences?.placement;
}

export function shouldShowInAppNotification(category: ToastCategory): boolean {
  const prefs = cachedInAppPreferences;
  if (!prefs?.enabled) return false;

  const prefKey = CATEGORY_TO_PREF_KEY[category];
  if (!prefKey) return true;

  return prefs.categories[prefKey];
}

export function setVisibleContext(
  worktreeKey: string | null,
  chatId: string | null,
): void {
  visibleContext = { worktreeKey, chatId };
}

export function isWorktreeKeyVisible(worktreeKey: string): boolean {
  return visibleContext.worktreeKey === worktreeKey;
}

export function setOsNotificationNavigationHandler(
  handler: ((target: OsNotificationNavigationTarget) => void) | null,
): void {
  navigationHandler = handler;
}

function composePayloadWorktreeKey(
  payload: OsNotificationPayload,
): string | null {
  if (payload.projectId && payload.worktreeId) {
    return `${payload.projectId}/${payload.worktreeId}`;
  }
  return null;
}

function isAlreadyVisible(payload: OsNotificationPayload): boolean {
  if (payload.visible !== undefined) return payload.visible;
  const payloadWorktreeKey = composePayloadWorktreeKey(payload);

  if (payload.chatId) {
    return (
      visibleContext.chatId === payload.chatId &&
      visibleContext.worktreeKey === payloadWorktreeKey
    );
  }

  if (payloadWorktreeKey) {
    return visibleContext.worktreeKey === payloadWorktreeKey;
  }

  return true;
}

function buildNavigationTarget(
  payload: OsNotificationPayload,
): OsNotificationNavigationTarget | null {
  if (!payload.projectId || !payload.worktreeId) return null;
  return {
    projectId: payload.projectId,
    worktreeId: payload.worktreeId,
    chatId: payload.chatId,
  };
}

function isWindowFocused(): boolean {
  if (typeof document === 'undefined') return false;
  return typeof document.hasFocus === 'function' ? document.hasFocus() : false;
}

function noteWithheldCompletion(
  payload: OsNotificationPayload,
  prefs: OsNotificationPreferences,
): void {
  if (payload.agentCompletion !== true) return;
  const category = payload.category;
  if (!category || !OFFER_CATEGORIES.has(category)) return;
  const prefKey = CATEGORY_TO_PREF_KEY[category];
  if (!prefKey || !prefs.categories[prefKey]) return;
  if (typeof document === 'undefined') return;
  if (document.body.dataset.rendererSurface !== 'main') return;
  noteOsNotificationOfferCompletion(isWindowFocused());
}

export function maybeFireOsNotification(payload: OsNotificationPayload): void {
  if (typeof window === 'undefined' || !window.api?.showOsNotification) {
    return;
  }

  const prefs = cachedOsPreferences;
  if (!prefs) return;
  if (!prefs.enabled) {
    noteWithheldCompletion(payload, prefs);
    return;
  }

  const category = payload.category;
  if (!category) return;

  const prefKey = CATEGORY_TO_PREF_KEY[category];
  if (!prefKey) return;
  if (!prefs.categories[prefKey]) return;

  if (prefs.skipWhenFocused && isWindowFocused() && isAlreadyVisible(payload)) {
    return;
  }

  ensureEventSubscriptions();
  ensureSweepTimer();

  const id = payload.toastId ?? generateNotificationId();
  const navigationTarget = buildNavigationTarget(payload);
  pendingNotifications.set(id, {
    onClick: payload.onClick,
    navigationTarget,
    firedAt: Date.now(),
  });
  const projectId = navigationTarget?.projectId;
  const paired =
    projectId !== undefined &&
    parseAuthorityQualifiedId(projectId)?.authority.kind === 'paired-computer';
  if (paired) {
    pairedBanners.set(id, projectId);
    const oldest = pairedBanners.keys().next().value;
    if (pairedBanners.size > PAIRED_BANNER_IDS && oldest)
      pairedBanners.delete(oldest);
  }

  const explicitSilent = payload.silent;
  const explicitSound = payload.sound;
  const resolved: ResolvedSound =
    explicitSilent !== undefined || explicitSound !== undefined
      ? { silent: explicitSilent ?? false, sound: explicitSound }
      : resolveCategorySound(prefs, prefKey);

  void window.api
    .showOsNotification({
      id,
      title: payload.title,
      body: payload.body,
      silent: resolved.silent,
      ...(resolved.sound ? { sound: resolved.sound } : {}),
      ...(paired ? { closeOnTeardown: true as const } : {}),
    })
    .then((response) => {
      if (!response.shown) {
        pendingNotifications.delete(id);
        pairedBanners.delete(id);
      }
    })
    .catch(() => {
      pendingNotifications.delete(id);
      pairedBanners.delete(id);
    });
}
