'use client';

import { Button, ControlButton } from '../primitives/Button';
import { Toast } from '@base-ui/react/toast';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type { InAppNotificationPlacement } from '../lib/notification-placement';
import { isPromiseLike } from '../lib/promise-like';
import type { NoticeIntent } from '../primitives/Notice';
import { attachToastSwipe, type ToastSwipe } from './toast-swipe';

export const TOAST_STACK_LIMIT = 3;

export const TOAST_CARD_SURFACE_CLASS = 'rounded-2xl bg-quaternary shadow-xl';

export interface ToastStackItem {
  readonly id: string;
  readonly intent: NoticeIntent;
  readonly timeoutMs: number;
}

export interface ToastActionButtonProps {
  readonly label: ReactNode;
  readonly run: () => unknown;
  readonly onDone: () => void;
  readonly busyLabel?: ReactNode;
  readonly actionKey?: string;
  readonly busy?: boolean;
  readonly 'data-testid'?: string;
}

const runningToastActions = new Set<string>();
const runningToastActionListeners = new Set<() => void>();

function setToastActionRunning(key: string, running: boolean): void {
  if (running) runningToastActions.add(key);
  else runningToastActions.delete(key);
  for (const listener of runningToastActionListeners) listener();
}

function subscribeToRunningToastActions(listener: () => void): () => void {
  runningToastActionListeners.add(listener);
  return (): void => {
    runningToastActionListeners.delete(listener);
  };
}

export function ToastActionButton({
  label,
  run,
  onDone,
  busyLabel,
  actionKey,
  busy: hostBusy = false,
  'data-testid': dataTestId,
}: ToastActionButtonProps): JSX.Element {
  const [ownBusy, setOwnBusy] = useState(false);
  const sharedBusy = useSyncExternalStore(
    subscribeToRunningToastActions,
    () => actionKey !== undefined && runningToastActions.has(actionKey),
    () => false,
  );
  const busy = ownBusy || sharedBusy || hostBusy;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  return (
    <Button
      size="sm"
      data-testid={dataTestId}
      loading={busy}
      loadingLabel={busyLabel}
      loadingSpinnerOnly
      busyAppearance="preserved"
      onClick={(event: MouseEvent<HTMLButtonElement>): void => {
        event.stopPropagation();
        if (busy) return;
        const result = run();
        if (!isPromiseLike(result)) {
          onDone();
          return;
        }
        setOwnBusy(true);
        if (actionKey !== undefined) setToastActionRunning(actionKey, true);
        const settle = (): void => {
          if (actionKey !== undefined) setToastActionRunning(actionKey, false);
          if (mounted.current) setOwnBusy(false);
          onDone();
        };
        Promise.resolve(result).then(settle, settle);
      }}
    >
      {label}
    </Button>
  );
}

interface ToastStackNoticeCard extends ToastStackItem {
  readonly dismiss: (() => void) | undefined;
  readonly content: ReactNode;
}

type ToastStackData<T extends ToastStackItem> =
  | { readonly kind: 'toast'; readonly item: T }
  | { readonly kind: 'notice'; readonly item: ToastStackNoticeCard };

function toastData<T extends ToastStackItem>(item: T): ToastStackData<T> {
  return { kind: 'toast', item };
}

function noticeData<T extends ToastStackItem>(
  item: ToastStackNoticeCard,
): ToastStackData<T> {
  return { kind: 'notice', item };
}

interface ToastStackNoticeHost {
  readonly show: (card: ToastStackNoticeCard) => void;
  readonly hide: (id: string) => void;
}

const ToastStackNoticeContext = createContext<ToastStackNoticeHost | null>(
  null,
);

const NO_NOTICE_CARDS: readonly ToastStackNoticeCard[] = [];

const keepOpenOnEscape: NonNullable<
  ComponentProps<typeof Toast.Root>['onKeyDown']
> = (event) => {
  if (event.key === 'Escape') event.preventBaseUIHandler();
};

export function useToastStackNotice(
  intent: NoticeIntent,
  dismiss: (() => void) | undefined,
  content: ReactNode,
): boolean {
  const host = useContext(ToastStackNoticeContext);
  const id = useId();
  useLayoutEffect(() => {
    host?.show({ id, intent, timeoutMs: 0, dismiss, content });
  }, [host, id, intent, dismiss, content]);
  useLayoutEffect(() => {
    if (host === null) return undefined;
    return (): void => host.hide(id);
  }, [host, id]);
  return host !== null;
}

