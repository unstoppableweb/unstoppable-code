import { IN_APP_NOTIFICATION_WIDTH_PX } from '../lib/notification-placement';

export type ToastSwipeSide = 'left' | 'right';
export type ToastSwipeEdge = 'top' | 'bottom';

export interface ToastSwipeOptions {
  readonly side: ToastSwipeSide;
  readonly edge: ToastSwipeEdge;
  readonly onDismiss: (toastId: string) => void;
  readonly onHold?: (toastId: string, held: boolean) => void;
}

export interface ToastSwipeGesture {
  move(step: number): void;
  wouldDismiss(): boolean;
  isPastLine(): boolean;
  end(inputEndedAt?: number): void;
  readonly ended: boolean;
}

export interface ToastSwipe {
  begin(card: HTMLElement): ToastSwipeGesture | null;
  detach(): void;
}

const DISMISS_FRACTION_X = 0.25;
const DISMISS_FRACTION_Y = 0.5;
const FLING_PX_PER_MS = 0.3;
const RUBBER_BAND = 0.55;
const POINTER_SLOP_PX = 6;
const VERTICAL_RATIO = 1.5;
const FRAME_MS = 16;
const VELOCITY_WINDOW_MS = 80;
const EXIT_MS: readonly [number, number] = [160, 320];
const SETTLE_MS = 180;
const MAX_OVERSCROLL_PX = 48;
const REFLOW_DELAY_MS = 0;
const FALLBACK_SIZE: Record<'x' | 'y', number> = {
  x: IN_APP_NOTIFICATION_WIDTH_PX,
  y: 72,
};
const EXIT_SHADOW_PX = 24;
const EXIT_CLEARANCE_PX = 32;

const CARD_SELECTOR = '[data-toast-stack-id]';
const INTERACTIVE_SELECTOR =
  'button,a,input,textarea,select,[role="button"],[contenteditable="true"],code,pre,samp,[data-selectable]';

type Axis = 'x' | 'y';

interface Sample {
  readonly t: number;
  readonly input: number;
}

interface Gesture {
  readonly card: HTMLElement;
  readonly axis: Axis;
  readonly size: number;
  input: number;
  readonly samples: Sample[];
  readonly hostDriven: boolean;
  ended: boolean;
}

