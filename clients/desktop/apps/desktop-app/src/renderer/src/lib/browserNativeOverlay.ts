import { ABOVE_BROWSER_ATTRIBUTE } from '@canopy/ui-shared/lib/above-browser';

export const BROWSER_NATIVE_VIEW_OVERLAY_ATTRIBUTE =
  'data-canopy-browser-native-overlay';

export const BROWSER_NATIVE_VIEW_OVERLAY_LAYERS = [
  'drawer',
  'modal',
  'dropdown',
  'toast',
  'tooltip',
  'spotlight',
] as const;

export const BROWSER_NATIVE_VIEW_OVERLAY_SELECTOR = [
  `[${BROWSER_NATIVE_VIEW_OVERLAY_ATTRIBUTE}="true"]`,
  '[aria-modal="true"]',
  '[role="dialog"]',
  '[role="listbox"]',
  '[role="menu"]',
  ...BROWSER_NATIVE_VIEW_OVERLAY_LAYERS.flatMap((layer) => [
    `.z-${layer}`,
    `[style*="--z-index-${layer}"]`,
  ]),
].join(', ');

const BROWSER_NATIVE_VIEW_OVERLAY_MARKER_SELECTOR = `[${BROWSER_NATIVE_VIEW_OVERLAY_ATTRIBUTE}]`;

export const OVERLAY_LAYER_UNLIFTABLE_ATTRIBUTE =
  'data-overlay-layer-unliftable';

export const BROWSER_NATIVE_VIEW_AVAILABLE_ATTRIBUTE =
  'data-browser-native-view-available';

export const ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE =
  'data-above-browser-native-page';

export const NATIVE_PAGE_AREA_SELECTOR = `[${BROWSER_NATIVE_VIEW_AVAILABLE_ATTRIBUTE}="true"], [${ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE}="true"]`;

export const BROWSER_NATIVE_VIEW_COVERED_ATTRIBUTE =
  'data-browser-native-view-covered';

export const BROWSER_PAGE_AREA_ID_ATTRIBUTE = 'data-browser-page-area-id';

export function isBrowserPageCovered(browserId: string): boolean {
  if (typeof document === 'undefined') return false;
  const area = Array.from(
    document.querySelectorAll(`[${BROWSER_PAGE_AREA_ID_ATTRIBUTE}]`),
  ).find(
    (element) =>
      element.getAttribute(BROWSER_PAGE_AREA_ID_ATTRIBUTE) === browserId,
  );
  return (
    area !== undefined &&
    (area.getAttribute(BROWSER_NATIVE_VIEW_COVERED_ATTRIBUTE) === 'true' ||
      hasBrowserNativeViewOverlay(document, area.getBoundingClientRect()))
  );
}

export const BROWSER_NATIVE_VIEW_FROZEN_ATTRIBUTE =
  'data-browser-native-view-frozen';

export const BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT =
  'canopy:browser-native-view-cover-changed';

const NATIVE_PAGE_AREA_STATE_ATTRIBUTES = {
  covered: BROWSER_NATIVE_VIEW_COVERED_ATTRIBUTE,
  frozen: BROWSER_NATIVE_VIEW_FROZEN_ATTRIBUTE,
} as const;

export function publishNativePageAreaState(
  area: Element,
  state: keyof typeof NATIVE_PAGE_AREA_STATE_ATTRIBUTES,
  on: boolean,
): void {
  const attribute = NATIVE_PAGE_AREA_STATE_ATTRIBUTES[state];
  const value = on ? 'true' : 'false';
  if (area.getAttribute(attribute) === value) return;
  area.setAttribute(attribute, value);
  window.dispatchEvent(new Event(BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT));
}

const HIDDEN_ATTRIBUTE_SELECTOR = '[hidden], [inert], [aria-hidden="true"]';

const ABOVE_BROWSER_SELECTOR = `[${ABOVE_BROWSER_ATTRIBUTE}]`;