export type ToastStackSwipeInput = (
  swipe: ToastSwipe,
  host: HTMLElement,
  side: ToastStackSide,
) => () => void;

export interface ToastStackProps<T extends ToastStackItem> {
  readonly toasts: readonly T[];
  readonly placement: InAppNotificationPlacement;
  readonly onClose: (id: string) => void;
  readonly renderToast: (toast: T) => ReactNode;
  readonly swipeInput?: ToastStackSwipeInput;
  readonly notices?: ReactNode;
  readonly noticesHidden?: boolean;
  readonly 'data-testid'?: string;
}

const NO_BASE_UI_SWIPE: never[] = [];

function sideOf(placement: InAppNotificationPlacement): ToastStackSide {
  return placement.endsWith('left') ? 'left' : 'right';
}

const TOAST_PEEK_PX = 8;
export type ToastStackSide = 'left' | 'right';

function isElementNode(target: EventTarget | null): target is Element {
  return (
    target !== null &&
    'nodeType' in target &&
    target.nodeType === 1 &&
    'closest' in target &&
    typeof target.closest === 'function'
  );
}

function isHTMLElementNode(active: Element | null): active is HTMLElement {
  return (
    active !== null &&
    active.nodeType === 1 &&
    'blur' in active &&
    typeof active.blur === 'function'
  );
}

function ToastStackSync<T extends ToastStackItem, I extends ToastStackItem>({
  toasts,
  dataOf,
  onClose,
}: {
  readonly toasts: readonly I[];
  readonly dataOf: (item: I) => ToastStackData<T>;
  readonly onClose: (id: string) => void;
}): null {
  const manager = Toast.useToastManager<ToastStackData<T>>();
  const { add, close, update } = manager;
  const shown = useRef(new Map<string, I>());
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const liveIds = new Set(toasts.map((toast) => toast.id));
    for (const id of Array.from(shown.current.keys())) {
      if (liveIds.has(id)) continue;
      shown.current.delete(id);
      close(id);
    }
    for (const toast of toasts) {
      const previous = shown.current.get(toast.id);
      if (previous === toast) continue;
      shown.current.set(toast.id, toast);
      if (previous !== undefined) {
        update(toast.id, { data: dataOf(toast) });
        continue;
      }
      const { id } = toast;
      add({
        id,
        type: toast.intent,
        timeout: toast.timeoutMs,
        priority: 'low',
        data: dataOf(toast),
        onClose: (): void => {
          if (shown.current.delete(id)) onCloseRef.current(id);
        },
      });
    }
  }, [toasts, dataOf, add, close, update]);

  return null;
}

interface ToastStackCardStyle extends CSSProperties {
  readonly '--canopy-toast-offset-y': string;
  readonly '--canopy-toast-index': number;
}

interface ToastStackSeat {
  readonly index: number;
  readonly offsetY: number;
  readonly hidden: boolean;
  readonly resting: boolean;
}

function seatToasts<T extends ToastStackItem>(
  toasts: readonly Toast.Root.ToastObject<ToastStackData<T>>[],
): ReadonlyMap<string, ToastStackSeat> {
  const live = toasts.filter((toast) => toast.transitionStatus !== 'ending');
  const conditions = live.filter(
    (toast) => toast.data?.kind === 'notice',
  ).length;
  let slots = Math.max(1, TOAST_STACK_LIMIT - conditions);
  const seats = new Map<string, ToastStackSeat>();
  let index = 0;
  let offsetY = 0;
  for (const toast of toasts) {
    const ending = toast.transitionStatus === 'ending';
    const ordinary = toast.data?.kind !== 'notice';
    const hidden = !ending && ordinary && slots === 0;
    const resting = !ending && !hidden;
    seats.set(toast.id, { index, offsetY, hidden, resting });
    if (!resting) continue;
    if (ordinary) slots -= 1;
    index += 1;
    offsetY += toast.height ?? 0;
  }
  return seats;
}

