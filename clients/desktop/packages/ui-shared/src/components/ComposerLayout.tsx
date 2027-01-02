'use client';

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { COMPOSER_STOPPING_WAITING_FOR_WAKE_LABEL } from './composer-send-button-copy';

export type ComposerPresentationDensity =
  | 'comfortable'
  | 'cozy'
  | 'compact'
  | 'minimal';

export {
  ONE_LINE_COMPOSER_BOX_STYLE,
  ONE_LINE_COMPOSER_CLASS_NAMES,
} from './composerLayoutClasses';

const EXPANDED_EDITOR_MAX_HEIGHT_CLASS_NAMES: Record<
  ComposerPresentationDensity,
  string
> = {
  comfortable: 'max-h-50',
  cozy: 'max-h-40',
  compact: 'max-h-30',
  minimal: 'max-h-16',
};

export {
  TERMINAL_MODE_ERROR_SHELL_CLASS,
  TERMINAL_MODE_SHELL_CLASS,
  TerminalModeLabel,
} from './TerminalComposerMode';

export function expandedComposerEditorContainerClassName(
  density: ComposerPresentationDensity,
): string {
  return `${EXPANDED_EDITOR_MAX_HEIGHT_CLASS_NAMES[density]} cursor-text overflow-y-auto px-4 pt-3.5 pb-1`;
}

const COMPOSER_RESIZE_DURATION_MS = 200;
const COMPOSER_RESIZE_EASING = 'cubic-bezier(0.2, 0, 0, 1)';

export function useAnimatedComposerBox(
  boxRef: RefObject<HTMLElement | null>,
  resetKey?: unknown,
): void {
  const lastRef = useRef<{ height: number; radius: string } | null>(null);
  const animationRef = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return undefined;
    const view = box.ownerDocument.defaultView;
    const reducedMotion =
      view?.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;

    const measure = (
      entry?: ResizeObserverEntry,
    ): { height: number; radius: string } => ({
      height:
        entry?.borderBoxSize?.[0]?.blockSize ??
        box.getBoundingClientRect().height,
      radius: getComputedStyle(box).borderTopLeftRadius,
    });

    lastRef.current = measure();
    const observer = new ResizeObserver((entries) => {
      if (animationRef.current?.playState === 'running') return;
      const previous = lastRef.current;
      const next = measure(entries.find((entry) => entry.target === box));
      lastRef.current = next;
      if (
        previous === null ||
        Math.abs(previous.height - next.height) < 1 ||
        previous.radius === next.radius ||
        reducedMotion?.matches === true ||
        typeof box.animate !== 'function'
      ) {
        return;
      }
      const animation = box.animate(
        [
          {
            height: `${previous.height}px`,
            borderRadius: previous.radius,
            overflow: 'hidden',
          },
          {
            height: `${next.height}px`,
            borderRadius: next.radius,
            overflow: 'hidden',
          },
        ],
        {
          duration: COMPOSER_RESIZE_DURATION_MS,
          easing: COMPOSER_RESIZE_EASING,
        },
      );
      animationRef.current = animation;
      animation.onfinish = (): void => {
        animationRef.current = null;
        lastRef.current = measure();
      };
    });
    observer.observe(box);
    const stopForReducedMotion = (): void => {
      if (reducedMotion?.matches) animationRef.current?.cancel();
    };
    reducedMotion?.addEventListener('change', stopForReducedMotion);
    return (): void => {
      reducedMotion?.removeEventListener('change', stopForReducedMotion);
      observer.disconnect();
      animationRef.current?.cancel();
      animationRef.current = null;
    };
  }, [boxRef, resetKey]);
}

export const TOUCH_ONE_LINE_EDITOR_CONTAINER_CLASS =
  'max-h-11 min-h-11 cursor-text overflow-hidden px-1 py-3 lg:max-h-8 lg:min-h-8 lg:py-1.5 [&_[data-slate-placeholder]]:truncate';

export interface UseOneLineComposerOptions {
  measurementText?: string;
  boxRef: RefObject<HTMLElement | null>;
  hasDraftText: boolean;
  allowed: boolean;
  draftRevision: unknown;
  minTextWidth?: number;
  sideContentKey?: string;
}

const ONE_LINE_RETURN_SLACK_PX = 8;

const CRAMPED_RETURN_SLACK_PX = 24;

export const CHAT_COMPOSER_MIN_TEXT_WIDTH_PX = 160;

function measureSingleLine(editable: HTMLElement): number | null {
  if (editable.children.length !== 1) return null;
  const block = editable.firstElementChild;
  if (!block) return null;
  const range = editable.ownerDocument.createRange();
  range.selectNodeContents(block);
  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0,
  );
  if (rects.length === 0) return 0;
  const top = rects[0]?.top ?? 0;
  if (rects.some((rect) => Math.abs(rect.top - top) > 2)) return null;
  const left = Math.min(...rects.map((rect) => rect.left));
  const right = Math.max(...rects.map((rect) => rect.right));
  return right - left;
}

