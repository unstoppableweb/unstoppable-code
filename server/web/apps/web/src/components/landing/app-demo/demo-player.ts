/**
 * Plays a demo in an app window's shadow root: a person working in the app
 * while the visitor watches. No app code runs. The window starts as its still
 * picture (`./generated/snapshot.generated.ts`); this module, loaded after
 * the window mounts, steps it through captured states of the real app
 * (`./generated/demo.generated.ts`) following a timeline
 * (`./demo-timelines.ts`).
 *
 * Rebuilt on 2026-12-03 (Daniil: "fully rebuilt, to make the demos cleaner",
 * "smooth and closer to real behaviour of the app without bubbles that are
 * jumping"). What moves is only what moves in the app's own chat:
 * - a change of state is applied in place, at once, as the app re-renders:
 *   a message appears at the end of the transcript, a status changes where
 *   it is, a menu opens. Nothing fades between states, glides to a new place
 *   or eases in; each state is the real app's DOM, so its own CSS
 *   transitions and animations (a menu's entry, spinners, the "Thinking"
 *   shimmer) run as they do there;
 * - the transcript stays at its end: when its content grows, it scrolls
 *   there smoothly (`pinned`), one scroll offset on one element;
 * - the answer arrives as the app streams text: in 32 ms beats, each new
 *   stretch fading in over 180 ms;
 * - the running turn's "Working for 3s" ticks every second;
 * - the composer shows a caret as the browser draws one, and the pointer
 *   puts the app's own hover, press and focus styles on what it points at.
 *
 * It plays once and stays on its last frame; `onEnd` then lets the page show
 * Replay, which starts again from the first view (it fades in, so the reset
 * is not seen as content jumping). The clock only runs while the window is
 * on screen, the tab is visible, and no other window on the page is more in
 * view. With reduced motion the last state shows at once, with no pointer.
 */
import { applyPatch, restTranscript, type DemoData } from './demo-patch';
import type { DemoStep } from './demo-timelines';

/** A demo: its captured changes of state and its timeline. */
export interface DemoScript {
  readonly data: DemoData;
  readonly timeline: readonly DemoStep[];
}

export interface DemoOptions {
  /**
   * Reduced motion: the demo's last state, shown at once (no pointer, no
   * typing, no fades), and no `onEnd`.
   */
  readonly instant?: boolean;
  /** Called once the demo has played through. */
  readonly onEnd?: () => void;
}

/** The state a window shows before its demo when the data names none. */
const DEFAULT_START = 'start';

/**
 * One demo plays at a time on a page: of the windows on screen, the one most
 * in view (the first, when equal). The others hold their clocks.
 */
const ON_SCREEN = new Map<symbol, number>();
/** The window's share that must be on screen for the demo to run. */
const VISIBLE_RATIO = 0.35;

function leads(me: symbol): boolean {
  let best: symbol | null = null;
  let ratio = 0;
  for (const [id, share] of ON_SCREEN) {
    if (share >= VISIBLE_RATIO && (best === null || share > ratio)) {
      best = id;
      ratio = share;
    }
  }
  return best === me;
}

/** Each window's first view, for replays. */
const PRISTINE = new WeakMap<ShadowRoot, DocumentFragment>();

/**
 * The newer macOS pointer (Daniil, 2026-12-01): the arrowhead alone, no tail,
 * with rounded corners, inverted (white with a dark edge) so it reads as the
 * demo's own pointer on the dark window. Its tip is at (1.5, 1.5) of the
 * drawing; `CURSOR_SCALE` makes it a quarter bigger than drawn. A soft
 * white halo sits behind it, under the dark edge shadow, so it reads on the
 * dark window as a gentle glow, not a blur (Daniil, 2026-12-02: white glow).
 * Inside the window's shadow root, which is a picture of the desktop app, so
 * its colors are the picture's, not the page's tokens.
 */
const CURSOR_SVG =
  '<svg width="18" height="20" viewBox="0 0 18 20" style="display:block;overflow:visible;filter:drop-shadow(0 0 6px rgb(255 255 255 / .4)) drop-shadow(0 0 2px rgb(255 255 255 / .3)) drop-shadow(0 1px 2px rgb(0 0 0 / .4))"><path d="M1.5 1.5v15.6l4.3-4.1h7.1L1.5 1.5z" fill="#fff" stroke="#000" stroke-opacity=".85" stroke-width="1.25" stroke-linejoin="round"/></svg>';