let aboveBrowserMirrorActive = false;
let aboveBrowserMirrorPage: BrowserNativeViewOverlayTargetRect | null = null;

export function setAboveBrowserMirrorActive(active: boolean): void {
  if (aboveBrowserMirrorActive === active) {
    return;
  }
  aboveBrowserMirrorActive = active;
  notifyBrowserOverlayTopologyChanged();
}

export function setAboveBrowserMirrorPage(
  page: BrowserNativeViewOverlayTargetRect | null,
): void {
  const current = aboveBrowserMirrorPage;
  if (
    current === page ||
    (current !== null &&
      page !== null &&
      current.left === page.left &&
      current.top === page.top &&
      current.right === page.right &&
      current.bottom === page.bottom)
  ) {
    return;
  }
  aboveBrowserMirrorPage = page;
  notifyBrowserOverlayTopologyChanged();
}

function mirrorDraws(
  targetRect: BrowserNativeViewOverlayTargetRect | null,
): boolean {
  return (
    aboveBrowserMirrorActive &&
    (targetRect === null ||
      aboveBrowserMirrorPage === null ||
      rectsOverlap(targetRect, aboveBrowserMirrorPage))
  );
}

function isOptedOutOfNativeOverlay(element: Element): boolean {
  return (
    element
      .closest(BROWSER_NATIVE_VIEW_OVERLAY_MARKER_SELECTOR)
      ?.getAttribute(BROWSER_NATIVE_VIEW_OVERLAY_ATTRIBUTE) === 'false'
  );
}

interface BrowserNativeViewOverlayTargetRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function isElementVisibleForNativeOverlay(
  element: Element,
  skipMarked: boolean,
): element is HTMLElement {
  if (!(element instanceof HTMLElement) || !element.isConnected) {
    return false;
  }

  if (
    element.closest(HIDDEN_ATTRIBUTE_SELECTOR) ||
    isOptedOutOfNativeOverlay(element) ||
    (skipMarked && element.closest(ABOVE_BROWSER_SELECTOR))
  ) {
    return false;
  }

  let current: HTMLElement | null = element;
  while (current) {
    const style = window.getComputedStyle(current);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse'
    ) {
      return false;
    }
    current = current.parentElement;
  }

  return true;
}

function rectsOverlap(
  a: BrowserNativeViewOverlayTargetRect,
  b: BrowserNativeViewOverlayTargetRect,
): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) {
    return false;
  }
  return (
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  );
}

function intersectsTargetRect(
  element: HTMLElement,
  targetRect: BrowserNativeViewOverlayTargetRect | null,
): boolean {
  if (targetRect === null) {
    return true;
  }
  return rectsOverlap(element.getBoundingClientRect(), targetRect);
}

let cachedOverlayElements: Element[] | null = null;
let cachedTopologyElements: Element[] | null = null;

function overlayElements(root: ParentNode): Element[] {
  const observer = overlayTopologyObserver;
  if (observer === null || root !== document) {
    return Array.from(
      root.querySelectorAll(BROWSER_NATIVE_VIEW_OVERLAY_SELECTOR),
    );
  }
  const undelivered = observer.takeRecords();
  if (undelivered.length > 0) {
    const change = topologyChange(undelivered);
    if (change === 'set') {
      cachedOverlayElements = null;
      cachedTopologyElements = null;
    }
    queueMicrotask(() => notifyOverlayTopologyListeners(undelivered, change));
  }
  cachedOverlayElements ??= Array.from(
    document.querySelectorAll(BROWSER_NATIVE_VIEW_OVERLAY_SELECTOR),
  );
  return cachedOverlayElements;
}

export function hasBrowserNativeViewOverlay(
  root: ParentNode = document,
  targetRect: BrowserNativeViewOverlayTargetRect | null = null,
): boolean {
  const skipMarked = mirrorDraws(targetRect);
  return overlayElements(root).some(
    (element) =>
      isElementVisibleForNativeOverlay(element, skipMarked) &&
      intersectsTargetRect(element, targetRect),
  );
}

