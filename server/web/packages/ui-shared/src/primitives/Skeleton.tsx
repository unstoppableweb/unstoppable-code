import {
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react';
import { Skeleton as MeasuredSkeleton } from 'skullet/react';
import { Ghost } from 'skullet/internal';
import { useReducedMotion } from '../lib/reduced-motion';
import { PlaceholderVisibilityContext } from '../lib/useDelayedFlag';

export const SKELETON_KEEP = { 'skullet-own': '' } as const;

export interface SkeletonProps {
  readonly loading: boolean;
  readonly children: ReactNode;
  readonly label?: string;
  readonly className?: string;
  readonly testId?: string;
}

const subscribeNever = (): (() => void) => () => {};

function useMeasurable(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
}

const SEPARATOR_TEXT = /^[•·|/\-–—]$/u;
const SEPARATOR_ATTRIBUTE = 'data-skeleton-separator';
const SMALL_MARK_PX = 18;
const DROP_ATTRIBUTE = 'data-skeleton-drop';
const CHIP_MAX_HEIGHT_PX = 32;
const CHIP_MAX_WIDTH_PX = 200;
const CHIP_ATTRIBUTE = 'data-skeleton-chip';
const SKULLET_BLOCK = 'skullet-block';

function isChip(element: Element): boolean {
  const { width, height } = element.getBoundingClientRect();
  if (height > CHIP_MAX_HEIGHT_PX || width > CHIP_MAX_WIDTH_PX) return false;
  const style = getComputedStyle(element);
  if (style.display === 'inline') return false;
  const fill = style.backgroundColor;
  return fill !== 'transparent' && fill !== 'rgba(0, 0, 0, 0)';
}

function isLowFidelityDetail(element: Element): boolean {
  const text = element.textContent?.trim() ?? '';
  if (text !== '') return false;
  const { width, height } = element.getBoundingClientRect();
  if (width === 0 && height === 0) return false;
  if (width > SMALL_MARK_PX || height > SMALL_MARK_PX) return false;
  if (element instanceof SVGElement || element instanceof HTMLImageElement) {
    return true;
  }
  return (element.parentElement?.textContent?.trim() ?? '') !== '';
}

function hasLayoutBox(element: Element): boolean {
  const { width, height } = element.getBoundingClientRect();
  return width !== 0 || height !== 0;
}

const SKULLET_IGNORE = 'skullet-ignore';

function isWideField(element: Element): boolean {
  if (
    !(element instanceof HTMLInputElement) &&
    !(element instanceof HTMLTextAreaElement) &&
    !(element instanceof HTMLSelectElement)
  ) {
    return false;
  }
  return element.getBoundingClientRect().width > CHIP_MAX_WIDTH_PX;
}

const REPLACED_ELEMENTS = new Set([
  'AUDIO',
  'CANVAS',
  'EMBED',
  'IFRAME',
  'IMG',
  'INPUT',
  'OBJECT',
  'PICTURE',
  'SELECT',
  'TEXTAREA',
  'VIDEO',
]);

function hasPaint(style: CSSStyleDeclaration): boolean {
  const fill = style.backgroundColor;
  return (
    (fill !== 'transparent' && fill !== 'rgba(0, 0, 0, 0)') ||
    style.backgroundImage !== 'none' ||
    parseFloat(style.borderTopWidth) > 0 ||
    parseFloat(style.borderLeftWidth) > 0
  );
}

function isEmptySlot(element: Element): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (REPLACED_ELEMENTS.has(element.tagName)) return false;
  if (element.childElementCount > 0) return false;
  if ((element.textContent ?? '') !== '') return false;
  return !hasPaint(getComputedStyle(element));
}

const SAMPLE_TEST_ID = 'data-skeleton-testid';

function hideSampleTestIds(root: HTMLElement): void {
  for (const element of root.querySelectorAll(
    ':is([skullet-loading], [data-skeleton-sample]) [data-testid]',
  )) {
    element.setAttribute(
      SAMPLE_TEST_ID,
      element.getAttribute('data-testid') ?? '',
    );
    element.removeAttribute('data-testid');
  }
}

const checkedPlain = new WeakMap<Element, string>();

function plainSignature(element: Element): string {
  return [
    element.getAttribute('class') ?? '',
    element.childElementCount,
    element.childElementCount === 0 ? (element.textContent ?? '') : '',
  ].join('\u0000');
}

function uncheckedSignature(element: Element): string | null {
  if (element.hasAttribute(DROP_ATTRIBUTE)) return null;
  if (element.hasAttribute(SKULLET_IGNORE)) return null;
  const signature = plainSignature(element);
  if (checkedPlain.get(element) === signature) return null;
  if (
    element.closest(
      `[${DROP_ATTRIBUTE}], [${SEPARATOR_ATTRIBUTE}], [skullet-own]`,
    )
  ) {
    return null;
  }
  if (element.closest(`[${CHIP_ATTRIBUTE}]`)) return null;
  return signature;
}

