import {
  createToastQueue,
  defaultToastIdentity,
  HELD_TOAST_LIFETIME_MS,
  INFO_TOAST_LIFETIME_MS,
  OPEN_TARGET_TOAST_LIFETIME_MS,
  recordSurfacedError,
  toastQueueLifetimeMs,
  type ToastFailure,
  type ToastQueue,
  type ToastType as QueuedToastType,
} from '@canopy/ui-shared/lib';

export { TOAST_INTENT } from '@canopy/ui-shared/lib';

export type ToastType = QueuedToastType;

export interface ToastAction {
  readonly label: string;
  readonly run: () => unknown;
  readonly busyLabel?: string;
}

export interface Toast {
  readonly id: string;
  readonly type: ToastType;
  readonly title?: string;
  readonly message: string;
  readonly blockMessageFromReplay?: boolean;
  readonly action?: ToastAction;
  readonly link?: string;
  readonly openTarget?: () => void;
  readonly key?: string;
  readonly failure?: ToastFailure;
}

export type ToastInput = Omit<Toast, 'id'>;

export function toastLifetimeMs(
  toast: Pick<Toast, 'link' | 'openTarget' | 'type'>,
): number {
  return toastQueueLifetimeMs(
    toast.type,
    INFO_TOAST_LIFETIME_MS,
    toast.link !== undefined
      ? HELD_TOAST_LIFETIME_MS
      : toast.openTarget !== undefined
        ? OPEN_TARGET_TOAST_LIFETIME_MS
        : undefined,
  );
}

export type ToastStore = ToastQueue<ToastInput>;

export function createToastStore(): ToastStore {
  return createToastQueue<ToastInput>({
    identity: (toast) =>
      `${defaultToastIdentity(toast)}\u0000${toast.title ?? ''}`,
    onAdd: (toast): void => {
      if (toast.type !== 'error' || toast.failure !== undefined) return;
      recordSurfacedError({
        chokePoint: 'toast',
        surface: 'toast',
        text: toast.message,
        ...(toast.blockMessageFromReplay === undefined
          ? {}
          : { textIsSensitive: toast.blockMessageFromReplay }),
      });
    },
  });
}
