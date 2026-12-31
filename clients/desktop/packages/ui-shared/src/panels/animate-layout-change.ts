/**
 * Animates a panel grid from its current arrangement to the one `change`
 * leaves it in, for opening and closing a panel group (the Side Panel, the
 * Bottom Drawer).
 *
 * The split views place each panel in an absolutely positioned
 * `.split-view-view` with inline offsets and sizes, set synchronously while
 * the grid lays out. Every panel's box is read before and after `change`, and
 * each one that moved animates from the old box to the new one with the Web
 * Animations API, so the inline styles stay exactly what the engine wrote.
 * A panel the change hides is kept on screen (`data-layout-leaving`) while it
 * shrinks toward its far edge; a panel it shows grows from its far edge.
 * Dividers stay hidden until the boxes settle. Reduced motion skips all of it.
 *
 * `animate: false` lays the grid out at once: it first ends any open or close
 * still running on the grid, so nothing keeps sliding toward the old layout.
 * Run inside an animated change on the same grid (a store subscriber reacting
 * to it, such as a chat switch), it makes that whole change instant too: a
 * slide around panels that already jumped would pull shared edges apart.
 */

/** How long an open or close takes, in milliseconds. */
export const PANEL_LAYOUT_ANIMATION_MS = 200;

const EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const VIEW_SELECTOR = '.split-view-view';
const VISIBLE_CLASS = 'split-view-view-visible';
/** Set on the grid's root while its boxes animate. */
export const PANEL_LAYOUT_ANIMATING_ATTRIBUTE = 'data-layout-animating';
/**
 * Dispatched on the grid's window when an animated open or close starts, so
 * a page drawn above the app (a Browser pane's native view) can stand still
 * until the boxes settle.
 */
export const PANEL_LAYOUT_ANIMATION_EVENT = 'canopy-panel-layout-animation';
/**
 * Dispatched on the grid's window when a running open or close is ended early
 * (an instant change laid the grid out), so a page drawn above the app need
 * not wait out the slide it was told about.
 */
export const PANEL_LAYOUT_ANIMATION_SETTLED_EVENT =
  'canopy-panel-layout-animation-settled';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
  visible: boolean;
}

function readBox(element: HTMLElement): Box {
  const px = (value: string, fallback: number): number => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    left: px(element.style.left, 0),
    top: px(element.style.top, 0),
    width: px(element.style.width, element.offsetWidth),
    height: px(element.style.height, element.offsetHeight),
    visible: element.classList.contains(VISIBLE_CLASS),
  };
}