function ToastStackCards<T extends ToastStackItem>({
  placement,
  renderToast,
  swipeInput,
}: {
  readonly placement: InAppNotificationPlacement;
  readonly renderToast: (toast: T) => ReactNode;
  readonly swipeInput: ToastStackSwipeInput | undefined;
}): JSX.Element {
  const { toasts, close, update } = Toast.useToastManager<ToastStackData<T>>();
  const stackRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  const updateRef = useRef(update);
  const toastsRef = useRef(toasts);
  const swipeInputRef = useRef(swipeInput);
  useEffect(() => {
    closeRef.current = close;
    updateRef.current = update;
    toastsRef.current = toasts;
    swipeInputRef.current = swipeInput;
  });
  const side = sideOf(placement);
  const edge = placement.startsWith('top') ? 'top' : 'bottom';
  useEffect(() => {
    const host = stackRef.current;
    if (host === null) return undefined;
    const swipe = attachToastSwipe(host, {
      side,
      edge,
      onDismiss: (id) => closeRef.current(id),
      onHold: (id, held) => {
        const timeoutMs =
          toastsRef.current.find((toast) => toast.id === id)?.data?.item
            .timeoutMs ?? 0;
        if (timeoutMs > 0) {
          updateRef.current(id, { timeout: held ? 0 : timeoutMs });
        }
      },
    });
    const detachInput = swipeInputRef.current?.(swipe, host, side);
    return (): void => {
      detachInput?.();
      swipe.detach();
    };
  }, [side, edge]);
  const seats = seatToasts(toasts);
  const resting = toasts.filter(
    (toast) => seats.get(toast.id)?.resting === true,
  );
  const frontHeight = resting[0]?.height ?? 0;
  const reservedHeight =
    resting.length === 0
      ? 0
      : frontHeight + (resting.length - 1) * TOAST_PEEK_PX;

  return (
    <div
      ref={stackRef}
      className="canopy-toast-stack"
      style={{ height: `${String(reservedHeight)}px` }}
    >
      {toasts.map((toast) => {
        const seat = seats.get(toast.id);
        const { data } = toast;
        if (data === undefined || seat === undefined) return null;
        const style: ToastStackCardStyle = {
          '--canopy-toast-offset-y': `${String(seat.offsetY)}px`,
          '--canopy-toast-index': seat.index,
        };
        const closable =
          data.kind === 'toast' || data.item.dismiss !== undefined;
        return (
          <Toast.Root
            key={toast.id}
            toast={
              (toast.limited === true) === seat.hidden
                ? toast
                : { ...toast, limited: seat.hidden }
            }
            swipeDirection={NO_BASE_UI_SWIPE}
            data-testid="toast-stack-card"
            data-toast-stack-id={closable ? toast.id : undefined}
            data-toast-intent={data.item.intent}
            {...(closable ? {} : { onKeyDown: keepOpenOnEscape })}
            style={style}
            className={`canopy-toast focus-ring pointer-events-auto ${TOAST_CARD_SURFACE_CLASS}`}
          >
            <Toast.Content className="canopy-toast-content">
              {data.kind === 'toast'
                ? renderToast(data.item)
                : data.item.content}
            </Toast.Content>
          </Toast.Root>
        );
      })}
    </div>
  );
}

export function ToastStack<T extends ToastStackItem>({
  toasts,
  placement,
  onClose,
  renderToast,
  swipeInput,
  notices,
  noticesHidden = false,
  'data-testid': dataTestId,
}: ToastStackProps<T>): JSX.Element {
  const [noticeCards, setNoticeCards] = useState(NO_NOTICE_CARDS);
  const noticeHost = useMemo(
    (): ToastStackNoticeHost => ({
      show: (card): void => {
        setNoticeCards((cards) => {
          const shown = cards.find((each) => each.id === card.id);
          if (shown === undefined) return [...cards, card];
          if (
            shown.intent === card.intent &&
            shown.dismiss === card.dismiss &&
            shown.content === card.content
          )
            return cards;
          return cards.map((each) => (each.id === card.id ? card : each));
        });
      },
      hide: (id): void => {
        setNoticeCards((cards) => cards.filter((shown) => shown.id !== id));
      },
    }),
    [],
  );
  const closeNotice = (id: string): void => {
    const dismiss = noticeCards.find((card) => card.id === id)?.dismiss;
    if (dismiss === undefined) setNoticeCards((cards) => [...cards]);
    else dismiss();
  };
  return (
    <Toast.Provider limit={Number.POSITIVE_INFINITY}>
      <ToastStackSync<T, T>
        toasts={toasts}
        dataOf={toastData}
        onClose={onClose}
      />
      <ToastStackSync<T, ToastStackNoticeCard>
        toasts={noticesHidden ? NO_NOTICE_CARDS : noticeCards}
        dataOf={noticeData}
        onClose={closeNotice}
      />
      <ToastStackNoticeContext.Provider value={noticeHost}>
        {notices}
      </ToastStackNoticeContext.Provider>
      <Toast.Viewport
        data-testid={dataTestId}
        data-edge={placement.startsWith('top') ? 'top' : 'bottom'}
        data-side={sideOf(placement)}
        className="canopy-toast-viewport"
      >
        <ToastStackCards
          placement={placement}
          renderToast={renderToast}
          swipeInput={swipeInput}
        />
      </Toast.Viewport>
    </Toast.Provider>
  );
}