function hasUncheckedDetails(root: HTMLElement): boolean {
  for (const element of root.querySelectorAll('[skullet-ghost] *')) {
    if (uncheckedSignature(element) !== null) return true;
  }
  return false;
}

const MAX_MARKING_ROUNDS = 3;

function markLowFidelityDetails(root: HTMLElement): void {
  const candidates = Array.from(root.querySelectorAll('[skullet-ghost] *'));
  for (let round = 0; round < MAX_MARKING_ROUNDS; round += 1) {
    const ignored: Element[] = [];
    const separators: Element[] = [];
    const dropped: Element[] = [];
    const chips: Element[] = [];
    const plain: [Element, string][] = [];
    let marked: Element | null = null;
    for (const element of candidates) {
      if (marked?.contains(element)) continue;
      const signature = uncheckedSignature(element);
      if (signature === null) continue;
      if (isEmptySlot(element) || isWideField(element)) {
        ignored.push(element);
      } else if (SEPARATOR_TEXT.test(element.textContent?.trim() ?? '')) {
        separators.push(element);
        marked = element;
      } else if (isLowFidelityDetail(element)) {
        dropped.push(element);
        marked = element;
      } else if (isChip(element)) {
        chips.push(element);
        marked = element;
      } else if (hasLayoutBox(element)) {
        plain.push([element, signature]);
      }
    }
    for (const element of ignored) element.setAttribute(SKULLET_IGNORE, '');
    for (const element of separators) {
      element.setAttribute(SEPARATOR_ATTRIBUTE, '');
      element.setAttribute(SKULLET_IGNORE, '');
    }
    for (const element of dropped) element.setAttribute(DROP_ATTRIBUTE, '');
    for (const element of chips) {
      element.setAttribute(CHIP_ATTRIBUTE, '');
      element.setAttribute(SKULLET_BLOCK, '');
    }
    if (
      ignored.length + separators.length + dropped.length + chips.length ===
      0
    ) {
      for (const [element, signature] of plain) {
        checkedPlain.set(element, signature);
      }
      return;
    }
  }
}

function isShown(size: { width: number; height: number }): boolean {
  return size.width > 0 && size.height > 0;
}

const awaitingLayout = new WeakSet<Element>();
let layoutWatcher: ResizeObserver | null = null;

function stopAwaitingLayout(root: Element): void {
  if (awaitingLayout.delete(root)) layoutWatcher?.unobserve(root);
}

function markWhenLaidOut(root: HTMLElement): void {
  if (typeof ResizeObserver === 'undefined') {
    markLowFidelityDetails(root);
    return;
  }
  if (awaitingLayout.has(root)) return;
  layoutWatcher ??= new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      if (!isShown(contentRect)) continue;
      stopAwaitingLayout(target);
      if (target instanceof HTMLElement && target.isConnected) {
        markLowFidelityDetails(target);
      }
    }
  });
  awaitingLayout.add(root);
  layoutWatcher.observe(root);
}

const SLIVER_MAX_WIDTH_PX = 8;
const MARK_SQUARENESS_PX = 1;
const SAME_LINE_PX = 2;
const TEXT_BAR_MAX_HEIGHT_PX = 20;
const SAME_RUN_GAP_PX = 24;

interface DrawnBar {
  readonly element: HTMLElement;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function readBar(element: HTMLElement): DrawnBar {
  return {
    element,
    left: parseFloat(element.style.left),
    top: parseFloat(element.style.top),
    width: parseFloat(element.style.width),
    height: parseFloat(element.style.height),
  };
}

function clipToWidth(element: HTMLElement, maxWidth: number): void {
  const left = parseFloat(element.style.left);
  const width = parseFloat(element.style.width);
  if (Number.isNaN(left) || Number.isNaN(width)) return;
  if (left >= maxWidth) {
    element.remove();
  } else if (left + width > maxWidth) {
    element.style.width = `${maxWidth - left}px`;
  }
}

function simplifyDrawnBars(layer: ShadowRoot): void {
  const lines: DrawnBar[][] = [];
  const maxWidth =
    layer.host instanceof HTMLElement ? layer.host.clientWidth : 0;
  for (const child of Array.from(layer.children)) {
    if (child instanceof HTMLElement && maxWidth > 0) {
      clipToWidth(child, maxWidth);
    }
    if (
      !(child instanceof HTMLElement) ||
      !child.isConnected ||
      !child.hasAttribute('skullet-rect')
    ) {
      continue;
    }
    const bar = readBar(child);
    if (
      bar.width < SLIVER_MAX_WIDTH_PX &&
      Math.abs(bar.width - bar.height) > MARK_SQUARENESS_PX
    ) {
      child.remove();
      continue;
    }
    const line = lines.find((run) => {
      const first = run[0];
      const last = run.at(-1);
      if (first === undefined || last === undefined) return false;
      return (
        bar.height <= TEXT_BAR_MAX_HEIGHT_PX &&
        Math.abs(first.top - bar.top) <= SAME_LINE_PX &&
        Math.abs(first.height - bar.height) <= SAME_LINE_PX &&
        bar.left - (last.left + last.width) <= SAME_RUN_GAP_PX
      );
    });
    if (line) line.push(bar);
    else lines.push([bar]);
  }
  for (const [first, ...rest] of lines) {
    if (first === undefined || rest.length === 0) continue;
    const bars = [first, ...rest];
    const left = Math.min(...bars.map((bar) => bar.left));
    const right = Math.max(...bars.map((bar) => bar.left + bar.width));
    first.element.style.left = `${left}px`;
    first.element.style.width = `${right - left}px`;
    for (const bar of rest) bar.element.remove();
  }
  centerPillsOnLines(lines);
}

const PILL_ASPECT = 2;

function centerPillsOnLines(lines: readonly DrawnBar[][]): void {
  const heads = lines.flatMap(([first]) => (first ? [first] : []));
  for (const pill of heads) {
    if (pill.width < pill.height * PILL_ASPECT) continue;
    const line = heads.find(
      (bar) =>
        bar !== pill &&
        bar.height < pill.height &&
        bar.top < pill.top + pill.height &&
        pill.top < bar.top + bar.height,
    );
    if (!line) continue;
    const top = line.top + (line.height - pill.height) / 2;
    pill.element.style.top = `${top}px`;
  }
}

const DRAWN_BAR_CHANGES: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['style'],
};

