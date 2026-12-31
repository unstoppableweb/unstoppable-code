import type { OverlayLayerRect } from '@canopy/desktop-shared/types';
import {
  ABOVE_BROWSER_ATTRIBUTE,
  ABOVE_BROWSER_HOVER_ATTRIBUTE,
} from '@canopy/ui-shared/lib/above-browser';
import {
  BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT,
  BROWSER_NATIVE_VIEW_COVERED_ATTRIBUTE,
  BROWSER_NATIVE_VIEW_FROZEN_ATTRIBUTE,
  findBrowserNativeViewOverlays,
  NATIVE_PAGE_AREA_SELECTOR,
  setAboveBrowserMirrorActive,
  setAboveBrowserMirrorPage,
  subscribeBrowserOverlayTopology,
} from '@/lib/browserNativeOverlay';
import { BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT } from '@/lib/browserViewBounds';
import {
  isOverlayLayerAvailable,
  openOverlayLayer,
  type OverlayLayer,
} from '@/lib/overlayLayer';

const SLOT = 'above-browser';
const SHADOW_MARGIN = 32;
const MARKED_SELECTOR = `[${ABOVE_BROWSER_ATTRIBUTE}]`;
const HOVER_MODE_SHOWN_SELECTOR = ':hover, .hover, .active';
export const ABOVE_BROWSER_COPIED_ATTRIBUTE = 'data-above-browser-copied';

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface RenderedSize {
  readonly width: string;
  readonly height: string;
}

interface MirrorEntry {
  readonly source: HTMLElement;
  root: HTMLElement;
  parent: HTMLElement;
  copy: HTMLElement;
  placement: DOMRect | null;
  size: RenderedSize | null;
  readonly observer: MutationObserver;
  stale: boolean;
  played: WeakSet<Animation>;
}

const EMPTY_RECT: Rect = { left: 0, top: 0, right: 0, bottom: 0 };

function intersect(a: Rect, b: Rect): Rect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

function union(rects: readonly Rect[]): Rect {
  return rects.reduce((a, b) => ({
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  }));
}

function toLayerBounds(rect: Rect): OverlayLayerRect {
  const x = Math.floor(rect.left);
  const y = Math.floor(rect.top);
  return {
    x,
    y,
    width: Math.ceil(rect.right) - x,
    height: Math.ceil(rect.bottom) - y,
  };
}

function sameBounds(
  a: OverlayLayerRect | null,
  b: OverlayLayerRect | null,
): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.x === b.x &&
      a.y === b.y &&
      a.width === b.width &&
      a.height === b.height)
  );
}

function isShown(element: HTMLElement): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  return typeof element.checkVisibility === 'function'
    ? element.checkVisibility({ visibilityProperty: true })
    : true;
}

function neutralize(element: Element): void {
  element.removeAttribute('id');
  element.removeAttribute(ABOVE_BROWSER_ATTRIBUTE);
  element.removeAttribute(ABOVE_BROWSER_COPIED_ATTRIBUTE);
  for (const node of Array.from(element.querySelectorAll('[id]'))) {
    node.removeAttribute('id');
  }
}

function copyOf(source: HTMLElement): HTMLElement {
  const node = source.cloneNode(true);
  if (!(node instanceof HTMLElement)) {
    throw new Error('Above-browser copy is not an element.');
  }
  neutralize(node);
  node.setAttribute('aria-hidden', 'true');
  node.inert = true;
  return node;
}

function copyText(source: HTMLElement, copy: HTMLElement, text: Node): boolean {
  const path: number[] = [];
  let node: Node = text;
  while (node !== source) {
    const parent = node.parentNode;
    if (!parent) return false;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, node));
    node = parent;
  }
  let twin: Node | undefined = copy;
  for (const index of path) twin = twin?.childNodes[index];
  if (!twin || twin.nodeType !== text.nodeType) return false;
  twin.nodeValue = text.nodeValue;
  return true;
}

function pin(copy: HTMLElement, size: RenderedSize): void {
  copy.style.width = size.width;
  copy.style.minWidth = size.width;
  copy.style.maxWidth = size.width;
  copy.style.height = size.height;
  copy.style.minHeight = size.height;
  copy.style.maxHeight = size.height;
}

function renderedSize(
  source: HTMLElement,
  style: CSSStyleDeclaration,
): RenderedSize {
  const length = (value: string, fallback: number): string =>
    value.endsWith('px') && Number.isFinite(Number.parseFloat(value))
      ? value
      : `${fallback}px`;
  return {
    width: length(style.width, source.offsetWidth),
    height: length(style.height, source.offsetHeight),
  };
}