export function useOneLineComposer({
  boxRef,
  hasDraftText,
  allowed,
  draftRevision,
  minTextWidth,
  sideContentKey,
  measurementText,
}: UseOneLineComposerOptions): boolean {
  const [expanded, setExpanded] = useState(false);
  const [cramped, setCramped] = useState(false);
  const crampedAtWidthRef = useRef<number | null>(null);
  const inline = allowed && !expanded && !cramped;
  const inlineSlotWidthRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    crampedAtWidthRef.current = null;
    setCramped(false);
  }, [sideContentKey]);

  useLayoutEffect(() => {
    if (
      measurementText !== undefined ||
      minTextWidth === undefined ||
      !allowed ||
      expanded
    )
      return undefined;
    const box = boxRef.current;
    const editable = box?.querySelector<HTMLElement>(
      '[contenteditable="true"]',
    );
    if (!box || !editable) return undefined;
    const check = (): void => {
      if (!cramped) {
        if (box.clientWidth === 0) return;
        if (editable.clientWidth < minTextWidth) {
          crampedAtWidthRef.current = box.clientWidth;
          setCramped(true);
        }
        return;
      }
      const at = crampedAtWidthRef.current;
      if (at !== null && box.clientWidth >= at + CRAMPED_RETURN_SLACK_PX) {
        crampedAtWidthRef.current = null;
        setCramped(false);
      }
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(box);
    observer.observe(editable);
    return (): void => observer.disconnect();
  }, [
    boxRef,
    minTextWidth,
    allowed,
    expanded,
    cramped,
    sideContentKey,
    measurementText,
  ]);

  useLayoutEffect(() => {
    if (measurementText !== undefined) return undefined;
    if (!hasDraftText) {
      setExpanded(false);
      return undefined;
    }
    const editable = boxRef.current?.querySelector<HTMLElement>(
      '[contenteditable="true"]',
    );
    if (!editable) return undefined;
    const check = (): void => {
      if (inline) {
        inlineSlotWidthRef.current = editable.clientWidth;
        const lineHeight = Number.parseFloat(
          getComputedStyle(editable).lineHeight,
        );
        if (editable.scrollHeight > lineHeight * 1.5) setExpanded(true);
        return;
      }
      if (!allowed) return;
      const slot = inlineSlotWidthRef.current;
      const width = measureSingleLine(editable);
      if (
        slot !== null &&
        width !== null &&
        width <= slot - ONE_LINE_RETURN_SLACK_PX
      ) {
        setExpanded(false);
      }
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(editable);
    return (): void => observer.disconnect();
  }, [boxRef, hasDraftText, inline, allowed, draftRevision, measurementText]);

  useLayoutEffect(() => {
    if (measurementText === undefined) return undefined;
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return undefined;
    const doc = box.ownerDocument;
    const view = doc.defaultView;
    if (!view) return undefined;
    const probe = doc.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.inert = true;
    doc.body.append(probe);
    let editable: HTMLElement | null = null;
    let frame: number | null = null;
    let disposed = false;
    const check = (): void => {
      frame = null;
      if (
        disposed ||
        !editable ||
        box.clientWidth <= 0 ||
        editable.clientWidth <= 0
      )
        return;
      const style = view.getComputedStyle(editable);
      const editorPadding =
        (parseFloat(style.paddingLeft) || 0) +
        (parseFloat(style.paddingRight) || 0);
      const fixed = Array.from(
        box.querySelectorAll<HTMLElement>('[data-composer-inline-fixed]'),
      )
        .map((item) => item.getBoundingClientRect().width)
        .filter((width) => width > 0);
      const rail = box.querySelector<HTMLElement>(
        '[data-composer-inline-rail]',
      );
      const railItems = rail
        ? Array.from(rail.children)
            .map((item) => item.getBoundingClientRect().width)
            .filter((width) => width > 0)
        : [];
      const spacing =
        parseFloat(view.getComputedStyle(doc.documentElement).fontSize) / 2;
      const chrome =
        fixed.reduce((sum, width) => sum + width, 0) +
        railItems.reduce((sum, width) => sum + width, 0) +
        spacing * (3 + fixed.length + railItems.length);
      const slot = Math.max(0, box.clientWidth - chrome - editorPadding);
      if (inline) inlineSlotWidthRef.current = slot;
      if (!allowed) return;
      if (minTextWidth !== undefined && slot < minTextWidth) {
        crampedAtWidthRef.current = box.clientWidth;
        setCramped(true);
      } else if (
        crampedAtWidthRef.current === null ||
        box.clientWidth >= crampedAtWidthRef.current + CRAMPED_RETURN_SLACK_PX
      ) {
        crampedAtWidthRef.current = null;
        setCramped(false);
      }
      if (!hasDraftText) {
        setExpanded(false);
        return;
      }
      const width = inline
        ? slot
        : Math.max(0, slot - ONE_LINE_RETURN_SLACK_PX);
      if (width <= 0) return;
      Object.assign(probe.style, {
        position: 'fixed',
        left: '0',
        top: '0',
        visibility: 'hidden',
        pointerEvents: 'none',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        wordBreak: style.wordBreak,
        padding: '0',
        margin: '0',
        border: '0',
        width: `${width}px`,
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        fontStyle: style.fontStyle,
        lineHeight: style.lineHeight,
      });
      probe.textContent = `${measurementText}\u200b`;
      const lineHeight =
        parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
      const multiline =
        measurementText.includes('\n') ||
        probe.getBoundingClientRect().height > lineHeight * 1.5;
      setExpanded(multiline);
    };
    const schedule = (): void => {
      if (!disposed && frame === null)
        frame = view.requestAnimationFrame(check);
    };
    const resize = new ResizeObserver(schedule);
    const bind = (): void => {
      const next = box.querySelector<HTMLElement>(
        'textarea, [data-slate-editor="true"]',
      );
      if (next !== editable) {
        if (editable) resize.unobserve(editable);
        editable = next;
        if (editable) resize.observe(editable);
      }
      schedule();
    };
    resize.observe(box);
    bind();
    if (frame !== null) view.cancelAnimationFrame(frame);
    check();
    const mutation = new MutationObserver(bind);
    mutation.observe(box, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'data-slate-editor'],
    });
    resize.observe(doc.documentElement);
    doc.fonts?.addEventListener('loadingdone', schedule);
    view.addEventListener('resize', schedule);
    return (): void => {
      disposed = true;
      if (frame !== null) view.cancelAnimationFrame(frame);
      mutation.disconnect();
      resize.disconnect();
      doc.fonts?.removeEventListener('loadingdone', schedule);
      view.removeEventListener('resize', schedule);
      probe.remove();
    };
  }, [
    boxRef,
    measurementText,
    hasDraftText,
    inline,
    allowed,
    minTextWidth,
    sideContentKey,
    draftRevision,
  ]);

  return inline;
}

