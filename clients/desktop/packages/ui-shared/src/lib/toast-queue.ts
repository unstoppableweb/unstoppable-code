import type { AppError } from '@canopy/protocol/app-errors';
import type { FeedbackReportTelemetry } from '@canopy/protocol/feedback-report';
import type { NoticeIntent } from '../primitives/Notice';
import { toastStackLifetimeMs } from './toast-lifetime';

export type ToastType = 'error' | 'info' | 'success' | 'warning';

export const TOAST_INTENT: Record<ToastType, NoticeIntent> = {
  error: 'destructive',
  warning: 'attention',
  success: 'positive',
  info: 'neutral',
};

export interface ToastOrigin {
  readonly label: string;
  readonly open: () => boolean | void;
}

export interface ToastFailure {
  readonly error: AppError;
  readonly origin: ToastOrigin;
  readonly telemetry?: FeedbackReportTelemetry;
}

export interface QueuedToast {
  readonly id: string;
  readonly type: ToastType;
  readonly message: string;
  readonly key?: string;
  readonly failure?: ToastFailure;
}

export type QueuedToastInput = Omit<QueuedToast, 'id'>;

export interface ToastQueueOptions<T extends QueuedToastInput> {
  readonly maxVisible?: number;
  readonly identity?: (toast: T) => string;
  readonly onAdd?: (toast: T & { readonly id: string }) => void;
}

export interface ToastQueue<T extends QueuedToastInput> {
  readonly getSnapshot: () => readonly (T & { readonly id: string })[];
  readonly subscribe: (listener: () => void) => () => void;
  readonly add: (toast: T & { readonly id?: string }) => string;
  readonly dismiss: (id: string) => void;
  readonly dismissKey: (key: string) => void;
  readonly reset: () => void;
}

const GENERATED_ID = /^toast-(\d+)$/;

export function defaultToastIdentity(toast: QueuedToastInput): string {
  return `${toast.type}\u0000${toast.message}`;
}

export function createToastQueue<T extends QueuedToastInput>({
  maxVisible,
  identity = defaultToastIdentity,
  onAdd,
}: ToastQueueOptions<T> = {}): ToastQueue<T> {
  let toasts: readonly (T & { readonly id: string })[] = [];
  const listeners = new Set<() => void>();
  let lastGeneratedId = 0;

  const publish = (next: readonly (T & { readonly id: string })[]): void => {
    toasts = next;
    for (const listener of Array.from(listeners)) listener();
  };

  return {
    getSnapshot: () => toasts,
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    add: (input): string => {
      const supplied = input.id;
      if (supplied !== undefined) {
        if (toasts.some((toast) => toast.id === supplied)) return supplied;
        const generated = GENERATED_ID.exec(supplied);
        if (generated !== null)
          lastGeneratedId = Math.max(lastGeneratedId, Number(generated[1]));
      }
      const id = supplied ?? `toast-${String(++lastGeneratedId)}`;
      const toast = { ...input, id };
      const same = identity(input);
      const retained = toasts.filter(
        (entry) =>
          entry.key !== input.key ||
          (input.key === undefined && identity(entry) !== same),
      );
      const next = [...retained, toast];
      publish(maxVisible === undefined ? next : next.slice(-maxVisible));
      onAdd?.(toast);
      return id;
    },
    dismiss: (id): void => {
      if (!toasts.some((toast) => toast.id === id)) return;
      publish(toasts.filter((toast) => toast.id !== id));
    },
    dismissKey: (key): void => {
      if (!toasts.some((toast) => toast.key === key)) return;
      publish(toasts.filter((toast) => toast.key !== key));
    },
    reset: (): void => {
      if (toasts.length === 0) return;
      publish([]);
    },
  };
}

export function toastQueueLifetimeMs(
  type: ToastType,
  defaultMs: number,
  holdMs?: number,
): number {
  return toastStackLifetimeMs(TOAST_INTENT[type], defaultMs, holdMs);
}
