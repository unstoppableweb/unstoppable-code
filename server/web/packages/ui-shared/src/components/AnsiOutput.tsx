import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react';
import { AnsiUp } from 'ansi_up';
import { ansiLineHtml } from './ansi-line-html';
import { highlightAnsiHtml } from './ansi-search-highlight';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';

const NEAR_BOTTOM_THRESHOLD = 80;

interface HtmlLine {
  id: number;
  html: string;
}

interface AnsiCache {
  prevLines: readonly string[];
  htmlLines: HtmlLine[];
  nextId: number;
  ansiUp: AnsiUp;
}

interface RenderedLineCacheEntry {
  html: string;
  truncateLines: boolean;
  element: JSX.Element;
}

export type AnsiOutputVariant = 'panel' | 'tail' | 'reader';

const SURFACE_CLASS_NAME = 'bg-secondary';

const TEXT_CLASS_NAME = 'font-mono fg-secondary';

const VARIANT_CLASS_NAMES: Record<
  AnsiOutputVariant,
  { readonly surface: string; readonly text: string }
> = {
  panel: { surface: 'rounded-md', text: 'p-3 text-2xs leading-5' },
  tail: { surface: 'rounded-sm', text: 'p-3 text-2xs' },
  reader: { surface: '', text: 'px-5 py-4 text-xs' },
};

const THUMB_END_INSET_PX = 8;

const TAIL_LINE_HEIGHT_REM = 0.75;
const TAIL_VERTICAL_PADDING_REM = 1.5;

function tailMaxHeight(maxRenderLines: number): string {
  return `calc(${String(maxRenderLines)} * ${String(TAIL_LINE_HEIGHT_REM)}rem + ${String(TAIL_VERTICAL_PADDING_REM)}rem)`;
}

export interface AnsiOutputProps {
  lines: readonly string[];
  variant?: AnsiOutputVariant;
  className?: string;
  style?: CSSProperties;
  placeholder?: ReactNode;
  autoScroll?: boolean;
  maxRenderLines?: number;
  truncateLines?: boolean;
  searchQuery?: string;
  activeMatchIndex?: number;
  onMatchCountChange?: (totalCount: number) => void;
}

function isNearBottom(element: HTMLElement): boolean {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <
    NEAR_BOTTOM_THRESHOLD
  );
}

function createAnsiUp(): AnsiUp {
  const au = new AnsiUp();
  au.escape_html = true;
  return au;
}

function createEmptyCache(): AnsiCache {
  return {
    prevLines: [],
    htmlLines: [],
    nextId: 0,
    ansiUp: createAnsiUp(),
  };
}

const ANSI_CONTROL_SEQUENCE = new RegExp(
  [
    '[\\u001B\\u009B][[\\]\\()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?\\u0007)',
    '(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-ntqry=><~]))',
  ].join('|'),
  'g',
);

function collectAnsiStatePrelude(
  lines: readonly string[],
  end: number,
): string {
  const sequences: string[] = [];
  for (let index = 0; index < end; index++) {
    const matches = lines[index].match(ANSI_CONTROL_SEQUENCE);
    if (matches) {
      sequences.push(...matches);
    }
  }
  return sequences.join('');
}

function findSuffixOverlap(
  prev: readonly string[],
  next: readonly string[],
): number {
  const maxOverlap = Math.min(prev.length, next.length);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    const prevStart = prev.length - overlap;
    let match = true;
    for (let i = 0; i < overlap; i++) {
      if (prev[prevStart + i] !== next[i]) {
        match = false;
        break;
      }
    }
    if (match) return overlap;
  }
  return 0;
}

function computeNextCache(
  prev: AnsiCache,
  lines: readonly string[],
): AnsiCache {
  if (lines === prev.prevLines) return prev;

  if (lines.length >= prev.prevLines.length && prev.htmlLines.length > 0) {
    let prefixMatch = true;
    const prevLen = prev.prevLines.length;
    for (let i = 0; i < prevLen; i++) {
      if (lines[i] !== prev.prevLines[i]) {
        prefixMatch = false;
        break;
      }
    }
    if (prefixMatch) {
      let { nextId } = prev;
      const newHtml: HtmlLine[] = [];
      for (let i = prevLen; i < lines.length; i++) {
        newHtml.push({
          id: nextId++,
          html: ansiLineHtml(prev.ansiUp, lines[i]),
        });
      }
      const htmlLines =
        newHtml.length > 0 ? [...prev.htmlLines, ...newHtml] : prev.htmlLines;
      return { prevLines: lines, htmlLines, nextId, ansiUp: prev.ansiUp };
    }
  }

  if (prev.htmlLines.length > 0) {
    const overlap = findSuffixOverlap(prev.prevLines, lines);
    if (overlap > 0) {
      const reused = prev.htmlLines.slice(prev.htmlLines.length - overlap);
      let { nextId } = prev;
      const newHtml: HtmlLine[] = [];
      for (let i = overlap; i < lines.length; i++) {
        newHtml.push({
          id: nextId++,
          html: ansiLineHtml(prev.ansiUp, lines[i]),
        });
      }
      return {
        prevLines: lines,
        htmlLines: newHtml.length > 0 ? [...reused, ...newHtml] : reused,
        nextId,
        ansiUp: prev.ansiUp,
      };
    }
  }

  const au = createAnsiUp();
  let nextId = 0;
  const htmlLines = lines.map((line) => ({
    id: nextId++,
    html: ansiLineHtml(au, line),
  }));
  return { prevLines: lines, htmlLines, nextId, ansiUp: au };
}

