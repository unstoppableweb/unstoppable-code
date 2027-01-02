import {
  memo,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { Button } from '@canopy/ui-shared/components';

const COLLAPSED_VISIBLE_ROWS = 3;
const COLLAPSED_TOTAL_ROWS = COLLAPSED_VISIBLE_ROWS + 1;
const CUT_ROW_VISIBLE_FRACTION = 0.6;
const CUT_ROW_END_OPACITY = 0.12;
const EXTRA_REVEAL_PX = 6;
const FALLBACK_LINE_HEIGHT_PX = 20;
const OVERFLOW_TOLERANCE_ROWS = 0.5;
const MAX_TEXT_GAP_ROWS = 2;
const MAX_REMEMBERED_MEASUREMENTS = 2_000;
const FOCUSABLE_DESCENDANT_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex]';

interface RowBox {
  top: number;
  bottom: number;
}

function measureRowBoxes(element: HTMLElement): RowBox[] {
  if (
    typeof document.createRange !== 'function' ||
    typeof document.createTreeWalker !== 'function'
  ) {
    return [];
  }

  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const originTop = element.getBoundingClientRect().top;
  const boxes: RowBox[] = [];

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    if (typeof range.getClientRects !== 'function') return [];
    Array.from(range.getClientRects()).forEach((rect) => {
      if (rect.height <= 0 || rect.width <= 0) return;
      boxes.push({
        top: rect.top - originTop,
        bottom: rect.bottom - originTop,
      });
    });
  }

  boxes.sort((a, b) => a.top - b.top);

  const rows: RowBox[] = [];
  boxes.forEach((box) => {
    const previous = rows[rows.length - 1];
    if (previous && Math.abs(previous.top - box.top) < 1) {
      previous.bottom = Math.max(previous.bottom, box.bottom);
      return;
    }
    rows.push({ ...box });
  });
  return rows;
}

interface SuppressedFocusableAttributes {
  ariaHidden: string | null;
  tabIndex: string | null;
}

interface ClampGeometry {
  fadeStartPx: number;
  maxPx: number;
}

interface RememberedMeasurement {
  clamp: ClampGeometry;
  collapsible: boolean;
}

const rememberedMeasurements = new Map<string, RememberedMeasurement>();

function rememberMeasurement(
  key: string,
  measurement: RememberedMeasurement,
): void {
  rememberedMeasurements.delete(key);
  rememberedMeasurements.set(key, measurement);
  if (rememberedMeasurements.size <= MAX_REMEMBERED_MEASUREMENTS) return;
  const oldest = rememberedMeasurements.keys().next();
  if (!oldest.done) rememberedMeasurements.delete(oldest.value);
}

interface CollapsibleUserMessageContentProps {
  children: ReactNode;
  forceExpanded?: boolean;
  measurementKey?: string;
}