function statusRowOverflows(row: HTMLElement): boolean {
  if (row.scrollWidth - row.clientWidth > 1) return true;
  const group = row.querySelector<HTMLElement>('[data-status-row-fill]');
  if (!group) return false;
  const items = Array.from(group.children);
  const gap = Number.parseFloat(getComputedStyle(group).columnGap) || 0;
  const needed =
    items.reduce(
      (total, item) => total + item.getBoundingClientRect().width,
      0,
    ) +
    gap * Math.max(0, items.length - 1);
  return needed - group.clientWidth > 1;
}

export const COMPACT_CHIPS_BREAKPOINT_REM = 30;
export const COMPACT_CHIPS_HYSTERESIS_REM = 4;

const COMPACT_CHIPS_BREAKPOINTS_REM: readonly number[] = [
  COMPACT_CHIPS_BREAKPOINT_REM,
];

export function useComposerWidthCompact(
  boxRef: RefObject<HTMLElement | null>,
  breakpointsRem: readonly number[],
  resetKey?: unknown,
): readonly boolean[] {
  const [flags, setFlags] = useState<readonly boolean[]>(() =>
    breakpointsRem.map(() => false),
  );
  useLayoutEffect(() => {
    const box = boxRef.current;
    const view = box?.ownerDocument.defaultView;
    if (!box || !view || typeof view.ResizeObserver === 'undefined')
      return undefined;
    const root = box.ownerDocument.documentElement;
    const update = (width: number): void => {
      if (width <= 0) return;
      const rootFontSize = Number.parseFloat(
        view.getComputedStyle(root).fontSize,
      );
      const hysteresis = COMPACT_CHIPS_HYSTERESIS_REM * rootFontSize;
      setFlags((prev) => {
        const next = breakpointsRem.map((rem, index) => {
          const breakpoint = rem * rootFontSize;
          return prev[index] === true
            ? width < breakpoint + hysteresis
            : width < breakpoint;
        });
        return next.every((flag, index) => flag === prev[index]) ? prev : next;
      });
    };
    let presented = false;
    const measure = (): void => {
      const width = box.getBoundingClientRect().width;
      if (width <= 0) return;
      if (presented) {
        update(width);
        return;
      }
      presented = true;
      flushSync(() => update(width));
    };
    const observer = new view.ResizeObserver(measure);
    observer.observe(box);
    const scaleObserver = new view.MutationObserver(measure);
    scaleObserver.observe(root, {
      attributes: true,
      attributeFilter: ['data-ui-scale'],
    });
    return (): void => {
      observer.disconnect();
      scaleObserver.disconnect();
    };
  }, [boxRef, breakpointsRem, resetKey]);
  return flags;
}