export function AnsiOutput({
  lines,
  variant = 'panel',
  className = '',
  style,
  placeholder,
  autoScroll = true,
  maxRenderLines,
  truncateLines = false,
  searchQuery,
  activeMatchIndex,
  onMatchCountChange,
}: AnsiOutputProps): JSX.Element | null {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const prevLinesLengthRef = useRef(0);
  const prevMatchCountRef = useRef(0);
  const renderedLineCacheRef = useRef(
    new Map<number, RenderedLineCacheEntry>(),
  );

  const cacheRef = useRef<AnsiCache>(createEmptyCache());

  const conversionLines = useMemo(() => {
    if (maxRenderLines == null || lines.length <= maxRenderLines) {
      return lines;
    }
    const tailStart = lines.length - maxRenderLines;
    const tail = lines.slice(tailStart);
    const statePrelude = collectAnsiStatePrelude(lines, tailStart);
    return statePrelude.length > 0
      ? [`${statePrelude}${tail[0]}`, ...tail.slice(1)]
      : tail;
  }, [lines, maxRenderLines]);

  const htmlLines = useMemo((): HtmlLine[] => {
    const next = computeNextCache(cacheRef.current, conversionLines);
    cacheRef.current = next;
    return next.htmlLines;
  }, [conversionLines]);

  const normalizedQuery = searchQuery?.trim() ?? '';
  const highlighted = useMemo(() => {
    if (normalizedQuery.length < 2) {
      return { lines: htmlLines, totalCount: 0 };
    }
    return highlightAnsiHtml(
      htmlLines,
      normalizedQuery,
      activeMatchIndex ?? -1,
    );
  }, [htmlLines, normalizedQuery, activeMatchIndex]);

  const displayLines =
    maxRenderLines != null && highlighted.lines.length > maxRenderLines
      ? highlighted.lines.slice(highlighted.lines.length - maxRenderLines)
      : highlighted.lines;
  const totalMatchCount = highlighted.totalCount;

  const renderedLineResult = useMemo(() => {
    const previous = renderedLineCacheRef.current;
    const next = new Map<number, RenderedLineCacheEntry>();
    const elements = displayLines.map((entry) => {
      const cached = previous.get(entry.id);
      if (
        cached?.html === entry.html &&
        cached.truncateLines === truncateLines
      ) {
        next.set(entry.id, cached);
        return cached.element;
      }

      const element = (
        <div
          key={entry.id}
          className={
            truncateLines
              ? 'overflow-hidden text-ellipsis whitespace-nowrap'
              : undefined
          }
          dangerouslySetInnerHTML={{ __html: entry.html }}
        />
      );
      next.set(entry.id, { html: entry.html, truncateLines, element });
      return element;
    });
    return { elements, next };
  }, [displayLines, truncateLines]);
  const renderedLines = renderedLineResult.elements;

  useLayoutEffect(() => {
    renderedLineCacheRef.current = renderedLineResult.next;
  }, [renderedLineResult.next]);

  useEffect(() => {
    if (totalMatchCount !== prevMatchCountRef.current) {
      prevMatchCountRef.current = totalMatchCount;
      onMatchCountChange?.(totalMatchCount);
    }
  }, [totalMatchCount, onMatchCountChange]);

  useLayoutEffect(() => {
    if (
      activeMatchIndex == null ||
      activeMatchIndex < 0 ||
      normalizedQuery.length < 2
    ) {
      return;
    }
    const container = scrollRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(
      `[data-match-index="${String(activeMatchIndex)}"]`,
    );
    if (el) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      stickToBottomRef.current = false;
    }
  }, [activeMatchIndex, normalizedQuery, displayLines]);

  const handleScroll = useCallback((): void => {
    if (!autoScroll) return;
    const element = scrollRef.current;
    if (!element) return;
    stickToBottomRef.current = isNearBottom(element);
  }, [autoScroll]);

  useEffect(() => {
    if (lines.length < prevLinesLengthRef.current) {
      stickToBottomRef.current = true;
    }
    prevLinesLengthRef.current = lines.length;
  }, [lines.length]);

  useLayoutEffect(() => {
    if (!autoScroll || !stickToBottomRef.current) return;
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [htmlLines, autoScroll]);

  const variantClassNames = VARIANT_CLASS_NAMES[variant];
  const surfaceClassName = `${SURFACE_CLASS_NAME} ${variantClassNames.surface}`;

  if (lines.length === 0) {
    if (placeholder == null) return null;
    return (
      <div
        data-testid="ansi-output-empty"
        className={`flex items-center justify-center ${surfaceClassName} ${TEXT_CLASS_NAME} ${variantClassNames.text} ${className}`}
        style={style}
      >
        {placeholder}
      </div>
    );
  }

  const rootStyle: CSSProperties | undefined =
    variant === 'tail' && maxRenderLines != null
      ? { maxHeight: tailMaxHeight(maxRenderLines), ...style }
      : style;

  return (
    <div
      className={`flex min-w-0 flex-col ${surfaceClassName} ${className}`}
      style={rootStyle}
    >
      <OverlayScrollArea
        className="min-h-0 flex-1"
        horizontalScroll
        viewportRef={scrollRef}
        viewportProps={{ onScroll: handleScroll }}
        thumbEndInset={THUMB_END_INSET_PX}
      >
        <div
          data-testid="ansi-output"
          className={`${REPLAY_BLOCK_CLASS} ${truncateLines ? 'whitespace-nowrap' : 'whitespace-pre-wrap break-words'} ${TEXT_CLASS_NAME} ${variantClassNames.text}`}
        >
          {renderedLines}
        </div>
      </OverlayScrollArea>
    </div>
  );
}