const CURSOR_TIP = 1.5;
const CURSOR_SCALE = 1.25;
/**
 * The pointer's tilt: it leans against its travel as it speeds up and swings
 * back past upright as it stops, a damped spring driven by its acceleration.
 * Never more than `TILT_MAX_DEG`, always about the tip.
 */
const TILT_MAX_DEG = 8;
const TILT_FREQUENCY_HZ = 2.6;
const TILT_DAMPING = 0.32;
/** Degrees of lean per px/ms² of acceleration. */
const TILT_GAIN = 2600;
/** How long the tilt is left to settle after a move ends, ms. */
const TILT_SETTLE_MS = 700;

/** The app's streaming text: a reveal at most every 32 ms, each fading in over 180 ms. */
const STREAM_BEAT_MS = 32;
const STREAM_FADE_MS = 180;
/** The browser's caret: half a second on, half a second off, solid for a moment after a keystroke. */
const CARET_BLINK_MS = 500;
/**
 * The captured chat transcripts: one resting at its end (`e`, it overflows)
 * or at its top (`v`, it fits).
 */
const TRANSCRIPTS = '[data-s="e"], [data-s="v"]';
/**
 * How the transcript comes to rest after its content changed: the distance
 * left falls by 1/e every `PIN_MS` (most of the way in a third of a second,
 * the app's own scroll-to-section time), and under `PIN_REST_PX` it is there.
 * A change that moves it further than `PIN_MAX_SHARE` of its height is
 * another chat's content, not a scroll: it cuts, as the app does.
 */
const PIN_MS = 110;
const PIN_REST_PX = 0.3;
const PIN_MAX_SHARE = 0.75;
/** A replay's first view fades in. */
const REPLAY_FADE_MS = 240;
/** The pointer fades in when a demo starts, instead of popping in (Daniil,
 * 2026-12-03). Opacity only, so it never fights the pointer's transform. */
const CURSOR_FADE_MS = 360;

const PLAYER_CSS =
  '[data-pl-off]{display:none!important}' +
  '[data-pl-later]{visibility:hidden!important}' +
  `[data-pl-cursor]{position:absolute;left:0;top:0;z-index:2147483647;pointer-events:none;will-change:transform;transform-origin:0 0;animation:pl-fade ${String(CURSOR_FADE_MS)}ms ease-out both}` +
  '[data-pl-cursor]>svg{transform-origin:1.5px 1.5px}' +
  '[data-pl-caret]{position:absolute;left:0;top:0;z-index:2147483645;width:1px;pointer-events:none}' +
  `[data-pl-fade]{animation:pl-fade ${String(STREAM_FADE_MS)}ms ease-out both}` +
  '@keyframes pl-fade{from{opacity:0}to{opacity:1}}';

function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/** "9s", "1m 14s", "2m": the app's own work duration format. */
function workDuration(seconds: number): string {
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0
    ? `${String(minutes)}m`
    : `${String(minutes)}m ${String(rest)}s`;
}

function copyChildren(view: Element): DocumentFragment {
  const copy = document.createDocumentFragment();
  for (const child of view.childNodes) copy.appendChild(child.cloneNode(true));
  return copy;
}

function textNodesOf(element: Element): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (walker.currentNode instanceof Text) nodes.push(walker.currentNode);
  }
  return nodes;
}

interface HeldStates {
  hover: string | null;
  press: string | null;
  focus: string | null;
}

/**
 * An answer about to stream in (`startStream`): its element, what is hidden
 * in it until its text arrives, what follows it and waits, and its text.
 */
interface OpenStream {
  readonly answer: Element;
  readonly inside: readonly Element[];
  readonly later: readonly Element[];
  readonly nodes: readonly Text[];
  readonly full: readonly string[];
  readonly cps: number;
}

interface WindowBox {
  readonly left: number;
  readonly top: number;
  readonly scale: number;
}

/**
 * Plays the demo once in `root` (the window's shadow root, holding its still
 * view) and stays on its last frame (Daniil, 2026-12-01: no loop; Replay
 * plays it again), then calls `onEnd`. Returns a function that stops it early
 * and puts the still view back.
 */