export function findBrowserNativeViewOverlays(
  root: ParentNode,
  targetRect: BrowserNativeViewOverlayTargetRect,
): HTMLElement[] {
  const skipMarked = mirrorDraws(targetRect);
  const overlays = overlayElements(root).filter(
    (element): element is HTMLElement =>
      isElementVisibleForNativeOverlay(element, skipMarked) &&
      intersectsTargetRect(element, targetRect),
  );
  return overlays.filter(
    (element) =>
      !overlays.some((other) => other !== element && other.contains(element)),
  );
}

type OverlayTopologyListener = () => void;

interface OverlayTopologySubscriber {
  readonly listener: OverlayTopologyListener;
  readonly everyChange?: () => boolean;
}

const overlayTopologySubscribers = new Set<OverlayTopologySubscriber>();
let overlayTopologyObserver: MutationObserver | null = null;

const OVERLAY_OBSERVED_ATTRIBUTES = [
  'aria-hidden',
  'aria-modal',
  ABOVE_BROWSER_ATTRIBUTE,
  'class',
  BROWSER_NATIVE_VIEW_OVERLAY_ATTRIBUTE,
  BROWSER_NATIVE_VIEW_AVAILABLE_ATTRIBUTE,
  ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE,
  OVERLAY_LAYER_UNLIFTABLE_ATTRIBUTE,
  'hidden',
  'role',
  'style',
];

const OVERLAY_TOPOLOGY_SELECTOR = [
  BROWSER_NATIVE_VIEW_OVERLAY_SELECTOR,
  BROWSER_NATIVE_VIEW_OVERLAY_MARKER_SELECTOR,
  ABOVE_BROWSER_SELECTOR,
  `[${BROWSER_NATIVE_VIEW_AVAILABLE_ATTRIBUTE}]`,
  `[${ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE}]`,
].join(', ');

const OVERLAY_LAYER_VALUE = new RegExp(
  `(?:^|\\s)z-(?:${BROWSER_NATIVE_VIEW_OVERLAY_LAYERS.join('|')})(?:\\s|$)|--z-index-(?:${BROWSER_NATIVE_VIEW_OVERLAY_LAYERS.join('|')})`,
);

const INLINE_DISPLAY = /(?:^|;)\s*display\s*:\s*([^;]+)/;
const INLINE_VISIBILITY = /(?:^|;)\s*visibility\s*:\s*([^;]+)/;

function inlineVisibilityChanged(
  oldStyle: string | null,
  element: HTMLElement,
): boolean {
  const before = oldStyle ?? '';
  const display = INLINE_DISPLAY.exec(before)?.[1]?.trim() ?? '';
  const visibility = INLINE_VISIBILITY.exec(before)?.[1]?.trim() ?? '';
  return (
    display !== element.style.display || visibility !== element.style.visibility
  );
}

type OverlayTopologyChange = 'none' | 'moved' | 'set';

function isOrHoldsOverlayTopology(node: Node): boolean {
  return (
    node instanceof Element &&
    (node.matches(OVERLAY_TOPOLOGY_SELECTOR) ||
      node.querySelector(OVERLAY_TOPOLOGY_SELECTOR) !== null)
  );
}