export const CollapsibleUserMessageContent = memo(
  function CollapsibleUserMessageContent({
    children,
    forceExpanded = false,
    measurementKey,
  }: CollapsibleUserMessageContentProps): JSX.Element {
    const contentRef = useRef<HTMLDivElement | null>(null);
    const suppressedFocusableRef = useRef(
      new Map<HTMLElement, SuppressedFocusableAttributes>(),
    );
    const [expanded, setExpanded] = useState(false);
    const [remembered] = useState(() =>
      measurementKey === undefined
        ? undefined
        : rememberedMeasurements.get(measurementKey),
    );
    const [collapsible, setCollapsible] = useState(
      remembered?.collapsible ?? false,
    );
    const [clamp, setClamp] = useState<ClampGeometry>(
      () =>
        remembered?.clamp ?? {
          fadeStartPx: FALLBACK_LINE_HEIGHT_PX * COLLAPSED_VISIBLE_ROWS,
          maxPx: FALLBACK_LINE_HEIGHT_PX * COLLAPSED_TOTAL_ROWS,
        },
    );
    const [layoutRevision, setLayoutRevision] = useState(0);

    useEffect(() => {
      const el = contentRef.current;
      if (!el) return undefined;
      const measure = (): void => {
        const rows = measureRowBoxes(el);
        const cutRow = rows[COLLAPSED_TOTAL_ROWS - 1];
        const lastRow = rows[rows.length - 1];
        const parsed = Number.parseFloat(
          window.getComputedStyle(el).lineHeight,
        );
        const lineHeight =
          Number.isFinite(parsed) && parsed > 0
            ? parsed
            : FALLBACK_LINE_HEIGHT_PX;
        const endsWithinVisibleRows =
          !cutRow &&
          lastRow !== undefined &&
          el.scrollHeight - lastRow.bottom < lineHeight &&
          rows.every(
            (row, index) =>
              row.top - (rows[index - 1]?.bottom ?? 0) <
              lineHeight * MAX_TEXT_GAP_ROWS,
          );
        let geometry: ClampGeometry;
        if (cutRow) {
          geometry = {
            fadeStartPx: cutRow.top,
            maxPx:
              cutRow.top +
              (cutRow.bottom - cutRow.top) * CUT_ROW_VISIBLE_FRACTION +
              EXTRA_REVEAL_PX,
          };
        } else {
          geometry = {
            fadeStartPx: lineHeight * COLLAPSED_VISIBLE_ROWS,
            maxPx:
              lineHeight * (COLLAPSED_VISIBLE_ROWS + CUT_ROW_VISIBLE_FRACTION) +
              EXTRA_REVEAL_PX,
          };
        }
        setClamp((previous) =>
          previous.fadeStartPx === geometry.fadeStartPx &&
          previous.maxPx === geometry.maxPx
            ? previous
            : geometry,
        );

        const slack =
          (geometry.maxPx - geometry.fadeStartPx) * OVERFLOW_TOLERANCE_ROWS;
        const nextCollapsible =
          !endsWithinVisibleRows && el.scrollHeight > geometry.maxPx + slack;
        setCollapsible(nextCollapsible);
        if (measurementKey !== undefined) {
          rememberMeasurement(measurementKey, {
            clamp: geometry,
            collapsible: nextCollapsible,
          });
        }
        if (
          nextCollapsible &&
          (suppressedFocusableRef.current.size > 0 ||
            el.querySelector(FOCUSABLE_DESCENDANT_SELECTOR))
        ) {
          setLayoutRevision((revision) => revision + 1);
        }
      };
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return (): void => observer.disconnect();
    }, [measurementKey]);

    const collapsed = collapsible && !expanded && !forceExpanded;
    const { fadeStartPx, maxPx: collapsedMaxPx } = clamp;

    useEffect(() => {
      const suppressed = suppressedFocusableRef.current;
      const restoreSuppressed = (): void => {
        suppressed.forEach((attributes, element) => {
          if (attributes.tabIndex === null) {
            element.removeAttribute('tabindex');
          } else {
            element.setAttribute('tabindex', attributes.tabIndex);
          }
          if (attributes.ariaHidden === null) {
            element.removeAttribute('aria-hidden');
          } else {
            element.setAttribute('aria-hidden', attributes.ariaHidden);
          }
        });
        suppressed.clear();
      };

      restoreSuppressed();
      const content = contentRef.current;
      if (!collapsed || !content) return undefined;

      const focusable = content.querySelectorAll<HTMLElement>(
        FOCUSABLE_DESCENDANT_SELECTOR,
      );
      if (!focusable.length) return undefined;
      const hiddenBoundary =
        content.getBoundingClientRect().top + collapsedMaxPx;
      focusable.forEach((element) => {
        if (element.getBoundingClientRect().top < hiddenBoundary) return;
        suppressed.set(element, {
          tabIndex: element.getAttribute('tabindex'),
          ariaHidden: element.getAttribute('aria-hidden'),
        });
        element.setAttribute('tabindex', '-1');
        element.setAttribute('aria-hidden', 'true');
      });

      return restoreSuppressed;
    }, [children, collapsed, collapsedMaxPx, layoutRevision]);

    return (
      <div
        className={`group/collapse relative flex flex-col gap-1${collapsed ? ' -mb-1.5' : ''}`}
      >
        <div
          ref={contentRef}
          data-testid="user-message-content"
          data-collapsed={collapsed ? 'true' : 'false'}
          data-collapsible={collapsible ? 'true' : undefined}
          data-collapsed-max-px={collapsedMaxPx}
          style={
            collapsed
              ? {
                  maxHeight: `${collapsedMaxPx}px`,
                  overflow: 'hidden',
                  maskImage: `linear-gradient(to bottom, rgb(0 0 0) ${fadeStartPx}px, rgb(0 0 0 / ${CUT_ROW_END_OPACITY}) ${collapsedMaxPx}px)`,
                }
              : undefined
          }
        >
          {children}
        </div>
        {collapsible && !forceExpanded && (
          <div
            className={`flex justify-center opacity-0 transition-opacity focus-within:opacity-100 group-hover/collapse:opacity-100 ${
              expanded ? '' : 'absolute inset-x-0 bottom-1'
            }`}
          >
            <Button
              size="compact"
              aria-expanded={expanded}
              data-testid={
                expanded ? 'user-message-show-less' : 'user-message-show-more'
              }
              onClick={(): void => setExpanded((value) => !value)}
            >
              {expanded ? 'Show less' : 'Show more'}
            </Button>
          </div>
        )}
      </div>
    );
  },
);