export function startDemo(
  root: ShadowRoot,
  script: DemoScript,
  options: DemoOptions = {},
): () => void {
  const instant = options.instant === true;
  const startState = script.data.start ?? DEFAULT_START;
  const me = Symbol('demo');
  const frame = root.querySelector('s-h');
  const view = root.querySelector('s-b');
  if (!(frame instanceof HTMLElement) || !(view instanceof HTMLElement)) {
    return (): void => undefined;
  }

  let stopped = false;

  // ---- The clock: runs only while the window is watched.
  let now = 0;
  let last = performance.now();
  let onScreen = false;
  let waiting: { at: number; resolve: () => void }[] = [];
  const frameCallbacks = new Set<(time: number, delta: number) => void>();
  const watching = (): boolean =>
    onScreen && document.visibilityState === 'visible' && leads(me);
  // The pointer's travel runs as a compositor animation (smooth even when the
  // page is busy); it pauses and resumes with the demo's clock.
  let cursorAnimation: Animation | null = null;
  let pausedAnimation = false;
  const tick = (time: number): void => {
    if (stopped) return;
    const delta = Math.min(64, time - last);
    last = time;
    const on = watching();
    if (cursorAnimation) {
      if (!on && cursorAnimation.playState === 'running') {
        cursorAnimation.pause();
        pausedAnimation = true;
      } else if (on && pausedAnimation) {
        cursorAnimation.play();
        pausedAnimation = false;
      }
    }
    if (on) {
      now += delta;
      for (const callback of [...frameCallbacks]) callback(now, delta);
      const due = waiting.filter((entry) => entry.at <= now);
      waiting = waiting.filter((entry) => entry.at > now);
      for (const entry of due) entry.resolve();
    }
    requestAnimationFrame(tick);
  };
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      waiting.push({ at: now + ms, resolve });
    });
  /** Calls `draw(progress 0..1)` every frame for `ms` of demo time. */
  const tween = (ms: number, draw: (progress: number) => void): Promise<void> =>
    new Promise((resolve) => {
      const from = now;
      const step = (time: number): void => {
        const progress = ms <= 0 ? 1 : Math.min(1, (time - from) / ms);
        draw(progress);
        if (progress === 1) {
          frameCallbacks.delete(step);
          resolve();
        }
      };
      frameCallbacks.add(step);
    });
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        onScreen = entry.intersectionRatio >= VISIBLE_RATIO;
        ON_SCREEN.set(me, entry.intersectionRatio);
      }
    },
    { threshold: [0, VISIBLE_RATIO, 1] },
  );
  observer.observe(root.host);

  // ---- States: the still view's DOM, and patches from one state to the next.
  // A replay starts from the very beginning (Daniil, 2026-12-01): the
  // window's first view is kept per root on the first play and put back on
  // each later one, and the last play's leftovers go.
  for (const old of root.querySelectorAll(
    'style[data-pl-style], [data-pl-cursor], [data-pl-caret]',
  )) {
    old.remove();
  }
  const pristine = PRISTINE.get(root);
  if (pristine) {
    view.replaceChildren(pristine.cloneNode(true));
    // The reset is one fade in, not content moving back to where it began.
    if (!instant) {
      view.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: REPLAY_FADE_MS,
        easing: 'ease-out',
      });
    }
  } else PRISTINE.set(root, copyChildren(view));
  const style = document.createElement('style');
  style.setAttribute('data-pl-style', '');
  style.textContent = PLAYER_CSS;
  root.appendChild(style);
  /** Copies of the states a later change starts from (`via`). */
  const needed = new Set(
    Object.values(script.data.transitions).map((change) => change.via),
  );
  const snapshots = new Map<string, DocumentFragment>();
  const keep = (id: string): void => {
    if (!needed.has(id) || snapshots.has(id)) return;
    snapshots.set(id, copyChildren(view));
  };
  keep(startState);
  let current = startState;

  // ---- What the pointer and the keyboard hold: the app's own hover, press
  // and focus styles, through attributes the snapshot's CSS answers to.
  const targetElement = (name: string): HTMLElement | null =>
    [...view.querySelectorAll<HTMLElement>('[data-t]')].find((element) =>
      (element.getAttribute('data-t') ?? '').split(' ').includes(name),
    ) ?? null;
  const held: HeldStates = { hover: null, press: null, focus: null };
  const chainOf = (name: string | null): Element[] => {
    const chain: Element[] = [];
    for (
      let node: Element | null = name === null ? null : targetElement(name);
      node && node !== view;
      node = node.parentElement
    ) {
      chain.push(node);
    }
    return chain;
  };
  /** Puts the held states on the DOM as it is now (a patch may have replaced the nodes). */
  const syncHeld = (): void => {
    for (const attribute of ['data-hv', 'data-ac', 'data-fw', 'data-f']) {
      for (const element of view.querySelectorAll(`[${attribute}]`)) {
        element.removeAttribute(attribute);
      }
    }
    for (const element of chainOf(held.hover)) {
      element.setAttribute('data-hv', '');
    }
    for (const element of chainOf(held.press)) {
      element.setAttribute('data-ac', '');
    }
    const focused = chainOf(held.focus);
    focused[0]?.setAttribute('data-f', '');
    for (const element of focused) element.setAttribute('data-fw', '');
  };

  // ---- The running turn's clock: "Working for 3s", a second at a time.
  let turnStartedAt: number | null = null;
  let clockShows = -1;
  const drawClock = (): void => {
    if (turnStartedAt === null) return;
    const label = targetElement('turn-clock');
    if (!label) return;
    const seconds = Math.max(0, Math.floor((now - turnStartedAt) / 1000));
    const text = `Working for ${workDuration(seconds)}`;
    if (clockShows === seconds && label.textContent === text) return;
    clockShows = seconds;
    const node = [...label.childNodes].find((child) => child instanceof Text);
    if (node) node.textContent = text;
  };
  frameCallbacks.add(drawClock);

  // ---- The caret, where the browser would draw it.
  const caret = document.createElement('div');
  caret.setAttribute('data-pl-caret', '');
  caret.style.display = 'none';
  let typedAt = -Infinity;
  const windowBox = (): WindowBox => {
    const box = frame.getBoundingClientRect();
    return {
      left: box.left,
      top: box.top,
      scale: frame.offsetWidth > 0 ? box.width / frame.offsetWidth : 1,
    };
  };
  // Measured only when what it depends on changes (the field, a keystroke,
  // the state, the window's size); each frame only blinks it. Measuring
  // every frame forced a layout per frame and made the pointer stutter.
  let caretKey = '';
  let caretSize = 0;
  const caretResize = new ResizeObserver(() => {
    caretSize += 1;
  });
  caretResize.observe(frame);
  const caretOn = (): boolean =>
    now - typedAt < CARET_BLINK_MS ||
    Math.floor((now - typedAt) / CARET_BLINK_MS) % 2 === 0;
  const drawCaret = (): void => {
    if (held.focus === null) {
      caret.style.display = 'none';
      caretKey = '';
      return;
    }
    const key = `${held.focus}|${String(typedAt)}|${current}|${String(caretSize)}`;
    if (key === caretKey) {
      caret.style.display = caretOn() ? 'block' : 'none';
      return;
    }
    caretKey = key;
    const field = targetElement(held.focus);
    if (!field) {
      caret.style.display = 'none';
      return;
    }
    // After the last character typed; in an empty field, before its first.
    const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
    let lastText: Text | null = null;
    let firstText: Text | null = null;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (
        !(node instanceof Text) ||
        node.parentElement?.closest('[data-pl-off]')
      )
        continue;
      firstText ??= node;
      // The field's hint ("@ to mention…") is not text in it.
      if (node.parentElement?.closest('[data-t~="placeholder"]')) continue;
      if (node.data.replace(/[​﻿]/g, '') !== '') lastText = node;
    }
    const range = document.createRange();
    if (lastText) range.setStart(lastText, lastText.data.length);
    else if (firstText) range.setStart(firstText, 0);
    else range.selectNodeContents(field);
    range.collapse(true);
    let rect: DOMRect | undefined = range.getClientRects()[0];
    if (!rect || rect.height === 0) {
      // No box for an empty text: a character's box, at its start.
      const probe = lastText ?? firstText;
      if (probe && probe.data.length > 0) {
        range.setStart(probe, lastText ? probe.data.length - 1 : 0);
        range.setEnd(probe, lastText ? probe.data.length : 1);
        const box = range.getClientRects()[0];
        if (box) {
          rect = new DOMRect(
            lastText ? box.right : box.left,
            box.top,
            0,
            box.height,
          );
        }
      }
    }
    if (!rect || rect.height === 0) {
      const box = field.getBoundingClientRect();
      rect = new DOMRect(box.left, box.top, 0, Math.min(box.height, 20));
    }
    const { left, top, scale } = windowBox();
    caret.style.display = caretOn() ? 'block' : 'none';
    caret.style.height = `${String(rect.height / scale)}px`;
    caret.style.background = getComputedStyle(field).color;
    caret.style.transform = `translate(${String(Math.round(((rect.left - left) / scale) * 2) / 2)}px,${String((rect.top - top) / scale)}px)`;
  };
  frameCallbacks.add(drawCaret);

  // ---- The transcript stays at its end, and scrolls there smoothly.
  /**
   * How far below its resting place each transcript's content is drawn now,
   * in the window's own pixels (negative: above it). It falls to nothing
   * frame by frame (`settle`).
   */
  const offsets = new Map<HTMLElement, number>();
  /**
   * How far above its resting place a transcript's content stays (negative,
   * as in `offsets`): where a turn folds as its answer starts, its content
   * got shorter, and what is above keeps its place instead of sinking; the
   * answer then grows into that room (`pinned`, `startStream`).
   */
  const lifts = new Map<HTMLElement, number>();
  /** Each lifted transcript's own bottom padding (`drawOffset`). */
  const lifted = new Map<HTMLElement, number>();
  /**
   * Draws a transcript's content `offset` from its resting place. One
   * resting at its end is really scrolled there, so the app's pinned turn
   * headers stay pinned as when the app scrolls: below its place, it is
   * scrolled back; above it (its content got shorter), room under its end
   * holds it up. What that cannot give, and a transcript resting at its
   * top, is one translate.
   */
  const drawOffset = (content: HTMLElement, offset: number): void => {
    const scroller = content.parentElement;
    if (!scroller) return;
    let rest = offset;
    if (scroller.getAttribute('data-s') === 'e') {
      // Its end is scroll offset 0 (it is laid out end first).
      if (offset > 0) {
        scroller.scrollTop = -offset;
        rest = offset + scroller.scrollTop;
      } else if (scroller.scrollTop !== 0) {
        scroller.scrollTop = 0;
      }
      if (offset < 0) {
        let own = lifted.get(scroller);
        if (own === undefined) {
          own = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
          lifted.set(scroller, own);
        }
        scroller.style.paddingBottom = `${String(Math.round((own - offset) * 100) / 100)}px`;
        rest = 0;
      } else if (lifted.delete(scroller)) {
        scroller.style.paddingBottom = '';
      }
    }
    content.style.translate =
      Math.abs(rest) < 0.05
        ? ''
        : `0 ${String(Math.round(rest * 100) / 100)}px`;
  };
  const settle = (_time: number, delta: number): void => {
    if (offsets.size === 0) return;
    const left = Math.exp(-delta / PIN_MS);
    for (const [content, offset] of [...offsets]) {
      const next = offset * left;
      const stays = lifts.get(content) ?? 0;
      if (!content.isConnected || Math.abs(next) < PIN_REST_PX) {
        offsets.delete(content);
        if (content.isConnected) drawOffset(content, stays);
      } else {
        offsets.set(content, next);
        drawOffset(content, next + stays);
      }
    }
  };
  frameCallbacks.add(settle);
  /**
   * Makes a change to the window with every transcript keeping its place:
   * what the change moves its content by (a message added at its end, a
   * taller composer under it) is not drawn at once; the content starts where
   * it was drawn and scrolls to rest. Read and written on the change's own
   * task, before the browser paints, so it is never drawn at rest first.
   */
  const pinned = (change: () => void): void => {
    if (instant) {
      change();
      restTranscript(view);
      return;
    }
    const before: { content: HTMLElement; top: number }[] = [];
    for (const scroller of view.querySelectorAll<HTMLElement>(TRANSCRIPTS)) {
      const content = scroller.firstElementChild;
      if (content instanceof HTMLElement) {
        before.push({ content, top: content.getBoundingClientRect().top });
      }
    }
    change();
    // Its resting place is worked out with nothing held back.
    for (const { content } of before) {
      if (content.isConnected) drawOffset(content, 0);
    }
    restTranscript(view);
    const { scale } = windowBox();
    const reads = before.map(({ content, top }) => {
      const scroller = content.parentElement;
      const there = scroller !== null && view.contains(content);
      return {
        content,
        offset: there ? (top - content.getBoundingClientRect().top) / scale : 0,
        limit: there ? scroller.clientHeight * PIN_MAX_SHARE : 0,
      };
    });
    for (const { content, offset, limit } of reads) {
      // What it was held up by stays held, less what the change grew it by.
      const was = lifts.get(content);
      const stays =
        was === undefined || offset >= 0 ? 0 : Math.max(offset, was);
      if (stays < -PIN_REST_PX) lifts.set(content, stays);
      else lifts.delete(content);
      const moves = offset - stays;
      if (Math.abs(moves) < PIN_REST_PX || Math.abs(moves) > limit) {
        offsets.delete(content);
        if (stays !== 0) drawOffset(content, stays);
      } else {
        offsets.set(content, moves);
        drawOffset(content, offset);
      }
    }
  };
  /** What a change just made shorter stays where it is drawn (see `lifts`). */
  const hold = (): void => {
    for (const [content, offset] of [...offsets]) {
      if (offset >= 0) continue;
      offsets.delete(content);
      lifts.set(content, offset + (lifts.get(content) ?? 0));
    }
  };

  /** Shows a captured state: a patch on what is showing, or on a copy of an earlier state. */
  const show = (id: string): void => {
    if (id === current) return;
    const change = script.data.transitions[`${current}>${id}`];
    if (!change) return;
    const base = change.via === null ? null : snapshots.get(change.via);
    if (change.via !== null && !base) return;
    pinned(() => {
      if (base) view.replaceChildren(base.cloneNode(true));
      applyPatch(view, change.ops, script.data.strings);
      current = id;
      keep(id);
      syncHeld();
      clockShows = -1;
      drawClock();
    });
  };

  // ---- The pointer.
  const cursor = document.createElement('div');
  cursor.setAttribute('data-pl-cursor', '');
  cursor.innerHTML = CURSOR_SVG;
  const position = { x: 0, y: 0, press: 0, tilt: 0 };
  const placeAt = (x: number, y: number, tilt: number): string =>
    `translate(${String(x)}px,${String(y)}px) rotate(${String(tilt)}deg) scale(${String(CURSOR_SCALE)}) translate(${String(-CURSOR_TIP)}px,${String(-CURSOR_TIP)}px)`;
  /** The press shrinks the drawing about its tip, apart from the travel's animation. */
  const drawPress = (): void => {
    const art = cursor.firstElementChild;
    if (art instanceof SVGElement) {
      art.style.transform = `scale(${String(1 - 0.1 * position.press)})`;
    }
  };
  /** A target's point in the window's own pixels (it may be scaled on the page). */
  const pointOf = (name: string): { x: number; y: number } | null => {
    const target = targetElement(name);
    if (!target) return null;
    const { left, top, scale } = windowBox();
    const rect = target.getBoundingClientRect();
    // A wide target (a text field) is pointed at past where its text will
    // be, so the arrow never covers what is being typed.
    const dx = rect.width > 300 * scale ? rect.width * 0.72 : rect.width / 2;
    return {
      x: (rect.left + dx - left) / scale,
      y: (rect.top + rect.height / 2 - top) / scale,
    };
  };
  const moveTo = async (name: string, ms: number): Promise<void> => {
    const to = pointOf(name);
    if (!to) return;
    held.hover = null;
    syncHeld();
    const from = { x: position.x, y: position.y };
    // A slight arc, as a hand moves: the path bows by a tenth of its length.
    const bow = { x: -(to.y - from.y) * 0.1, y: (to.x - from.x) * 0.1 };
    // The whole move, its tilt spring and the settle after it are worked out
    // up front at 60 frames a second and handed to the compositor, so a busy
    // page can't make the pointer stutter.
    const step = 1000 / 60;
    const travel = Math.max(2, Math.ceil(ms / step));
    const total = travel + Math.ceil(TILT_SETTLE_MS / step);
    const omega = 2 * Math.PI * TILT_FREQUENCY_HZ;
    let tilt = position.tilt;
    let spin = 0;
    let px = from.x;
    let py = from.y;
    let vx = 0;
    let vy = 0;
    const frames: Keyframe[] = [];
    for (let i = 0; i <= total; i++) {
      const eased = easeInOut(Math.min(1, i / travel));
      const arc = Math.sin(Math.PI * eased);
      const x = from.x + (to.x - from.x) * eased + bow.x * arc;
      const y = from.y + (to.y - from.y) * eased + bow.y * arc;
      const nvx = (x - px) / step;
      const nvy = (y - py) / step;
      const push =
        ((nvx - vx) / step) * TILT_GAIN - ((nvy - vy) / step) * TILT_GAIN * 0.4;
      spin +=
        (-omega * omega * tilt -
          2 * TILT_DAMPING * omega * spin +
          push * omega * omega) *
        (step / 1000);
      tilt = Math.max(
        -TILT_MAX_DEG,
        Math.min(TILT_MAX_DEG, tilt + spin * (step / 1000)),
      );
      px = x;
      py = y;
      vx = nvx;
      vy = nvy;
      frames.push({
        transform: placeAt(x, y, i === total ? 0 : tilt),
        offset: i / total,
      });
    }
    if (cursorAnimation) {
      cursorAnimation.commitStyles();
      cursorAnimation.cancel();
    }
    cursorAnimation = cursor.animate(frames, {
      duration: total * step,
      easing: 'linear',
      fill: 'forwards',
    });
    pausedAnimation = false;
    if (!watching()) {
      cursorAnimation.pause();
      pausedAnimation = true;
    }
    position.x = to.x;
    position.y = to.y;
    position.tilt = 0;
    await sleep(ms);
    held.hover = name;
    syncHeld();
  };
  /** Down, `between` (what the click does), up: the app's pressed look holds for the press. */
  const press = async (name: string, between: () => void): Promise<void> => {
    held.press = name;
    syncHeld();
    await tween(90, (progress) => {
      position.press = progress;
      drawPress();
    });
    await sleep(40);
    held.press = null;
    between();
    syncHeld();
    await tween(140, (progress) => {
      position.press = 1 - progress;
      drawPress();
    });
  };
  position.x = frame.offsetWidth * 0.52;
  position.y = frame.offsetHeight * 0.46;
  cursor.style.transform = placeAt(position.x, position.y, position.tilt);
  frame.appendChild(caret);
  frame.appendChild(cursor);

  // ---- Text that arrives over time.
  /** The state's text in `target`, typed a character at a time. */
  const typeInto = async (
    name: string,
    state: string,
    cps: number,
  ): Promise<void> => {
    let nodes: Text[] = [];
    let full: string[] = [];
    // The state comes in with its field empty, in one change.
    pinned(() => {
      show(state);
      const field = targetElement(name);
      if (!field) return;
      nodes = textNodesOf(field).filter(
        (node) => node.data.replace(/[​﻿]/g, '').trim() !== '',
      );
      full = nodes.map((node) => node.data);
      for (const node of nodes) node.data = '';
    });
    for (const [k, node] of nodes.entries()) {
      const text = full[k] ?? '';
      for (let length = 1; length <= text.length; length++) {
        // A line more in the composer leaves the transcript less room.
        pinned(() => {
          node.data = text.slice(0, length);
        });
        typedAt = now;
        // A natural rhythm: a beat longer after a word, a little unevenness.
        const beat = 1000 / cps;
        const typed = text[length - 1];
        await sleep(
          beat * (typed === ' ' ? 1.5 : 0.7 + ((length * 37) % 10) / 14),
        );
        if (stopped) return;
      }
    }
  };
  /**
   * The state's answer (`data-t="answer"`) arriving as the app streams text:
   * every beat the next stretch (to a word's end) appears in a span that
   * fades in, and a stretch that has faded becomes plain text again. The
   * transcript follows it as it grows. What the state shows after the
   * answer in its transcript (a finished turn's row of actions) keeps its
   * room and comes when the answer is in, so a demo can stream into the
   * finished turn and nothing folds away at its end. The state comes in at
   * once, on the caller's task (a click's press); `playStream` plays the
   * rest.
   */
  const startStream = (state: string, cps: number): OpenStream | null => {
    let open: OpenStream | null = null;
    // The state comes in with its answer empty, as the app starts a reply.
    pinned(() => {
      show(state);
      const answer = targetElement('answer');
      if (!answer) return;
      const inside = [...answer.querySelectorAll('*')];
      for (const element of inside) element.setAttribute('data-pl-off', '');
      const nodes = textNodesOf(answer).filter((node) => node.data !== '');
      const full = nodes.map((node) => node.data);
      for (const node of nodes) node.data = '';
      const later: Element[] = [];
      const transcript = answer.closest(TRANSCRIPTS);
      for (
        let node: Element | null = transcript ? answer : null;
        node && node !== transcript;
        node = node.parentElement
      ) {
        for (
          let next = node.nextElementSibling;
          next;
          next = next.nextElementSibling
        ) {
          later.push(next);
        }
      }
      for (const element of later) element.setAttribute('data-pl-later', '');
      open = { answer, inside, later, nodes, full, cps };
    });
    // The turn's working rows fold as its answer starts: nothing sinks.
    hold();
    return open;
  };
  const playStream = async (open: OpenStream | null): Promise<void> => {
    if (!open) return;
    const { inside, later, nodes, full, cps } = open;
    const whole = open.answer;
    const fading: { span: HTMLSpanElement; node: Text; at: number }[] = [];
    const merge = (all: boolean): void => {
      while (fading.length > 0) {
        const oldest = fading[0];
        if (!oldest || (!all && now - oldest.at < STREAM_FADE_MS + 20)) break;
        oldest.node.data += oldest.span.textContent ?? '';
        oldest.span.remove();
        fading.shift();
      }
    };
    let owed = 0;
    for (const [k, node] of nodes.entries()) {
      const text = full[k] ?? '';
      let shown = 0;
      let anchor: ChildNode = node;
      while (shown < text.length) {
        owed += (cps * STREAM_BEAT_MS) / 1000;
        let next = Math.min(text.length, shown + Math.max(1, Math.floor(owed)));
        // To the end of the word.
        while (next < text.length && !/\s/.test(text[next] ?? ' ')) next++;
        owed -= next - shown;
        const span = document.createElement('span');
        span.setAttribute('data-pl-fade', '');
        span.textContent = text.slice(shown, next);
        const first = shown === 0;
        const after = anchor;
        pinned(() => {
          // A paragraph or list item takes its room as its text starts.
          if (first) {
            for (
              let up: Element | null = node.parentElement;
              up && up !== whole;
              up = up.parentElement
            ) {
              up.removeAttribute('data-pl-off');
            }
          }
          after.after(span);
        });
        anchor = span;
        fading.push({ span, node, at: now });
        shown = next;
        await sleep(STREAM_BEAT_MS);
        if (stopped) return;
        merge(false);
        if (fading.length === 0) anchor = node;
      }
    }
    await sleep(STREAM_FADE_MS + 20);
    merge(true);
    pinned(() => {
      for (const element of inside) element.removeAttribute('data-pl-off');
      for (const element of later) element.removeAttribute('data-pl-later');
    });
  };

  const run = async (): Promise<void> => {
    for (const step of script.timeline) {
      if (stopped) return;
      if (step.clock !== undefined && step.click === undefined) {
        turnStartedAt = now - step.clock * 1000;
      }
      if (step.wait !== undefined) await sleep(step.wait);
      else if (step.move !== undefined) await moveTo(step.move, step.ms ?? 800);
      else if (step.click !== undefined) {
        const name = step.click;
        let open: OpenStream | null = null;
        await press(name, () => {
          // A click in a text field focuses it; Send leaves the focus in the
          // composer, as the app does; a click anywhere else takes it away.
          if (name.endsWith('composer')) {
            held.focus = name;
            typedAt = now;
          } else if (name === 'send') {
            turnStartedAt = now;
            typedAt = now;
          } else {
            held.focus = null;
          }
          if (step.clock !== undefined) turnStartedAt = now - step.clock * 1000;
          if (step.state !== undefined) show(step.state);
          else if (step.stream !== undefined) {
            open = startStream(step.stream, step.cps ?? 60);
          }
        });
        await playStream(open);
      } else if (step.type !== undefined && step.state !== undefined) {
        await typeInto(step.type, step.state, step.cps ?? 18);
      } else if (step.stream !== undefined) {
        await playStream(startStream(step.stream, step.cps ?? 60));
      } else if (step.state !== undefined) {
        show(step.state);
      }
    }
  };
  requestAnimationFrame((time) => {
    last = time;
    tick(time);
  });
  const clear = (): void => {
    observer.disconnect();
    ON_SCREEN.delete(me);
    caretResize.disconnect();
    cursorAnimation?.cancel();
    cursor.remove();
    caret.remove();
    // Whatever was still scrolling is at rest.
    for (const content of offsets.keys()) {
      if (content.isConnected) drawOffset(content, lifts.get(content) ?? 0);
    }
    offsets.clear();
    // What is held up stays so on the last frame.
    lifts.clear();
    for (const waiting of view.querySelectorAll('[data-pl-later]')) {
      waiting.removeAttribute('data-pl-later');
    }
    held.hover = null;
    held.press = null;
    held.focus = null;
    syncHeld();
  };
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clear();
    style.remove();
    const start = PRISTINE.get(root);
    if (start) view.replaceChildren(start.cloneNode(true));
  };
  if (instant) {
    for (const step of script.timeline) {
      const next = step.state ?? step.stream;
      if (next !== undefined) show(next);
    }
    stopped = true;
    clear();
    return (): void => undefined;
  }
  // Played through: it stays on its last frame (no fade back to the first,
  // Daniil 2026-12-01); only the pointer and the caret go.
  void run().then(() => {
    if (stopped) return;
    stopped = true;
    clear();
    options.onEnd?.();
  });

  return stop;
}