function sameBox(a: Box, b: Box): boolean {
  return (
    a.visible === b.visible &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

/** The keyframe properties a box animates: only the axes it lays out on. */
function frame(box: Box, horizontal: boolean): Keyframe {
  return horizontal
    ? { left: `${box.left}px`, width: `${box.width}px` }
    : { top: `${box.top}px`, height: `${box.height}px` };
}

/** Its box squeezed to nothing at its far edge on the axis it lays out on. */
function shut(box: Box, horizontal: boolean): Box {
  return horizontal
    ? { ...box, left: box.left + box.width, width: 0 }
    : { ...box, top: box.top + box.height, height: 0 };
}

/**
 * The newest transition on each grid, with every panel any of its unfinished
 * transitions kept drawn. A quick open-then-close starts a second transition
 * before the first settles; only the newest one clears the marks, so the first
 * one's cleanup cannot cut the second short.
 */
interface Transition {
  leaving: Set<HTMLElement>;
  /** Every animation its unfinished transitions started, to end them early. */
  animations: Animation[];
}
const latestTransitions = new WeakMap<HTMLElement, Transition>();

/** An animated change on a grid, from before its change runs until after. */
interface Measurement {
  /** An instant change ran inside it, so it lays out at once too. */
  instant: boolean;
}
const measuring = new WeakMap<HTMLElement, Set<Measurement>>();

function readBoxes(root: HTMLElement): Map<HTMLElement, Box> {
  const boxes = new Map<HTMLElement, Box>();
  root.querySelectorAll<HTMLElement>(VIEW_SELECTOR).forEach((element) => {
    boxes.set(element, readBox(element));
  });
  return boxes;
}

/**
 * Runs `change` with no animation, and makes any animated change measuring
 * the same grid around it instant as well.
 */
function changeAtOnce<T>(root: HTMLElement, change: () => T): T {
  settlePanelLayoutAnimation(root);
  for (const measurement of measuring.get(root) ?? []) {
    measurement.instant = true;
  }
  return change();
}

function prefersReducedMotion(view: Window): boolean {
  return (
    typeof view.matchMedia === 'function' &&
    view.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** Ends `root`'s running open or close at once, as if it had settled. */
function settlePanelLayoutAnimation(root: HTMLElement): void {
  const transition = latestTransitions.get(root);
  if (transition === undefined) return;
  latestTransitions.delete(root);
  for (const animation of transition.animations) animation.cancel();
  for (const element of transition.leaving)
    element.removeAttribute('data-layout-leaving');
  root.removeAttribute(PANEL_LAYOUT_ANIMATING_ATTRIBUTE);
  const view = root.ownerDocument.defaultView;
  view?.dispatchEvent(new view.Event(PANEL_LAYOUT_ANIMATION_SETTLED_EVENT));
}

export function animatePanelLayoutChange<T>(
  root: HTMLElement | null | undefined,
  change: () => T,
  options?: { readonly animate?: boolean },
): T {
  if (root && options?.animate === false) return changeAtOnce(root, change);
  const view = root?.ownerDocument.defaultView;
  if (
    !root ||
    !view ||
    typeof root.animate !== 'function' ||
    prefersReducedMotion(view)
  ) {
    return change();
  }
  const before = readBoxes(root);
  const measurement: Measurement = { instant: false };
  let active = measuring.get(root);
  if (active === undefined) {
    active = new Set();
    measuring.set(root, active);
  }
  active.add(measurement);
  let result: T;
  try {
    result = change();
  } finally {
    active.delete(measurement);
  }
  if (measurement.instant) return result;
  const animations: Animation[] = [];
  const previous = latestTransitions.get(root);
  const transition: Transition = {
    leaving: new Set(previous?.leaving),
    animations: [...(previous?.animations ?? [])],
  };
  root.querySelectorAll<HTMLElement>(VIEW_SELECTOR).forEach((element) => {
    const from = before.get(element);
    const to = readBox(element);
    if (!from || sameBox(from, to)) return;
    const horizontal = element.style.width !== '';
    const options: KeyframeAnimationOptions = {
      duration: PANEL_LAYOUT_ANIMATION_MS,
      easing: EASING,
    };
    if (from.visible && !to.visible) {
      // Hidden by the change: keep it drawn while it closes.
      element.setAttribute('data-layout-leaving', '');
      transition.leaving.add(element);
      animations.push(
        element.animate(
          [frame(from, horizontal), frame(shut(from, horizontal), horizontal)],
          options,
        ),
      );
    } else if (!from.visible && to.visible) {
      // Shown again, perhaps while an earlier transition was closing it.
      element.removeAttribute('data-layout-leaving');
      transition.leaving.delete(element);
      animations.push(
        element.animate(
          [frame(shut(to, horizontal), horizontal), frame(to, horizontal)],
          options,
        ),
      );
    } else if (to.visible) {
      animations.push(
        element.animate(
          [frame(from, horizontal), frame(to, horizontal)],
          options,
        ),
      );
    }
  });
  if (animations.length === 0) return result;
  transition.animations.push(...animations);
  latestTransitions.set(root, transition);
  root.setAttribute(PANEL_LAYOUT_ANIMATING_ATTRIBUTE, '');
  view.dispatchEvent(new view.Event(PANEL_LAYOUT_ANIMATION_EVENT));
  void Promise.allSettled(
    animations.map((animation) => animation.finished),
  ).then(() => {
    if (latestTransitions.get(root) !== transition) return;
    latestTransitions.delete(root);
    for (const element of transition.leaving)
      element.removeAttribute('data-layout-leaving');
    root.removeAttribute(PANEL_LAYOUT_ANIMATING_ATTRIBUTE);
  });
  return result;
}
