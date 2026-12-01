/**
 * The web portal's live toasts: the shared toast queue with the Portal's toast
 * shape and error recording.
 *
 * The store decides which toasts exist; the shared `ToastStack` that
 * `ToastHost` renders decides how long each stays up (holding the clock while
 * the stack is hovered or focused), shows three at a time with the rest
 * waiting behind them, and reports expiry back through `dismiss`.
 * {@link toastLifetimeMs} is the lifetime it uses, the same as the desktop's.
 * A repeated toast replaces the one it repeats. A store that is reset on
 * account replacement keeps nothing to show in the next account.
 *
 * One store per host. `RemoteControlShell` owns it; `ToastHost` renders it.
 */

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
  /**
   * Runs on activation; the host dismisses the toast afterwards. Return a
   * promise for work that takes a while (`Try again` on a failed action): the
   * button spins inside its capsule until it settles, then the toast closes.
   */
  readonly run: () => unknown;
  /** The label while a returned promise runs (`Trying again…`). */
  readonly busyLabel?: string;
}

export interface Toast {
  readonly id: string;
  readonly type: ToastType;
  /** The headline, on its own line above the message. */
  readonly title?: string;
  readonly message: string;
  /** Sensitive sharing audience text must not enter session replay. */
  readonly blockMessageFromReplay?: boolean;
  readonly action?: ToastAction;
  /**
   * A link the toast offers through the shared Copy link button. It is only
   * ever copied by that click, never automatically.
   */
  readonly link?: string;
  /**
   * Opens what the toast is about (a cloud chat waiting on the user); the
   * whole card activates it and the host dismisses the toast afterwards.
   */
  readonly openTarget?: () => void;
  /** A visible toast with the same key is replaced. */
  readonly key?: string;
  /**
   * Makes this a background failure: it links to its origin and carries the
   * shared error. Its producer already recorded it.
   */
  readonly failure?: ToastFailure;
}

export type ToastInput = Omit<Toast, 'id'>;

/**
 * How long a toast stays up while nobody is looking at the stack: a failure
 * or a warning stays until it is closed, a success leaves after 6 s, an
 * update after 8 s, one that opens a waiting chat after 15 s, and one with a
 * link to copy stays a minute.
 */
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
    // A repeat shows the same headline and message.
    identity: (toast) =>
      `${defaultToastIdentity(toast)}\u0000${toast.title ?? ''}`,
    onAdd: (toast): void => {
      if (toast.type !== 'error' || toast.failure !== undefined) return;
      // Reported once the root layout's WebSurfacedErrorRecording has mounted
      // (see docs/app-errors.md).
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