export function ToastStackTitle({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return <Toast.Title render={<span />}>{children}</Toast.Title>;
}

export function ToastStackDescription({
  children,
  onOverflowChange,
}: {
  readonly children: ReactNode;
  readonly onOverflowChange?: (overflowing: boolean) => void;
}): JSX.Element {
  const clampRef = useRef<HTMLSpanElement>(null);
  const onOverflowChangeRef = useRef(onOverflowChange);
  useEffect(() => {
    onOverflowChangeRef.current = onOverflowChange;
  });
  useEffect(() => {
    const element = clampRef.current;
    if (element === null || onOverflowChangeRef.current === undefined) return;
    const report = (): void => {
      onOverflowChangeRef.current?.(
        element.scrollHeight > element.clientHeight + 1,
      );
    };
    report();
    const resize =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(report);
    resize?.observe(element);
    const text =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(report);
    text?.observe(element, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return (): void => {
      resize?.disconnect();
      text?.disconnect();
    };
  }, []);
  return (
    <Toast.Description render={<span />}>
      <span ref={clampRef} className="line-clamp-3">
        {children}
      </span>
    </Toast.Description>
  );
}

export interface ToastStackActivatableCardProps {
  readonly onActivate?: () => void;
  readonly activateLabel: string;
  readonly blurFocusBeforeActivate?: boolean;
  readonly toastType: string;
  readonly children: ReactNode;
}

export function ToastStackActivatableCard({
  onActivate,
  activateLabel,
  blurFocusBeforeActivate = false,
  toastType,
  children,
}: ToastStackActivatableCardProps): JSX.Element {
  const clickable = onActivate !== undefined;
  const pointerListener = useRef<AbortController | null>(null);
  const pointerActivated = useRef(false);
  useEffect((): (() => void) => {
    return (): void => pointerListener.current?.abort();
  }, []);
  const activateCard = (card: HTMLElement): void => {
    const active = card.ownerDocument.activeElement;
    if (
      blurFocusBeforeActivate &&
      isHTMLElementNode(active) &&
      card.contains(active)
    ) {
      active.blur();
    }
    onActivate?.();
  };

  return (
    <div
      onPointerDown={
        clickable
          ? (event): void => {
              if (
                event.button !== 0 ||
                (isElementNode(event.target) &&
                  event.target.closest('button,a,input,textarea'))
              ) {
                return;
              }
              pointerListener.current?.abort();
              pointerActivated.current = false;
              const card = event.currentTarget;
              const pointerId = event.pointerId;
              const startX = event.clientX;
              const startY = event.clientY;
              const controller = new AbortController();
              pointerListener.current = controller;
              card.ownerDocument.addEventListener(
                'pointerup',
                (up): void => {
                  if (up.pointerId !== pointerId) return;
                  controller.abort();
                  if (Math.hypot(up.clientX - startX, up.clientY - startY) > 8)
                    return;
                  pointerActivated.current = true;
                  activateCard(card);
                  window.setTimeout(() => {
                    pointerActivated.current = false;
                  }, 0);
                },
                { signal: controller.signal },
              );
              card.ownerDocument.addEventListener(
                'pointercancel',
                () => controller.abort(),
                {
                  once: true,
                  signal: controller.signal,
                },
              );
            }
          : undefined
      }
      onClick={
        clickable
          ? (e): void => {
              if (pointerActivated.current) return;
              if (isElementNode(e.target) && e.target.closest('button')) {
                return;
              }
              activateCard(e.currentTarget);
            }
          : undefined
      }
      data-testid="toast-card"
      data-toast-type={toastType}
      className={`rounded-2xl ${clickable ? 'cursor-pointer has-[[data-toast-open]:focus-visible]:outline-2 has-[[data-toast-open]:focus-visible]:-outline-offset-2 has-[[data-toast-open]:focus-visible]:outline-line-focus' : ''}`}
    >
      {clickable && (
        <ControlButton
          type="button"
          data-toast-open=""
          aria-label={activateLabel}
          presentation="toast-keyboard-open"
          onClick={(e): void => {
            e.stopPropagation();
            if (blurFocusBeforeActivate) e.currentTarget.blur();
            onActivate();
          }}
        />
      )}
      {children}
    </div>
  );
}
