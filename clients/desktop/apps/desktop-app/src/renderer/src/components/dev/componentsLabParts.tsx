import { Heading, Surface } from '@canopy/ui-shared/components';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

export const LAB_TOC_SELECTOR = '[data-lab-toc]';

export function SpecimenPanel({
  title,
  hint,
  children,
}: {
  readonly title?: string;
  readonly hint?: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-3">
      {title ? (
        <div className="flex flex-col gap-0.5">
          <Heading level={3} variant="title" data-lab-toc="">
            {title}
          </Heading>
          {hint ? (
            <p className="text-xs text-pretty fg-tertiary">{hint}</p>
          ) : null}
        </div>
      ) : null}
      <Surface variant="subtle" padding="default" gap="group">
        {children}
      </Surface>
    </div>
  );
}

function flowBoxes(parent: Element): Element[] {
  return Array.from(parent.children).flatMap((child) =>
    getComputedStyle(child).display === 'contents' ? flowBoxes(child) : [child],
  );
}

const SPILL_TOLERANCE_PX = 4;

function spillsFrom(box: Element): boolean {
  const limit = box.getBoundingClientRect().right + SPILL_TOLERANCE_PX;
  return flowBoxes(box).some(
    (child) => child.getBoundingClientRect().right > limit,
  );
}

export function SpecimenCell({
  label,
  children,
  wide = false,
}: {
  readonly label: string;
  readonly children: ReactNode;
  readonly wide?: boolean;
}): JSX.Element {
  const content = useRef<HTMLDivElement>(null);
  const [spills, setSpills] = useState(false);
  useLayoutEffect(() => {
    const box = content.current;
    if (!box || wide) return;
    const measure = (): void => {
      if (spillsFrom(box)) setSpills(true);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const child of flowBoxes(box)) observer.observe(child);
    let frame = 0;
    const retry = (): void => {
      setSpills(false);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    window.addEventListener('resize', retry);
    return (): void => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', retry);
    };
  }, [wide]);
  return (
    <div
      className={`flex min-w-0 flex-col gap-1.5${wide || spills ? ' col-span-full' : ''}`}
    >
      <div
        ref={content}
        className="flex min-h-9 min-w-0 flex-wrap items-center gap-2"
      >
        {children}
      </div>
      <span className="text-2xs fg-tertiary">{label}</span>
    </div>
  );
}

export function SpecimenGrid({
  children,
  min = 160,
}: {
  readonly children: ReactNode;
  readonly min?: number;
}): JSX.Element {
  return (
    <div
      className="grid gap-4"
      style={{
        gridTemplateColumns: `repeat(auto-fill, minmax(min(${min}px, 100%), 1fr))`,
      }}
    >
      {children}
    </div>
  );
}

export function FocusOnMount({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const target = ref.current?.querySelector<HTMLElement>(
      'button, input, textarea, [tabindex]',
    );
    target?.focus({ preventScroll: true });
  }, []);
  return (
    <span ref={ref} className="contents">
      {children}
    </span>
  );
}