function place(copy: HTMLElement, rect: DOMRect): void {
  copy.style.position = 'absolute';
  copy.style.left = `${rect.left}px`;
  copy.style.top = `${rect.top}px`;
  copy.style.right = 'auto';
  copy.style.bottom = 'auto';
  pin(copy, { width: `${rect.width}px`, height: `${rect.height}px` });
  copy.style.margin = '0';
  copy.style.transform = 'none';
  copy.style.boxSizing = 'border-box';
}

function ancestorShells(
  source: HTMLElement,
): { root: HTMLElement; parent: HTMLElement } | null {
  let root: HTMLElement | null = null;
  let parent: HTMLElement | null = null;
  for (
    let ancestor = source.parentElement;
    ancestor !== null && ancestor !== source.ownerDocument.documentElement;
    ancestor = ancestor.parentElement
  ) {
    const shell = ancestor.cloneNode(false);
    if (!(shell instanceof HTMLElement)) continue;
    neutralize(shell);
    shell.removeAttribute('style');
    shell.style.display = 'contents';
    if (root === null) {
      parent = shell;
    } else {
      shell.appendChild(root);
    }
    root = shell;
  }
  return root !== null && parent !== null ? { root, parent } : null;
}

export class AboveBrowserMirror {
  private readonly window: Window & typeof globalThis;
  private readonly entries = new Map<HTMLElement, MirrorEntry>();
  private layer: OverlayLayer | null = null;
  private layerLostUnsubscribe: (() => void) | null = null;
  private frame: HTMLElement | null = null;
  private sentBounds: OverlayLayerRect | null = null;
  private evaluationFrame: number | null = null;
  private topologyUnsubscribe: (() => void) | null = null;
  private disposed = false;

  private readonly evaluateNow = (): void => {
    if (this.evaluationFrame !== null) {
      this.window.cancelAnimationFrame(this.evaluationFrame);
      this.evaluationFrame = null;
    }
    this.evaluate();
  };

  private readonly onPointer = (event: PointerEvent): void => {
    const marks = (target: EventTarget | null): boolean =>
      target instanceof Element && target.closest(MARKED_SELECTOR) !== null;
    if (
      this.entries.size > 0 ||
      marks(event.target) ||
      marks(event.relatedTarget)
    ) {
      this.schedule();
    }
  };

  private readonly schedule = (): void => {
    if (this.disposed || this.evaluationFrame !== null) return;
    this.evaluationFrame = this.window.requestAnimationFrame(() => {
      this.evaluationFrame = null;
      this.evaluate();
    });
  };

  constructor(private readonly document: Document) {
    const view = document.defaultView;
    if (!view) {
      throw new Error('Above-browser mirror needs a window.');
    }
    this.window = view;
  }

