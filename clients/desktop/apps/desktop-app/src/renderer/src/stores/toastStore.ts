import { isOrchestratorLabel, ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { brandText } from '@/lib/brand';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import type { AppError, AppErrorCode } from '@canopy/protocol/app-errors';
import type { FeedbackReportTelemetry } from '@canopy/protocol/feedback-report';
import {
  captureToastFailure,
  readRecordedToastFailure,
} from '@/lib/renderer-app-error';
import {
  maybeFireOsNotification,
  shouldShowInAppNotification,
  toastCategoryLabel,
} from '@/lib/osNotifications';
import {
  createToastQueue,
  defaultToastIdentity,
  HELD_TOAST_LIFETIME_MS,
  INFO_TOAST_LIFETIME_MS,
  OPEN_TARGET_TOAST_LIFETIME_MS,
  recordSurfacedError,
  toastQueueLifetimeMs,
  type ToastFailure,
  type ToastOrigin,
  type ToastType,
} from '@canopy/ui-shared/lib';
import type { ReactNode } from 'react';
import { create } from 'zustand';
import {
  isScopedNotificationDeliverable,
  type ScopedNotificationDescriptor,
} from './spaceNotificationStore';

export type ToastCategory =
  | 'Chat'
  | 'Script'
  | 'Hook'
  | 'Git Commit'
  | 'Git Push'
  | 'Git Pull'
  | 'Git Merge'
  | 'PR Create'
  | 'Split PR'
  | 'Pipeline'
  | 'Worktree'
  | 'Terminal'
  | 'Automation'
  | 'GitHub'
  | 'Run Comment'
  | 'Bot Login'
  | 'Bot Decision'
  | 'Account'
  | 'Privacy';

export interface ToastLink {
  url: string;
  signedIn?: boolean;
}

export interface ToastAction {
  label: ReactNode;
  testId?: string;
  onClick: () => unknown;
  busyLabel?: string;
  busy?: boolean;
  keepOpen?: boolean;
}

export interface ToastMeta {
  localSendNotice?: string;
  key?: string;
  messageContext?: string;
  category?: ToastCategory;
  workspaceName?: string;
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  link?: ToastLink;
  title?: string;
  action?: ToastAction;
  secondaryAction?: ToastAction;
  copyDetails?: string;
  persistent?: boolean;
  keepUntilDismissed?: boolean;
  forceInApp?: boolean;
  suppressOsNotification?: boolean;
  osNotificationBody?: string;
  blockMessageFromReplay?: boolean;
  notificationScope?: ScopedNotificationDescriptor;
  agentCompletion?: boolean;
  caught?: unknown;
}

export interface Toast {
  id: string;
  message: string;
  type: ToastType;
  onClick?: () => void;
  onDismiss?: () => void;
  createdAt: number;
  meta?: ToastMeta;
  key?: string;
  failure?: ToastFailure;
}

const MAX_NOTIFICATIONS = 50;
const UNCATEGORIZED_TOAST_CATEGORY: ToastCategory = 'Pipeline';

export function toastLifetimeMs(
  toast: Pick<Toast, 'meta' | 'type' | 'onClick'>,
): number {
  return toastQueueLifetimeMs(
    toast.type,
    toast.onClick === undefined
      ? INFO_TOAST_LIFETIME_MS
      : OPEN_TARGET_TOAST_LIFETIME_MS,
    toast.meta?.keepUntilDismissed === true
      ? 0
      : toast.meta?.persistent === true
        ? HELD_TOAST_LIFETIME_MS
        : undefined,
  );
}

function toastIdentity(toast: Omit<Toast, 'id'>): string {
  const meta = toast.meta;
  return [
    defaultToastIdentity(toast),
    meta?.title ?? '',
    meta?.category ?? '',
    meta?.projectId ?? '',
    meta?.worktreeId ?? '',
    meta?.chatId ?? '',
  ].join('\u0000');
}

const queue = createToastQueue<Omit<Toast, 'id'>>({ identity: toastIdentity });

export interface PinnedToastInput {
  id: string;
  message: string;
  type: Extract<ToastType, 'error' | 'warning'>;
  meta?: Pick<
    ToastMeta,
    | 'title'
    | 'action'
    | 'copyDetails'
    | 'blockMessageFromReplay'
    | 'messageContext'
    | 'projectId'
    | 'worktreeId'
  >;
  testId?: string;
  errorSource?: string;
  recorded?: boolean;
  displayErrorCode?: AppErrorCode;
  reference?: AppError;
  referenceRecorded?: boolean;
  hideReference?: boolean;
  onDismiss?: () => void;
}

export type PinnedToast = Toast & {
  readonly pinned?: true;
  readonly displayErrorCode?: AppErrorCode;
  readonly testId?: string;
  readonly reference?: AppError;
  readonly referenceTelemetry?: FeedbackReportTelemetry;
  readonly referenceSourceId?: string;
  readonly hideReference?: boolean;
};

let pinned: readonly PinnedToast[] = [];
let stackSnapshot: readonly PinnedToast[] = [];
let stackSources: readonly [readonly PinnedToast[], readonly Toast[]] = [
  pinned,
  [],
];
const pinnedListeners = new Set<() => void>();

function publishPinned(next: readonly PinnedToast[]): void {
  pinned = next;
  for (const listener of Array.from(pinnedListeners)) listener();
}

export function pinToast(input: PinnedToastInput): void {
  const previous = pinned.find((entry) => entry.id === input.id);
  const identifier = input.errorSource ?? input.testId ?? 'pinned';
  let reference: Pick<
    PinnedToast,
    'reference' | 'referenceTelemetry' | 'referenceSourceId'
  > = {};
  if (input.reference !== undefined) {
    if (
      previous?.referenceSourceId === input.reference.referenceId &&
      previous.reference !== undefined
    ) {
      reference = {
        reference: previous.reference,
        referenceSourceId: input.reference.referenceId,
        ...(previous.referenceTelemetry === undefined
          ? {}
          : { referenceTelemetry: previous.referenceTelemetry }),
      };
    } else {
      const { error, telemetry } =
        input.referenceRecorded === true
          ? readRecordedToastFailure(input.reference)
          : captureToastFailure(input.reference, identifier, true);
      reference = {
        reference: error,
        referenceSourceId: input.reference.referenceId,
        ...(telemetry === undefined ? {} : { referenceTelemetry: telemetry }),
      };
    }
  } else if (
    input.type === 'error' &&
    input.recorded !== true &&
    (previous?.message !== input.message ||
      previous?.displayErrorCode !== input.displayErrorCode)
  ) {
    recordSurfacedError({
      chokePoint: 'toast',
      identifier,
      surface: 'toast',
      ...(input.displayErrorCode === undefined
        ? {}
        : { displayErrorCode: input.displayErrorCode }),
      text: input.message,
      textIsSensitive: true,
    });
  }
  const entry: PinnedToast = {
    pinned: true,
    id: input.id,
    message: input.message,
    type: input.type,
    createdAt: previous?.createdAt ?? Date.now(),
    ...(input.meta === undefined ? {} : { meta: input.meta }),
    ...(input.testId === undefined ? {} : { testId: input.testId }),
    ...(input.displayErrorCode === undefined
      ? {}
      : { displayErrorCode: input.displayErrorCode }),
    ...reference,
    ...(input.hideReference === true ? { hideReference: true } : {}),
    ...(input.onDismiss === undefined
      ? {}
      : { onDismiss: runOnce(input.onDismiss) }),
  };
  publishPinned(
    previous === undefined
      ? [...pinned, entry]
      : pinned.map((existing) => (existing.id === input.id ? entry : existing)),
  );
}

export function unpinToast(id: string): void {
  if (!pinned.some((entry) => entry.id === id)) return;
  publishPinned(pinned.filter((entry) => entry.id !== id));
}

function dismissPinned(id: string): boolean {
  const entry = pinned.find((existing) => existing.id === id);
  if (entry === undefined) return false;
  entry.onDismiss?.();
  unpinToast(id);
  return true;
}

export const toastStack = {
  subscribe: (listener: () => void): (() => void) => {
    pinnedListeners.add(listener);
    const unsubscribe = queue.subscribe(listener);
    return (): void => {
      pinnedListeners.delete(listener);
      unsubscribe();
    };
  },
  getSnapshot: (): readonly PinnedToast[] => {
    const toasts = queue.getSnapshot();
    if (stackSources[0] !== pinned || stackSources[1] !== toasts) {
      stackSources = [pinned, toasts];
      stackSnapshot = pinned.length === 0 ? toasts : [...pinned, ...toasts];
    }
    return stackSnapshot;
  },
};

export function resetToastStack(): void {
  queue.reset();
  publishPinned([]);
}

interface ToastHistoryState {
  notifications: Toast[];
  dismissToast: (id: string) => void;
  expireToast: (id: string) => void;
}

export const useToastStore = create<ToastHistoryState>((set, get) => ({
  notifications: [],
  dismissToast: (id): void => {
    if (dismissPinned(id)) return;
    const toast =
      toastStack.getSnapshot().find((entry) => entry.id === id) ??
      get().notifications.find((entry) => entry.id === id);
    toast?.onDismiss?.();
    queue.dismiss(id);
    set((state) => ({
      notifications: state.notifications.filter((n) => n.id !== id),
    }));
  },
  expireToast: (id): void => {
    if (dismissPinned(id)) return;
    queue.dismiss(id);
  },
}));

const revocationListeners = new Set<
  (revoked: (toast: Toast) => boolean) => void
>();

export function subscribeToastRevocations(
  listener: (revoked: (toast: Toast) => boolean) => void,
): () => void {
  revocationListeners.add(listener);
  return (): void => {
    revocationListeners.delete(listener);
  };
}

registerPairedTeardown('toasts and notification history', (drops) => {
  const names = (toast: Toast): boolean =>
    drops(toast.meta?.projectId) ||
    drops(toast.meta?.chatId) ||
    drops(toast.meta?.notificationScope?.projectId);
  revokeToasts(names);
});

export function revokeLocalSendNotice(id: string): void {
  revokeToasts((toast) => toast.meta?.localSendNotice === id);
}

export function revokeToastsByKey(key: string): void {
  revokeToasts((toast) => toast.meta?.key === key);
}

function revokeToasts(names: (toast: Toast) => boolean): void {
  for (const toast of queue.getSnapshot())
    if (names(toast)) queue.dismiss(toast.id);
  useToastStore.setState((state) => ({
    notifications: state.notifications.filter((entry) => !names(entry)),
  }));
  for (const listener of Array.from(revocationListeners)) listener(names);
}

let toastCounter = 0;

function runOnce(callback: () => void): () => void {
  let ran = false;
  return (): void => {
    if (ran) return;
    ran = true;
    callback();
  };
}

function createToastEntry(
  message: string,
  type: ToastType,
  onClick: (() => void) | undefined,
  meta: ToastMeta | undefined,
  onDismiss: (() => void) | undefined,
): Toast {
  return {
    id: `toast-${++toastCounter}`,
    ...(meta?.key === undefined ? {} : { key: meta.key }),
    message,
    type,
    onClick,
    onDismiss: onDismiss && runOnce(onDismiss),
    createdAt: Date.now(),
    meta,
  };
}

interface ToastGate {
  category: ToastCategory;
  showInApp: boolean;
  deliverable: boolean;
}

function readToastGate(meta: ToastMeta | undefined): ToastGate {
  const category = meta?.category ?? UNCATEGORIZED_TOAST_CATEGORY;
  const scope = meta?.notificationScope;
  return {
    category,
    showInApp:
      meta?.forceInApp === true || shouldShowInAppNotification(category),
    deliverable: !scope || isScopedNotificationDeliverable(scope),
  };
}

function rememberNotification(entry: Toast): void {
  useToastStore.setState((state) => ({
    notifications: [entry, ...state.notifications].slice(0, MAX_NOTIFICATIONS),
  }));
}

function deliverToast(
  entry: Toast,
  { category, showInApp, deliverable }: ToastGate,
): void {
  if (!deliverable) {
    if (showInApp) rememberNotification(entry);
    return;
  }
  if (showInApp) {
    rememberNotification(entry);
    queue.add(entry);
  }
  if (entry.meta?.suppressOsNotification === true) return;
  maybeFireOsNotification({
    title:
      category === 'Chat' &&
      entry.meta?.projectId === undefined &&
      isOrchestratorLabel(entry.meta?.workspaceName)
        ? ORCHESTRATOR_LABEL
        : (entry.meta?.title ??
          (entry.meta?.category === undefined
            ? brandText.appName
            : toastCategoryLabel(entry.meta.category))),
    body: entry.meta?.osNotificationBody ?? entry.message,
    category,
    toastId: entry.id,
    projectId: entry.meta?.projectId,
    worktreeId: entry.meta?.worktreeId,
    chatId: entry.meta?.chatId,
    onClick: entry.onClick,
    ...(entry.meta?.agentCompletion === true ? { agentCompletion: true } : {}),
  });
}

export function addToast(
  message: string,
  type: ToastType,
  onClick?: () => void,
  meta?: ToastMeta,
  onDismiss?: () => void,
): void {
  const hasCaught =
    meta !== undefined && Object.prototype.hasOwnProperty.call(meta, 'caught');
  const { caught, ...withoutCaught } = meta ?? {};
  const entryMeta = hasCaught ? withoutCaught : meta;
  const gate = readToastGate(entryMeta);
  const entry = createToastEntry(message, type, onClick, entryMeta, onDismiss);
  if (type === 'error') {
    recordSurfacedError({
      chokePoint: 'toast',
      identifier: meta?.category ?? 'uncategorized',
      ...(gate.deliverable && gate.showInApp
        ? { surface: 'toast' as const }
        : {}),
      ...(hasCaught
        ? { error: caught }
        : {
            text: message,
            textIsSensitive: true,
          }),
    });
  }
  deliverToast(entry, gate);
}

export interface FailureToastInput {
  message: string;
  error: AppError;
  origin: ToastOrigin;
  key?: string;
  meta?: ToastMeta;
}

export function addFailureToast({
  message,
  error,
  origin,
  key,
  meta,
}: FailureToastInput): void {
  const gate = readToastGate(meta);
  const { error: recorded, telemetry } = captureToastFailure(
    error,
    meta?.category ?? 'uncategorized',
    gate.deliverable && gate.showInApp,
  );
  deliverToast(
    {
      ...createToastEntry(message, 'error', origin.open, meta, undefined),
      ...(key === undefined ? {} : { key }),
      failure: {
        error: recorded,
        origin,
        ...(telemetry === undefined ? {} : { telemetry }),
      },
    },
    gate,
  );
}

export function clearFailureToast(key: string): void {
  queue.dismissKey(key);
}
