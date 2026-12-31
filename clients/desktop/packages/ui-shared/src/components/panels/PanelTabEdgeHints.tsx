'use client';

import { ControlButton } from '../../primitives/Button';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import { prefersReducedMotion } from '../../lib/reduced-motion';
import { ThinkingSpinner } from '../../primitives/ThinkingSpinner';
import { Tooltip } from '../../primitives/Tooltip';

export function edgeHintClearance(
  strip: HTMLElement,
  side: 'start' | 'end',
): number {
  const wrap = strip.parentElement;
  if (wrap === null) return 0;
  const hintWidth =
    Number.parseFloat(
      wrap.style.getPropertyValue(
        `--canopy-panel-tab-edge-count-${side}-width`,
      ),
    ) || 0;
  if (hintWidth === 0) return 0;
  const fadeWidth =
    Number.parseFloat(
      getComputedStyle(wrap).getPropertyValue('--canopy-scroll-fade-width'),
    ) || 20;
  return hintWidth + fadeWidth + 4;
}

export interface HiddenBusyTabs {
  readonly start: readonly HTMLElement[];
  readonly end: readonly HTMLElement[];
  readonly reveal: (side: 'start' | 'end') => void;
  readonly width: number;
}

interface HiddenLists {
  readonly start: readonly HTMLElement[];
  readonly end: readonly HTMLElement[];
  readonly width: number;
}

const NONE: HiddenLists = { start: [], end: [], width: 0 };

function measureHidden(strip: HTMLElement, busyAttribute: string): HiddenLists {
  const box = strip.getBoundingClientRect();
  const atStart = strip.scrollLeft <= 0;
  const atEnd = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
  const left = box.left + (atStart ? 0 : edgeHintClearance(strip, 'start'));
  const right = box.right - (atEnd ? 0 : edgeHintClearance(strip, 'end'));
  const start: HTMLElement[] = [];
  const end: HTMLElement[] = [];
  for (const busy of Array.from(
    strip.querySelectorAll<HTMLElement>(`[${busyAttribute}]`),
  )) {
    const tab = busy.closest<HTMLElement>('[role="tab"]');
    if (tab === null) continue;
    const rect = tab.getBoundingClientRect();
    const middle = rect.left + rect.width / 2;
    if (middle < left) start.push(tab);
    else if (middle > right) end.push(tab);
  }
  return { start, end, width: strip.clientWidth };
}

function sameTabs(
  a: readonly HTMLElement[],
  b: readonly HTMLElement[],
): boolean {
  return a.length === b.length && a.every((tab, index) => tab === b[index]);
}