function watchDrawnBars(root: HTMLElement): () => void {
  const layer = root.querySelector('[skullet-layer]')?.shadowRoot;
  if (!layer) return () => undefined;
  const observer = new MutationObserver(() => {
    observer.disconnect();
    simplifyDrawnBars(layer);
    observer.observe(layer, DRAWN_BAR_CHANGES);
  });
  simplifyDrawnBars(layer);
  observer.observe(layer, DRAWN_BAR_CHANGES);
  return () => observer.disconnect();
}

export function Skeleton({
  loading,
  children,
  label = 'Loading',
  className = '',
  testId,
}: SkeletonProps): JSX.Element {
  const measurable = useMeasurable();
  const placeholderVisible = useContext(PlaceholderVisibilityContext);
  const shouldMeasure = measurable && placeholderVisible;
  const reducedMotion = useReducedMotion();
  const statusRef = useRef<HTMLDivElement>(null);
  const seenCopyRef = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const root = statusRef.current;
    if (!loading || !root) return;
    hideSampleTestIds(root);
    if (!shouldMeasure) {
      seenCopyRef.current = null;
      return;
    }
    const copy = root.querySelector('[skullet-ghost]');
    const mounted = copy !== seenCopyRef.current;
    seenCopyRef.current = copy;
    if (!hasUncheckedDetails(root)) return;
    if (mounted && isShown(root.getBoundingClientRect())) {
      markLowFidelityDetails(root);
      return;
    }
    markWhenLaidOut(root);
  });
  useLayoutEffect(() => {
    const root = statusRef.current;
    if (!loading || !shouldMeasure || !root) return undefined;
    const stopWatchingBars = watchDrawnBars(root);
    return (): void => {
      stopWatchingBars();
      stopAwaitingLayout(root);
    };
  }, [loading, shouldMeasure, reducedMotion]);
  if (!loading) {
    return <div className={className}>{children}</div>;
  }
  return (
    <div
      ref={statusRef}
      role="status"
      data-testid={testId}
      data-skeleton-fidelity="low"
      className={className}
    >
      <span className="sr-only">{label}</span>
      {shouldMeasure ? (
        <MeasuredSkeleton key={reducedMotion ? 'still' : 'pulsing'} loading>
          {children}
        </MeasuredSkeleton>
      ) : (
        <div
          aria-hidden="true"
          inert
          className="invisible relative"
          data-skeleton-sample=""
        >
          {children}
        </div>
      )}
    </div>
  );
}

export function InlineMeasuredSkeleton({
  children,
  pulse = true,
  className,
  testId,
  style,
}: {
  readonly children: ReactNode;
  readonly pulse?: boolean;
  readonly className?: string;
  readonly testId?: string;
  readonly style?: CSSProperties;
}): JSX.Element {
  const rootRef = useRef<HTMLSpanElement>(null);
  const reducedMotion = useReducedMotion();
  useLayoutEffect(() => {
    if (!rootRef.current) return undefined;
    const ghost = new Ghost(rootRef.current, { exact: true });
    return (): void => ghost.destroy();
  }, [pulse, reducedMotion]);

  return (
    <span
      ref={rootRef}
      skullet-loading=""
      data-inline-static={!pulse || reducedMotion ? '' : undefined}
      data-testid={testId}
      aria-hidden="true"
      inert
      className={`inline-block max-w-full select-none ${className ?? ''}`}
      style={style}
    >
      <span skullet-ghost="">{children}</span>
      <span skullet-snapshot="" />
      <span skullet-layer="" />
    </span>
  );
}