  start(): void {
    setAboveBrowserMirrorActive(isOverlayLayerAvailable(SLOT));
    this.topologyUnsubscribe = subscribeBrowserOverlayTopology(this.schedule, {
      everyChange: () => this.entries.size > 0,
    });
    const options = { capture: true, passive: true };
    this.document.addEventListener('pointerover', this.onPointer, options);
    this.document.addEventListener('pointerout', this.onPointer, options);
    this.window.addEventListener('resize', this.schedule);
    this.window.addEventListener('scroll', this.schedule, true);
    this.window.addEventListener(
      BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT,
      this.schedule,
    );
    this.window.addEventListener(
      BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT,
      this.evaluateNow,
    );
    this.schedule();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.evaluationFrame !== null) {
      this.window.cancelAnimationFrame(this.evaluationFrame);
      this.evaluationFrame = null;
    }
    this.topologyUnsubscribe?.();
    this.topologyUnsubscribe = null;
    const options = { capture: true };
    this.document.removeEventListener('pointerover', this.onPointer, options);
    this.document.removeEventListener('pointerout', this.onPointer, options);
    this.window.removeEventListener('resize', this.schedule);
    this.window.removeEventListener('scroll', this.schedule, true);
    this.window.removeEventListener(
      BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT,
      this.schedule,
    );
    this.window.removeEventListener(
      BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT,
      this.evaluateNow,
    );
    this.clear();
    setAboveBrowserMirrorActive(false);
  }

  evaluate(): void {
    if (this.disposed) return;
    if (this.layer?.isLost()) this.handleLayerLoss();

    const pageElements = Array.from(
      this.document.querySelectorAll<HTMLElement>(NATIVE_PAGE_AREA_SELECTOR),
    )
      .filter(
        (element) =>
          element.getAttribute(BROWSER_NATIVE_VIEW_FROZEN_ATTRIBUTE) !== 'true',
      )
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > 0 && rect.height > 0);
    const pages = pageElements.map(({ rect }) => rect);
    if (pages.length === 0) {
      this.clear();
      return;
    }
    if (!isOverlayLayerAvailable(SLOT)) {
      setAboveBrowserMirrorActive(false);
      this.clear();
      return;
    }

    const candidates = new Set<HTMLElement>();
    for (const source of Array.from(
      this.document.querySelectorAll<HTMLElement>(MARKED_SELECTOR),
    )) {
      const mode = source.getAttribute(ABOVE_BROWSER_ATTRIBUTE);
      if (mode !== 'true' && mode !== 'hover') continue;
      if (mode === 'hover' && !source.matches(HOVER_MODE_SHOWN_SELECTOR)) {
        continue;
      }
      if (isShown(source)) candidates.add(source);
    }
    for (const { element, rect } of pageElements) {
      if (
        element.getAttribute(BROWSER_NATIVE_VIEW_COVERED_ATTRIBUTE) !== 'true'
      ) {
        continue;
      }
      for (const overlay of findBrowserNativeViewOverlays(
        this.document,
        rect,
      )) {
        candidates.add(overlay);
      }
    }

    const overlaps: { source: HTMLElement; rect: DOMRect; clips: Rect[] }[] =
      [];
    for (const source of Array.from(candidates)) {
      const rect = source.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const span = this.travelOf(source, rect);
      const reach = {
        left: span.left - SHADOW_MARGIN,
        top: span.top - SHADOW_MARGIN,
        right: span.right + SHADOW_MARGIN,
        bottom: span.bottom + SHADOW_MARGIN,
      };
      overlaps.push({
        source,
        rect,
        clips: pages.map((page) => intersect(reach, page) ?? EMPTY_RECT),
      });
    }
    const area = (rect: Rect): number =>
      Math.max(0, rect.right - rect.left) * Math.max(0, rect.bottom - rect.top);
    let pageIndex = -1;
    let pageArea = 0;
    pages.forEach((_page, index) => {
      const total = overlaps.reduce(
        (sum, overlap) => sum + area(overlap.clips[index] ?? EMPTY_RECT),
        0,
      );
      if (total > pageArea) {
        pageIndex = index;
        pageArea = total;
      }
    });
    const shown = overlaps.filter(
      (overlap) => area(overlap.clips[pageIndex] ?? EMPTY_RECT) > 0,
    );
    setAboveBrowserMirrorPage(pages[pageIndex] ?? null);
    const clips = shown.map(
      (overlap) => overlap.clips[pageIndex] ?? EMPTY_RECT,
    );
    if (shown.length === 0) {
      this.clear();
      return;
    }

    const layer = this.layer ?? this.openLayer();
    if (!layer) {
      this.clear();
      return;
    }
    const bounds = toLayerBounds(union(clips));
    const frame = this.ensureFrame(layer);
    frame.style.left = `${-bounds.x}px`;
    frame.style.top = `${-bounds.y}px`;
    frame.style.width = `${this.window.innerWidth}px`;
    frame.style.height = `${this.window.innerHeight}px`;

    const keep = new Set(shown.map(({ source }) => source));
    for (const [source, entry] of Array.from(this.entries)) {
      if (!keep.has(source)) this.removeEntry(entry);
    }
    for (const { source, rect } of shown) {
      this.syncEntry(frame, source, rect);
    }

    if (!sameBounds(bounds, this.sentBounds)) {
      this.sentBounds = bounds;
      void layer.setBounds(bounds);
    }
  }

  private openLayer(): OverlayLayer | null {
    const layer = openOverlayLayer(SLOT);
    if (!layer) {
      setAboveBrowserMirrorActive(false);
      return null;
    }
    this.layer = layer;
    this.layerLostUnsubscribe = layer.onLost(() => this.handleLayerLoss());
    return layer;
  }

  private handleLayerLoss(): void {
    this.layerLostUnsubscribe?.();
    this.layerLostUnsubscribe = null;
    this.layer = null;
    this.frame = null;
    this.sentBounds = null;
    for (const entry of Array.from(this.entries.values())) {
      entry.observer.disconnect();
      entry.source.removeAttribute(ABOVE_BROWSER_COPIED_ATTRIBUTE);
    }
    this.entries.clear();
    setAboveBrowserMirrorActive(isOverlayLayerAvailable(SLOT));
    this.schedule();
  }

  private ensureFrame(layer: OverlayLayer): HTMLElement {
    if (this.frame?.isConnected) return this.frame;
    const frame = this.document.createElement('div');
    frame.dataset.testid = 'above-browser-frame';
    frame.style.position = 'absolute';
    frame.style.transform = 'translate(0px, 0px)';
    frame.style.pointerEvents = 'none';
    layer.root.appendChild(frame);
    this.frame = frame;
    return frame;
  }

  private syncEntry(
    frame: HTMLElement,
    source: HTMLElement,
    rect: DOMRect,
  ): void {
    let entry = this.entries.get(source);
    if (!entry) {
      const shells = ancestorShells(source);
      const copy = copyOf(source);
      const parent = shells?.parent ?? frame;
      parent.appendChild(copy);
      if (shells) frame.appendChild(shells.root);
      const observer = new this.window.MutationObserver((records) => {
        const current = this.entries.get(source);
        if (!current) return;
        for (const record of records) {
          if (record.type === 'attributes' && record.target === source) {
            const name = record.attributeName;
            if (
              name &&
              name !== 'id' &&
              name !== ABOVE_BROWSER_ATTRIBUTE &&
              name !== ABOVE_BROWSER_COPIED_ATTRIBUTE
            ) {
              const value = source.getAttribute(name);
              if (value === null) current.copy.removeAttribute(name);
              else current.copy.setAttribute(name, value);
              if (name === 'style' && current.placement !== null) {
                place(current.copy, current.placement);
              } else if (name === 'style' && current.size !== null) {
                pin(current.copy, current.size);
              }
            }
          } else if (
            record.type !== 'characterData' ||
            current.stale ||
            !copyText(source, current.copy, record.target)
          ) {
            current.stale = true;
          }
        }
        this.schedule();
      });
      observer.observe(source, {
        attributes: true,
        childList: true,
        characterData: true,
        subtree: true,
      });
      entry = {
        source,
        root: shells?.root ?? copy,
        parent,
        copy,
        placement: null,
        size: null,
        observer,
        stale: false,
        played: new WeakSet(),
      };
      this.entries.set(source, entry);
    } else if (entry.stale) {
      const copy = copyOf(source);
      entry.parent.replaceChild(copy, entry.copy);
      entry.copy = copy;
      entry.stale = false;
      entry.played = new WeakSet();
    }
    if (!entry.root.isConnected) frame.appendChild(entry.root);
    if (!source.hasAttribute(ABOVE_BROWSER_COPIED_ATTRIBUTE)) {
      source.setAttribute(ABOVE_BROWSER_COPIED_ATTRIBUTE, 'true');
    }

    const { copy } = entry;
    copy.toggleAttribute(
      ABOVE_BROWSER_HOVER_ATTRIBUTE,
      source.matches(':hover'),
    );
    const style = this.window.getComputedStyle(source);
    if (style.position === 'fixed') {
      entry.placement = null;
      entry.size = renderedSize(source, style);
      pin(copy, entry.size);
    } else {
      entry.placement = rect;
      entry.size = null;
      place(copy, rect);
    }
    this.playAnimations(entry);
  }

  private travelOf(source: HTMLElement, rect: DOMRect): Rect {
    const now = {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
    };
    if (typeof source.getAnimations !== 'function') return now;
    const running = source
      .getAnimations()
      .filter((animation) => animation.playState === 'running');
    if (running.length === 0) return now;
    if (this.window.getComputedStyle(source).position !== 'fixed') return now;
    for (const animation of running) {
      animation.finished.then(this.schedule, this.schedule);
    }
    return union([
      now,
      {
        left: source.offsetLeft,
        top: source.offsetTop,
        right: source.offsetLeft + source.offsetWidth,
        bottom: source.offsetTop + source.offsetHeight,
      },
    ]);
  }

  private playAnimations(entry: MirrorEntry): void {
    const { source, copy } = entry;
    if (typeof source.getAnimations !== 'function') return;
    if (typeof copy.animate !== 'function') return;
    for (const animation of source.getAnimations()) {
      if (animation.playState !== 'running' || entry.played.has(animation)) {
        continue;
      }
      const effect = animation.effect;
      if (!(effect instanceof this.window.KeyframeEffect)) continue;
      entry.played.add(animation);
      const replay = copy.animate(effect.getKeyframes(), effect.getTiming());
      replay.currentTime = animation.currentTime;
    }
  }

  private removeEntry(entry: MirrorEntry): void {
    entry.observer.disconnect();
    entry.root.remove();
    entry.source.removeAttribute(ABOVE_BROWSER_COPIED_ATTRIBUTE);
    this.entries.delete(entry.source);
  }

  private clear(): void {
    setAboveBrowserMirrorPage(null);
    for (const entry of Array.from(this.entries.values())) {
      this.removeEntry(entry);
    }
    if (this.layer && this.sentBounds !== null) {
      this.sentBounds = null;
      void this.layer.setBounds(null);
    }
  }
}

export function installAboveBrowserMirror(document: Document): () => void {
  const mirror = new AboveBrowserMirror(document);
  mirror.start();
  return (): void => mirror.dispose();
}