export function useComposerChipsCompact(element: HTMLElement | null): boolean {
  const boxRef = useMemo(() => ({ current: element }), [element]);
  const [compact = false] = useComposerWidthCompact(
    boxRef,
    COMPACT_CHIPS_BREAKPOINTS_REM,
  );
  return compact;
}

const STATUS_ROW_EXPAND_SLACK_PX = 24;

export function useStatusRowCompact(
  rowRef: RefObject<HTMLElement | null>,
): boolean {
  const [compact, setCompact] = useState(false);
  const compactedAtRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return undefined;
    const check = (): void => {
      const width = row.clientWidth;
      if (width <= 0) return;
      const compactedAt = compactedAtRef.current;
      if (compactedAt === null) {
        if (statusRowOverflows(row)) {
          compactedAtRef.current = width;
          setCompact(true);
        }
        return;
      }
      if (width >= compactedAt + STATUS_ROW_EXPAND_SLACK_PX) {
        compactedAtRef.current = null;
        setCompact(false);
      }
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(row);
    return (): void => observer.disconnect();
  }, [rowRef, compact]);

  return compact;
}

export function ComposerFooterStatusOverlay({
  children,
  testId,
}: {
  readonly children: ReactNode;
  readonly testId: string;
}): JSX.Element {
  return (
    <div
      className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex h-12 items-center justify-end bg-base/95 px-3"
      data-testid={testId}
    >
      {children}
    </div>
  );
}

export interface ComposerStatusRowProps {
  start: ReactNode;
  end: ReactNode;
  fill?: 'start' | 'end';
  rowRef?: RefObject<HTMLDivElement | null>;
  stopWaitsForWake?: boolean;
}

function ComposerStopStatus(): JSX.Element {
  return (
    <span
      role="status"
      data-testid="chat-composer-stop-status"
      className="shrink-0 whitespace-nowrap text-xs fg-secondary"
    >
      {COMPOSER_STOPPING_WAITING_FOR_WAKE_LABEL}
    </span>
  );
}

export function ComposerStatusRow({
  start,
  end,
  fill = 'end',
  rowRef,
  stopWaitsForWake = false,
}: ComposerStatusRowProps): JSX.Element {
  const stopStatus = stopWaitsForWake ? <ComposerStopStatus /> : null;
  if (fill === 'start') {
    return (
      <div
        ref={rowRef}
        data-testid="chat-composer-status-row"
        className="flex min-w-0 select-none items-center justify-between gap-2 pt-2 pl-1.5 pr-2"
      >
        <div
          data-status-row-fill
          data-fit-container
          className="flex min-w-0 flex-1 items-center justify-start gap-0"
        >
          {start}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {end}
          {stopStatus}
        </div>
      </div>
    );
  }
  return (
    <div
      ref={rowRef}
      data-testid="chat-composer-status-row"
      className="flex min-w-0 select-none items-center justify-between gap-2 pt-2 pl-1.5 pr-2"
    >
      <div className="shrink-0">{start}</div>
      <div
        data-status-row-fill
        data-fit-container
        className="flex min-w-0 flex-1 items-center justify-end gap-0"
      >
        {end}
        {stopStatus}
      </div>
    </div>
  );
}

const ACCESS_WEEKLY_SLIDE_CLASS =
  'flex min-w-0 has-[+*_[data-weekly-trigger]]:pl-9.25 transition-[translate] duration-120 ease-drawer motion-reduce:transition-none pointer-fine:has-[+*_[data-weekly-trigger]:hover]:duration-180 has-[+*_[data-weekly-trigger]:focus-visible]:duration-180 has-[+*_[data-weekly-trigger][aria-expanded=true]]:duration-180 has-[+*_[data-weekly-trigger][data-open=true]]:duration-180 pointer-fine:has-[+*_[data-weekly-trigger]:hover]:-translate-x-9.25 has-[+*_[data-weekly-trigger]:focus-visible]:-translate-x-9.25 has-[+*_[data-weekly-trigger][aria-expanded=true]]:-translate-x-9.25 has-[+*_[data-weekly-trigger][data-open=true]]:-translate-x-9.25';

export function ComposerAccessUsage({
  access,
  usage,
}: {
  access?: ReactNode;
  usage?: ReactNode;
}): JSX.Element {
  return (
    <>
      {access != null && usage != null ? (
        <div className={ACCESS_WEEKLY_SLIDE_CLASS}>{access}</div>
      ) : (
        access
      )}
      {usage != null ? <div className="shrink-0">{usage}</div> : null}
    </>
  );
}
