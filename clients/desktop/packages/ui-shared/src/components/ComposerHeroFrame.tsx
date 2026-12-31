'use client';

import {
  Children,
  Fragment,
  isValidElement,
  useLayoutEffect,
  useRef,
  type RefObject,
  type JSX,
  type ReactNode,
} from 'react';
import { HomeSections } from './HomeSection';
import { Stack } from '../primitives/Stack';

export type ComposerHeroFrameRhythm = 'spacious' | 'compact';

export type ComposerHeroFrameLayout = 'centred' | 'column';

const COLUMN_CLASSNAME =
  'relative flex w-full max-w-3xl flex-col items-center gap-5 sm:gap-6';

const GROUP_CLASSNAME: Record<ComposerHeroFrameRhythm, string> = {
  spacious: 'absolute inset-x-0 top-1/2 w-full px-6',
  compact: 'absolute inset-x-0 top-1/2 w-full',
};

const ROWS_CLASSNAME: Record<ComposerHeroFrameRhythm, string> = {
  spacious: 'absolute inset-x-0 top-full flex flex-col gap-16 pb-6',
  compact: 'absolute inset-x-0 top-full flex flex-col gap-5 sm:gap-6',
};

const BELOW_CLASSNAME: Record<ComposerHeroFrameRhythm, string> = {
  spacious: 'flex w-full flex-col gap-12',
  compact: 'flex w-full flex-col gap-10',
};

export interface ComposerHeroFrameProps {
  readonly above?: ReactNode;
  readonly aboveNotices?: ReactNode;
  readonly aboveContext?: ReactNode;

  readonly composer: ReactNode;
  readonly hanging?: ReactNode;
  readonly below?: ReactNode;
  readonly rhythm: ComposerHeroFrameRhythm;
  readonly layout?: ComposerHeroFrameLayout;
  readonly anchorTestId?: string;
  readonly groupTestId?: string;
  readonly shellTestId?: string;
  readonly hangingTestId?: string;
}

function visibleAboveContent(children: ReactNode): ReactNode[] {
  const result: ReactNode[] = [];
  Children.forEach(children, (child) => {
    if (
      child == null ||
      typeof child === 'boolean' ||
      (typeof child === 'string' && child.trim() === '')
    )
      return;
    if (
      isValidElement<{ readonly children?: ReactNode }>(child) &&
      child.type === Fragment
    ) {
      result.push(...visibleAboveContent(child.props.children));
    } else {
      result.push(child);
    }
  });
  return Children.toArray(result);
}

function useTopAnchor(
  anchorRef: RefObject<HTMLDivElement | null>,
  aboveRef: RefObject<HTMLDivElement | null>,
  shellRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
): void {
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const above = aboveRef.current;
    const shell = shellRef.current;
    const host = anchor?.parentElement;
    if (
      !enabled ||
      !anchor ||
      !above ||
      !shell ||
      !host ||
      typeof ResizeObserver === 'undefined'
    ) {
      return undefined;
    }
    let shift = 0;
    const update = (): void => {
      const hostRect = host.getBoundingClientRect();
      if (hostRect.width === 0 && hostRect.height === 0) return;
      const paddingTop = parseFloat(getComputedStyle(host).paddingTop) || 0;
      const centredTop =
        above.getBoundingClientRect().top + host.scrollTop - shift;
      const next = Math.max(
        0,
        Math.ceil(hostRect.top + paddingTop - centredTop),
      );
      if (next === shift) return;
      shift = next;
      anchor.style.top = next === 0 ? '' : `${next}px`;
    };
    const observer = new ResizeObserver(update);
    observer.observe(host);
    observer.observe(above);
    observer.observe(shell);
    return (): void => {
      observer.disconnect();
      anchor.style.top = '';
    };
  }, [anchorRef, aboveRef, shellRef, enabled]);
}

export function ComposerHeroFrame({
  above,
  aboveNotices,
  aboveContext,
  composer,
  hanging,
  below,
  rhythm,
  layout = 'centred',
  anchorTestId,
  groupTestId,
  shellTestId,
  hangingTestId,
}: ComposerHeroFrameProps): JSX.Element {
  const composerFocusTarget = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const aboveRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const column = layout === 'column';
  const structuredAbove =
    aboveNotices !== undefined || aboveContext !== undefined;
  const noticeNodes = visibleAboveContent(aboveNotices);
  const contextNodes = visibleAboveContent(aboveContext);
  const noticeEndsAboveComposer =
    !column && noticeNodes.length > 0 && contextNodes.length === 0;

  useTopAnchor(anchorRef, aboveRef, shellRef, !column);

  return (
    <div
      ref={anchorRef}
      data-testid={anchorTestId}
      data-layout={layout}
      className={
        column ? COLUMN_CLASSNAME : 'relative h-48 w-full max-w-3xl shrink-0'
      }
    >
      <div
        data-testid={groupTestId}
        className={column ? 'contents' : GROUP_CLASSNAME[rhythm]}
      >
        <div
          ref={shellRef}
          data-testid={shellTestId}
          className={column ? 'contents' : 'relative w-full -translate-y-1/2'}
        >
          <div
            ref={aboveRef}
            className={
              column
                ? 'contents'
                : 'pointer-events-none absolute inset-x-0 bottom-full flex flex-col items-stretch'
            }
            style={
              noticeEndsAboveComposer
                ? { bottom: 'calc(100% + var(--spacing) * 3)' }
                : undefined
            }
          >
            {above}
            {structuredAbove ? (
              <Stack gap="item">
                {noticeNodes}
                {contextNodes.length > 0 ? (
                  <div className="flex flex-col">{contextNodes}</div>
                ) : null}
              </Stack>
            ) : null}
          </div>
          <div
            ref={composerFocusTarget}
            tabIndex={-1}
            role="group"
            aria-label="Chat composer"
            className={
              column
                ? 'focus-ring relative z-10 w-full'
                : 'focus-ring relative z-10'
            }
          >
            {composer}
          </div>
          <div className={column ? 'contents' : ROWS_CLASSNAME[rhythm]}>
            <div
              data-testid={hangingTestId}
              className={column ? 'contents' : undefined}
            >
              {hanging}
            </div>
            <div className={column ? 'contents' : BELOW_CLASSNAME[rhythm]}>
              <HomeSections fallbackFocusRef={composerFocusTarget}>
                {below}
              </HomeSections>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
