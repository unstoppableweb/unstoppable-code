import {
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useStepTense } from '../chat-look';

export const STEP_BADGE_CLASS =
  'inline-flex min-w-0 max-w-full items-center rounded bg-subtle px-1 py-px font-mono text-2xs fg-secondary';

const ELLIPSIS = '…';

export function dotSafeEllipsisPadding(
  text: string,
  width: number,
  measure: (value: string) => number,
): number {
  if (width <= 0 || measure(text) <= width) return 0;
  const room = width - measure(ELLIPSIS);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measure(text.slice(0, mid)) <= room) low = mid;
    else high = mid - 1;
  }
  let fits = low;
  if (fits === 0 || text[fits - 1] !== '.') return 0;
  while (fits > 0 && text[fits - 1] === '.') fits -= 1;
  return Math.max(0, room - measure(text.slice(0, fits)) - 0.5);
}

const OWN_RESIZE_MEASURES = 3;

let measureContext: CanvasRenderingContext2D | null | undefined;

function textMeasurer(element: HTMLElement): (value: string) => number {
  if (measureContext === undefined) {
    measureContext =
      typeof document === 'undefined'
        ? null
        : document.createElement('canvas').getContext('2d');
  }
  const context = measureContext;
  if (context === null) return (): number => 0;
  const style = getComputedStyle(element);
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return (value: string): number => context.measureText(value).width;
}

export function StepBadge({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const textRef = useRef<HTMLSpanElement>(null);
  const [padding, setPadding] = useState(0);
  const paddingRef = useRef(0);
  paddingRef.current = padding;
  const text = typeof children === 'string' ? children : null;
  const tense = useStepTense();

  useLayoutEffect(() => {
    const element = textRef.current;
    if (element === null || text === null) return undefined;
    const update = (): void => {
      if (
        paddingRef.current === 0 &&
        element.scrollWidth <= element.clientWidth
      )
        return;
      setPadding(
        dotSafeEllipsisPadding(
          text,
          element.clientWidth,
          textMeasurer(element),
        ),
      );
    };
    update();
    const line =
      element.closest('[data-step-row-words]') ??
      element.parentElement?.parentElement;
    if (typeof ResizeObserver === 'undefined' || line == null) return undefined;
    let ownMeasures = OWN_RESIZE_MEASURES;
    const lineObserver = new ResizeObserver(() => {
      ownMeasures = OWN_RESIZE_MEASURES;
      update();
    });
    const ownObserver = new ResizeObserver(() => {
      if (ownMeasures === 0) return;
      ownMeasures -= 1;
      update();
    });
    lineObserver.observe(line);
    ownObserver.observe(element);
    return (): void => {
      lineObserver.disconnect();
      ownObserver.disconnect();
    };
  }, [text, tense]);

  return (
    <code className={STEP_BADGE_CLASS} data-step-badge="">
      <span
        ref={textRef}
        className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap"
        style={padding > 0 ? { paddingRight: `${padding}px` } : undefined}
      >
        {children}
      </span>
    </code>
  );
}