export function useHiddenBusyTabs(
  stripRef: RefObject<HTMLElement | null>,
  overflowing: boolean,
  busyAttribute: string,
): HiddenBusyTabs {
  const [hidden, setHidden] = useState<HiddenLists>(NONE);

  useEffect(() => {
    const strip = stripRef.current;
    if (!overflowing || strip === null) {
      setHidden(NONE);
      return undefined;
    }
    const view = strip.ownerDocument.defaultView;
    let frame: number | null = null;
    const measure = (): void => {
      frame = null;
      const next = measureHidden(strip, busyAttribute);
      setHidden((previous) =>
        sameTabs(previous.start, next.start) &&
        sameTabs(previous.end, next.end) &&
        (previous.width === next.width ||
          next.start.length + next.end.length === 0)
          ? previous
          : next,
      );
    };
    const schedule = (): void => {
      if (frame === null) frame = view?.requestAnimationFrame(measure) ?? null;
    };
    measure();
    strip.addEventListener('scroll', schedule, { passive: true });
    const mutations =
      view && 'MutationObserver' in view
        ? new view.MutationObserver(schedule)
        : null;
    mutations?.observe(strip, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [busyAttribute, 'data-active'],
    });
    if (strip.parentElement) {
      mutations?.observe(strip.parentElement, {
        attributes: true,
        attributeFilter: ['style'],
      });
    }
    const resize =
      view && 'ResizeObserver' in view
        ? new view.ResizeObserver(schedule)
        : null;
    resize?.observe(strip);
    return (): void => {
      strip.removeEventListener('scroll', schedule);
      mutations?.disconnect();
      resize?.disconnect();
      if (frame !== null) view?.cancelAnimationFrame(frame);
    };
  }, [stripRef, overflowing, busyAttribute]);

  const reveal = useCallback(
    (side: 'start' | 'end'): void => {
      const strip = stripRef.current;
      const tab =
        side === 'start'
          ? hidden.start[hidden.start.length - 1]
          : hidden.end[0];
      if (strip === null || tab === undefined) return;
      const box = strip.getBoundingClientRect();
      const rect = tab.getBoundingClientRect();
      const margin = Math.max(48, edgeHintClearance(strip, side));
      const delta =
        side === 'start'
          ? rect.left - box.left - margin
          : rect.right - box.right + margin;
      strip.scrollBy({
        left: delta,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    },
    [stripRef, hidden],
  );

  return { start: hidden.start, end: hidden.end, reveal, width: hidden.width };
}

function hiddenRunningLabel(count: number, where: string): string {
  return `${count} running ${count === 1 ? 'tab' : 'tabs'} ${where}`;
}

const EDGE_HINT_CLEARANCE = 4;

const FULL_HINT_CLEARANCE = 126;
const COMPACT_HINT_CLEARANCE = 78;

type EdgeHintSize = 'full' | 'compact';

function edgeHintSize(
  width: number,
  sides: number,
  minTabWidth: number,
): EdgeHintSize | null {
  const room = width - minTabWidth;
  if (sides * FULL_HINT_CLEARANCE <= room) return 'full';
  if (sides * COMPACT_HINT_CLEARANCE <= room) return 'compact';
  return null;
}

function EdgeHint({
  side,
  count,
  size,
  testIdPrefix,
  onReveal,
}: {
  readonly side: 'start' | 'end';
  readonly count: number;
  readonly size: EdgeHintSize;
  readonly testIdPrefix: string;
  readonly onReveal: () => void;
}): JSX.Element {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const hint = ref.current;
    const wrap = hint?.closest<HTMLElement>('.canopy-panel-tab-strip-wrap');
    if (!hint || !wrap) return undefined;
    const property = `--canopy-panel-tab-edge-count-${side}-width`;
    const publish = (): void => {
      wrap.style.setProperty(
        property,
        `${Math.ceil(hint.getBoundingClientRect().width) + EDGE_HINT_CLEARANCE}px`,
      );
    };
    publish();
    const view = hint.ownerDocument.defaultView;
    const resize =
      view && 'ResizeObserver' in view
        ? new view.ResizeObserver(publish)
        : null;
    resize?.observe(hint);
    return (): void => {
      resize?.disconnect();
      wrap.style.removeProperty(property);
    };
  }, [side, size]);
  const label = hiddenRunningLabel(
    count,
    side === 'start' ? 'to the left' : 'to the right',
  );
  return (
    <span className="canopy-panel-tab-edge-anchor" data-side={side}>
      <Tooltip label={label}>
        <ControlButton
          ref={ref}
          type="button"
          presentation="panel-tab-edge-count"
          data-side={side}
          data-size={size}
          aria-label={label}
          tabIndex={-1}
          data-testid={`${testIdPrefix}-${side}`}
          onClick={onReveal}
        >
          <span className="canopy-panel-tab-edge-count-icon">
            <ThinkingSpinner sizePx={10} tone="accent" />
          </span>
          <span>{size === 'full' ? `${count} running` : count}</span>
        </ControlButton>
      </Tooltip>
    </span>
  );
}

export function PanelTabEdgeHints({
  hidden,
  minTabWidth,
  testIdPrefix = 'panel-tab-edge-hint',
}: {
  readonly hidden: HiddenBusyTabs;
  readonly minTabWidth: number;
  readonly testIdPrefix?: string;
}): JSX.Element | null {
  const sides =
    (hidden.start.length > 0 ? 1 : 0) + (hidden.end.length > 0 ? 1 : 0);
  const size = edgeHintSize(hidden.width, sides, minTabWidth);
  if (sides === 0 || size === null) return null;
  return (
    <>
      {hidden.start.length > 0 ? (
        <EdgeHint
          side="start"
          count={hidden.start.length}
          size={size}
          testIdPrefix={testIdPrefix}
          onReveal={(): void => hidden.reveal('start')}
        />
      ) : null}
      {hidden.end.length > 0 ? (
        <EdgeHint
          side="end"
          count={hidden.end.length}
          size={size}
          testIdPrefix={testIdPrefix}
          onReveal={(): void => hidden.reveal('end')}
        />
      ) : null}
    </>
  );
}