function overlayTopologyChange(
  record: MutationRecord,
  inDocument: () => readonly Element[],
): OverlayTopologyChange {
  const touches = (node: Node): boolean =>
    node instanceof Element &&
    (node.matches(OVERLAY_TOPOLOGY_SELECTOR) ||
      inDocument().some((element) => node.contains(element)));
  if (record.type === 'childList') {
    for (const node of Array.from(record.addedNodes)) {
      if (isOrHoldsOverlayTopology(node)) return 'set';
    }
    for (const node of Array.from(record.removedNodes)) {
      if (isOrHoldsOverlayTopology(node)) return 'set';
    }
    const parent =
      record.target instanceof Element
        ? record.target
        : record.target.parentElement;
    return parent?.closest(BROWSER_NATIVE_VIEW_OVERLAY_SELECTOR) != null
      ? 'moved'
      : 'none';
  }
  if (record.type !== 'attributes') return 'none';
  const target = record.target;
  const onLayer =
    (record.attributeName === 'class' || record.attributeName === 'style') &&
    target instanceof Element
      ? {
          before:
            record.oldValue !== null &&
            OVERLAY_LAYER_VALUE.test(record.oldValue),
          now: OVERLAY_LAYER_VALUE.test(
            target.getAttribute(record.attributeName) ?? '',
          ),
        }
      : null;
  if (onLayer !== null && onLayer.before !== onLayer.now) return 'set';
  if (
    record.attributeName !== 'class' &&
    record.attributeName !== 'style' &&
    record.attributeName !== 'hidden' &&
    record.attributeName !== 'aria-hidden'
  ) {
    return 'set';
  }
  if (
    record.attributeName === 'style' &&
    target instanceof HTMLElement &&
    !inlineVisibilityChanged(record.oldValue, target)
  ) {
    return target.matches(OVERLAY_TOPOLOGY_SELECTOR) ? 'moved' : 'none';
  }
  return touches(target) ? 'set' : 'none';
}

function topologyChange(
  records: readonly MutationRecord[],
): OverlayTopologyChange {
  const inDocument = (): readonly Element[] => {
    cachedTopologyElements ??= Array.from(
      document.querySelectorAll(OVERLAY_TOPOLOGY_SELECTOR),
    );
    return cachedTopologyElements;
  };
  let strongest: OverlayTopologyChange = 'none';
  for (const record of records) {
    const change = overlayTopologyChange(record, inDocument);
    if (change === 'set') return 'set';
    if (change === 'moved') strongest = 'moved';
  }
  return strongest;
}

function notifyOverlayTopologyListeners(
  records?: readonly MutationRecord[],
  judged?: OverlayTopologyChange,
): void {
  const change =
    judged ?? (records === undefined ? 'set' : topologyChange(records));
  const relevant = change !== 'none';
  if (change === 'set') {
    cachedOverlayElements = null;
    cachedTopologyElements = null;
  }
  for (const subscriber of Array.from(overlayTopologySubscribers)) {
    if (relevant || subscriber.everyChange?.() === true) {
      subscriber.listener();
    }
  }
}

export function notifyBrowserOverlayTopologyChanged(): void {
  notifyOverlayTopologyListeners();
}

export function subscribeBrowserOverlayTopology(
  listener: OverlayTopologyListener,
  options: { everyChange?: () => boolean } = {},
): () => void {
  const subscriber: OverlayTopologySubscriber = {
    listener,
    everyChange: options.everyChange,
  };
  overlayTopologySubscribers.add(subscriber);
  if (
    overlayTopologyObserver === null &&
    typeof MutationObserver !== 'undefined' &&
    typeof document !== 'undefined' &&
    document.body
  ) {
    overlayTopologyObserver = new MutationObserver((records) => {
      notifyOverlayTopologyListeners(records);
    });
    overlayTopologyObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OVERLAY_OBSERVED_ATTRIBUTES,
      attributeOldValue: true,
    });
  }
  let unsubscribed = false;
  return (): void => {
    if (unsubscribed) {
      return;
    }
    unsubscribed = true;
    overlayTopologySubscribers.delete(subscriber);
    if (overlayTopologySubscribers.size === 0 && overlayTopologyObserver) {
      overlayTopologyObserver.disconnect();
      overlayTopologyObserver = null;
      cachedOverlayElements = null;
      cachedTopologyElements = null;
    }
  };
}