interface PendingPointer {
  readonly card: HTMLElement;
  readonly pointerId: number;
  readonly downAt: number;
  readonly startX: number;
  readonly startY: number;
  axis: Axis | null;
  startInput: { x: number; y: number };
  readonly stop: () => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isElementNode(target: EventTarget | null): target is Element {
  return (
    target !== null &&
    'nodeType' in target &&
    target.nodeType === 1 &&
    'closest' in target &&
    typeof target.closest === 'function'
  );
}

export function toastSwipeRubberBand(input: number, size: number): number {
  if (input >= 0 || size <= 0) return input;
  const over = -input;
  const limit = Math.min(size, MAX_OVERSCROLL_PX);
  return -(1 - 1 / ((over * RUBBER_BAND) / limit + 1)) * limit;
}

function unRubberBand(shown: number, size: number): number {
  if (shown >= 0 || size <= 0) return shown;
  const limit = Math.min(size, MAX_OVERSCROLL_PX);
  const x = Math.min(-shown, limit * 0.99);
  return -((limit / RUBBER_BAND) * (1 / (1 - x / limit) - 1));
}

export function toastSwipeVelocity(
  samples: readonly Sample[],
  now: number,
): number {
  const recent = samples.filter((s) => s.t >= now - VELOCITY_WINDOW_MS);
  const last = recent[recent.length - 1];
  if (last === undefined) return 0;
  let direction = 0;
  let first = last;
  for (let i = recent.length - 2; i >= 0; i -= 1) {
    const sample = recent[i];
    const next = recent[i + 1];
    if (sample === undefined || next === undefined) break;
    const step = Math.sign(next.input - sample.input);
    if (step !== 0) {
      if (direction === 0) direction = step;
      else if (step !== direction) break;
    }
    first = sample;
  }
  if (first === last) return 0;
  return (last.input - first.input) / Math.max(now - first.t, 8);
}

export function toastSwipeDismisses(
  axis: Axis,
  offset: number,
  velocity: number,
  size: number,
): boolean {
  if (velocity <= -FLING_PX_PER_MS) return false;
  const far =
    offset >= size * (axis === 'x' ? DISMISS_FRACTION_X : DISMISS_FRACTION_Y);
  return far || (velocity >= FLING_PX_PER_MS && offset > 8);
}

type Easing = readonly [number, number, number, number];

function speedEase(slope: number, tail: readonly [number, number]): Easing {
  const s = clamp(slope, -2, 6);
  const x1 = s > 1 ? Math.min(0.3, 1 / s) : 0.3;
  return [x1, x1 * s, tail[0], tail[1]];
}

function easingCss([x1, y1, x2, y2]: Easing): string {
  return `cubic-bezier(${[x1, y1, x2, y2].map((v) => v.toFixed(3)).join(', ')})`;
}

export function toastSwipeEasingAt(
  [x1, y1, x2, y2]: Easing,
  x: number,
): number {
  const at = (a: number, b: number, t: number): number =>
    3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  const progress = clamp(x, 0, 1);
  let t = progress;
  for (let i = 0; i < 8; i += 1) {
    const error = at(x1, x2, t) - progress;
    const slope =
      3 * x1 * (1 - t) ** 2 +
      6 * (x2 - x1) * t * (1 - t) +
      3 * (1 - x2) * t * t;
    if (Math.abs(error) < 1e-4 || slope === 0) break;
    t = clamp(t - error / slope, 0, 1);
  }
  return at(y1, y2, t);
}

interface Settling {
  readonly axis: Axis;
  readonly from: number;
  readonly start: number;
  readonly duration: number;
  readonly easing: Easing;
}

function preventDefault(event: Event): void {
  event.preventDefault();
}

function prefersReducedMotion(view: Window | null): boolean {
  return (
    view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
  );
}

export function attachToastSwipe(
  host: HTMLElement,
  { side, edge, onDismiss, onHold }: ToastSwipeOptions,
): ToastSwipe {
  const sign: Record<Axis, number> = {
    x: side === 'right' ? 1 : -1,
    y: edge === 'bottom' ? 1 : -1,
  };
  const varName = (axis: Axis): string => `--toast-swipe-${axis}`;
  let gesture: Gesture | null = null;
  let pending: PendingPointer | null = null;
  let suppressClick = false;
  let detached = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const settleTimers = new WeakMap<
    HTMLElement,
    ReturnType<typeof setTimeout>
  >();
  const settlingCards = new Map<HTMLElement, Settling>();

  const later = (
    ms: number,
    run: () => void,
  ): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, ms);
    timers.add(timer);
    return timer;
  };

  const shownOf = (g: Gesture): number => toastSwipeRubberBand(g.input, g.size);

  const write = (g: Gesture): void => {
    g.card.style.setProperty(
      varName(g.axis),
      `${String(sign[g.axis] * shownOf(g))}px`,
    );
  };

  const clearSwipeState = (card: HTMLElement): void => {
    card.removeAttribute('data-swipe-dragging');
    card.removeAttribute('data-swipe-settling');
    card.style.removeProperty(varName('x'));
    card.style.removeProperty(varName('y'));
    card.style.removeProperty('--toast-swipe-ms');
    card.style.removeProperty('--toast-swipe-ease');
  };

  const begin = (
    card: HTMLElement,
    axis: Axis,
    hostDriven: boolean,
    since: number = performance.now(),
  ): Gesture => {
    const timer = settleTimers.get(card);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(timer);
    }
    const rect = card.getBoundingClientRect();
    const size =
      (axis === 'x' ? rect.width : rect.height) || FALLBACK_SIZE[axis];
    const settling = settlingCards.get(card);
    settlingCards.delete(card);
    const drawn =
      settling?.axis === axis
        ? settling.from *
          (1 -
            toastSwipeEasingAt(
              settling.easing,
              (performance.now() - settling.start) / settling.duration,
            ))
        : 0;
    card.removeAttribute('data-swipe-settling');
    card.setAttribute('data-swipe-dragging', '');
    const input = unRubberBand(drawn, size);
    const g: Gesture = {
      card,
      axis,
      size,
      input,
      samples: [{ t: since, input }],
      hostDriven,
      ended: false,
    };
    write(g);
    return g;
  };

  const track = (g: Gesture, input: number): void => {
    g.input = input;
    g.samples.push({ t: performance.now(), input });
    if (g.samples.length > 32) g.samples.shift();
    write(g);
  };

  const exit = (g: Gesture, velocity: number): void => {
    const { card, axis } = g;
    const shown = shownOf(g);
    const view = card.ownerDocument.defaultView;
    const rect = card.getBoundingClientRect();
    let restToEdge = g.size + EXIT_CLEARANCE_PX;
    if (view !== null) {
      const drawnShift = sign[axis] * shown;
      if (axis === 'x') {
        restToEdge =
          sign.x === 1
            ? view.innerWidth - (rect.left - drawnShift)
            : rect.right - drawnShift;
      } else {
        restToEdge =
          sign.y === 1
            ? view.innerHeight - (rect.top - drawnShift)
            : rect.bottom - drawnShift;
      }
    }
    const target = Math.max(
      g.size + EXIT_CLEARANCE_PX,
      restToEdge + EXIT_SHADOW_PX,
    );
    const remaining = Math.max(target - shown, 1);
    const speed = Math.max(velocity, 0);
    const [min, max] = EXIT_MS;
    const duration = clamp(
      remaining / Math.max(speed * 0.6, remaining / max),
      min,
      max,
    );
    card.removeAttribute('data-swipe-dragging');
    card.style.setProperty('--toast-swipe-ms', `${duration.toFixed(0)}ms`);
    card.style.setProperty(
      '--toast-swipe-ease',
      easingCss(speedEase((speed * duration) / remaining, [0.55, 1])),
    );
    card.setAttribute('data-swipe-flung', '');
    card.style.setProperty(varName(axis), `${String(sign[axis] * target)}px`);
    const toastId = card.getAttribute('data-toast-stack-id');
    if (toastId === null) return;
    const delay = prefersReducedMotion(view)
      ? 0
      : Math.min(REFLOW_DELAY_MS, duration);
    setTimeout(() => onDismiss(toastId), delay);
  };

  const settle = (g: Gesture): void => {
    const { card, axis } = g;
    const shown = shownOf(g);
    card.removeAttribute('data-swipe-dragging');
    if (
      Math.abs(shown) < 0.5 ||
      prefersReducedMotion(card.ownerDocument.defaultView)
    ) {
      clearSwipeState(card);
      return;
    }
    const duration = SETTLE_MS;
    const easing: Easing = [0.22, 1, 0.36, 1];
    card.style.setProperty('--toast-swipe-ms', `${duration.toFixed(0)}ms`);
    card.style.setProperty('--toast-swipe-ease', easingCss(easing));
    card.setAttribute('data-swipe-settling', '');
    settlingCards.set(card, {
      axis,
      from: shown,
      start: performance.now(),
      duration,
      easing,
    });
    card.style.setProperty(varName(axis), '0px');
    settleTimers.set(
      card,
      later(duration + 20, () => {
        settleTimers.delete(card);
        settlingCards.delete(card);
        clearSwipeState(card);
      }),
    );
  };

  const finish = (
    g: Gesture,
    cancelled = false,
    inputEndedAt?: number,
  ): void => {
    if (g.ended) return;
    g.ended = true;
    if (gesture === g) gesture = null;
    const now = performance.now();
    const velocity = cancelled ? 0 : toastSwipeVelocity(g.samples, now);
    const decidingVelocity =
      cancelled || inputEndedAt === undefined
        ? velocity
        : toastSwipeVelocity(g.samples, Math.min(inputEndedAt, now));
    if (
      !cancelled &&
      toastSwipeDismisses(g.axis, shownOf(g), decidingVelocity, g.size)
    ) {
      exit(g, velocity);
    } else {
      settle(g);
    }
  };

  const controlHolds = new Map<() => void, number>();

  const watchDocument = (
    card: HTMLElement,
    doc: Document,
    onMoved: () => void,
  ): (() => void) => {
    const view = doc.defaultView;
    if (view === null) return (): void => undefined;
    let frame = 0;
    const check = (): void => {
      if (card.ownerDocument !== doc || !card.isConnected) {
        frame = 0;
        onMoved();
        return;
      }
      frame = view.requestAnimationFrame(check);
    };
    frame = view.requestAnimationFrame(check);
    return (): void => {
      if (frame !== 0) view.cancelAnimationFrame(frame);
      frame = 0;
    };
  };

  const holdWhilePressed = (card: HTMLElement, pointerId: number): void => {
    const toastId = card.getAttribute('data-toast-stack-id');
    if (toastId === null || onHold === undefined) return;
    const doc = card.ownerDocument;
    const onRelease = (event: PointerEvent): void => {
      if (event.pointerId === pointerId) release();
    };
    const release = (): void => {
      stopWatching();
      doc.removeEventListener('pointerup', onRelease, true);
      doc.removeEventListener('pointercancel', onRelease, true);
      controlHolds.delete(release);
      onHold(toastId, false);
    };
    doc.addEventListener('pointerup', onRelease, true);
    doc.addEventListener('pointercancel', onRelease, true);
    const stopWatching = watchDocument(card, doc, release);
    controlHolds.set(release, pointerId);
    onHold(toastId, true);
  };

  const cancelStalePresses = (): void => {
    for (const release of Array.from(controlHolds.keys())) release();
    const p = pending;
    if (p === null) return;
    pending = null;
    p.stop();
    const g = gesture;
    if (g === null || g.hostDriven) return;
    gesture = null;
    g.ended = true;
    settle(g);
  };

  const onHostRelease = (event: PointerEvent): void => {
    onPointerEnd(event);
    for (const [release, pointerId] of Array.from(controlHolds)) {
      if (pointerId === event.pointerId) release();
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !isElementNode(event.target)) return;
    const card = event.target.closest<HTMLElement>(CARD_SELECTOR);
    if (card === null || !host.contains(card)) return;
    cancelStalePresses();
    if (event.target.closest(INTERACTIVE_SELECTOR)) {
      holdWhilePressed(card, event.pointerId);
      return;
    }
    if (gesture !== null || pending !== null) return;
    if (
      card.hasAttribute('data-swipe-flung') ||
      card.hasAttribute('data-ending-style')
    ) {
      return;
    }
    const doc = card.ownerDocument;
    doc.addEventListener('selectstart', preventDefault, true);
    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('pointerup', onPointerEnd, true);
    doc.addEventListener('pointercancel', onPointerEnd, true);
    const toastId = card.getAttribute('data-toast-stack-id');
    if (toastId !== null) onHold?.(toastId, true);
    const stopWatching = watchDocument(card, doc, cancelStalePresses);
    pending = {
      card,
      pointerId: event.pointerId,
      downAt: performance.now(),
      startX: event.clientX,
      startY: event.clientY,
      axis: null,
      startInput: { x: 0, y: 0 },
      stop: (): void => {
        stopWatching();
        doc.removeEventListener('selectstart', preventDefault, true);
        doc.removeEventListener('pointermove', onPointerMove, true);
        doc.removeEventListener('pointerup', onPointerEnd, true);
        doc.removeEventListener('pointercancel', onPointerEnd, true);
        if (toastId !== null) onHold?.(toastId, false);
      },
    };
  };

  const onPointerMove = (event: PointerEvent): void => {
    const p = pending;
    if (p === null || event.pointerId !== p.pointerId) return;
    const dx = event.clientX - p.startX;
    const dy = event.clientY - p.startY;
    if (p.axis === null && Math.hypot(dx, dy) >= POINTER_SLOP_PX) {
      p.axis = Math.abs(dy) > Math.abs(dx) * VERTICAL_RATIO ? 'y' : 'x';
      if (gesture !== null && gesture.axis !== p.axis) {
        const wrong = gesture;
        gesture = null;
        wrong.card.style.removeProperty(varName(wrong.axis));
      }
      try {
        p.card.setPointerCapture(event.pointerId);
      } catch {}
    }
    const axis = p.axis ?? 'x';
    if (gesture === null) {
      gesture = begin(p.card, axis, false, p.downAt);
      p.startInput[axis] = gesture.input;
    } else if (gesture.hostDriven) {
      return;
    }
    event.preventDefault();
    const delta = axis === 'x' ? dx : dy;
    track(gesture, p.startInput[axis] + sign[axis] * delta);
  };

  const onPointerEnd = (event: PointerEvent): void => {
    const p = pending;
    if (p === null || event.pointerId !== p.pointerId) return;
    pending = null;
    p.stop();
    const g = gesture;
    if (g === null || g.hostDriven) return;
    if (p.axis === null) {
      gesture = null;
      g.ended = true;
      settle(g);
      return;
    }
    suppressClick = true;
    later(0, () => {
      suppressClick = false;
    });
    finish(g, event.type === 'pointercancel');
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (pending !== null && pending.axis !== null) event.preventDefault();
  };

  const onClick = (event: MouseEvent): void => {
    if (!suppressClick) return;
    event.stopPropagation();
    event.preventDefault();
  };

  host.addEventListener('pointerdown', onPointerDown);
  host.addEventListener('pointerup', onHostRelease);
  host.addEventListener('pointercancel', onHostRelease);
  host.addEventListener('click', onClick, true);
  host.addEventListener('touchmove', onTouchMove, { passive: false });

  return {
    begin(card: HTMLElement): ToastSwipeGesture | null {
      if (detached || gesture !== null || pending !== null) return null;
      if (!host.contains(card) || card.hasAttribute('data-swipe-flung'))
        return null;
      if (card.hasAttribute('data-ending-style')) return null;
      const g = begin(card, 'x', true, performance.now() - FRAME_MS);
      gesture = g;
      return {
        move(step: number): void {
          if (g.ended) return;
          track(g, g.input + step);
        },
        wouldDismiss(): boolean {
          return toastSwipeDismisses(
            'x',
            shownOf(g),
            toastSwipeVelocity(g.samples, performance.now()),
            g.size,
          );
        },
        isPastLine(): boolean {
          return toastSwipeDismisses('x', shownOf(g), 0, g.size);
        },
        end(inputEndedAt?: number): void {
          finish(g, false, inputEndedAt);
        },
        get ended(): boolean {
          return g.ended;
        },
      };
    },
    detach(): void {
      detached = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      host.removeEventListener('pointerdown', onPointerDown);
      host.removeEventListener('pointerup', onHostRelease);
      host.removeEventListener('pointercancel', onHostRelease);
      host.removeEventListener('click', onClick, true);
      host.removeEventListener('touchmove', onTouchMove);
      pending?.stop();
      for (const release of Array.from(controlHolds.keys())) release();
      if (gesture !== null) clearSwipeState(gesture.card);
      for (const card of settlingCards.keys()) clearSwipeState(card);
      settlingCards.clear();
      gesture = null;
      pending = null;
    },
  };
}
