import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { OverlayScrollArea } from '../../primitives/OverlayScrollArea';
import {
  FIELD_ENTER_CLASS,
  STEP_PANEL_ENTER_CLASS,
  type OnboardingDirection,
} from './motion';

export function listFadeMask(
  top: number,
  bottom: number,
  inset: number,
): string {
  const steps = 12;
  const solid = (at: number): number => Math.sin((Math.PI / 2) * at);
  const ink = (alpha: number): string => `rgb(0 0 0 / ${alpha.toFixed(3)})`;
  const stops: string[] = [];
  if (top > 0)
    for (let step = 0; step <= steps; step += 1)
      stops.push(
        `${ink(solid(step / steps))} ${((top * step) / steps).toFixed(2)}px`,
      );
  else stops.push('black 0px');
  if (bottom > 0) {
    for (let step = 0; step <= steps; step += 1)
      stops.push(
        `${ink(solid(1 - step / steps))} calc(100% - ${(inset + bottom * (1 - step / steps)).toFixed(2)}px)`,
      );
    stops.push('transparent 100%');
  } else stops.push('black 100%');
  return `linear-gradient(to bottom, ${stops.join(', ')})`;
}

const LIST_FADE = { top: 24, bottom: 40, inset: 3 };

export interface StepPanelProps {
  readonly children: ReactNode;
  readonly bleed?: boolean;
  readonly motionKey: string;
  readonly direction: OnboardingDirection;
  readonly back?: ReactNode;
  readonly dots?: ReactNode;
  readonly underlay?: boolean;
  readonly hint?: ReactNode;
  readonly field?: ReactNode;
  readonly action?: ReactNode;
}

export function StepPanel({
  children,
  motionKey,
  direction,
  back,
  dots,
  hint,
  field,
  action,
  bleed = false,
  underlay = false,
}: StepPanelProps): JSX.Element {
  const trailing = action !== undefined && action !== null && (
    <div data-onboarding-obstacle className="flex justify-end">
      {action}
    </div>
  );
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const [more, setMore] = useState({ above: false, below: false });
  useEffect(() => {
    if (!body) return undefined;
    const measure = (): void => {
      const above = body.scrollTop > 1;
      const below = body.scrollTop + body.clientHeight < body.scrollHeight - 1;
      setMore((current) =>
        current.above === above && current.below === below
          ? current
          : { above, below },
      );
    };
    body.addEventListener('scroll', measure, { passive: true });
    const sizes = new ResizeObserver(measure);
    const watch = (): void => {
      sizes.observe(body);
      for (const child of body.children) sizes.observe(child);
    };
    watch();
    const content = new MutationObserver(() => {
      watch();
      measure();
    });
    content.observe(body, { childList: true });
    return (): void => {
      body.removeEventListener('scroll', measure);
      sizes.disconnect();
      content.disconnect();
    };
  }, [body]);
  const fadeAbove = !bleed && more.above;
  const fadeBelow = !bleed && more.below;
  return (
    <div data-onboarding-arena className="relative h-full w-full">
      <div className="relative flex h-full flex-col">
        {bleed ? (
          <div
            key={motionKey}
            data-direction={direction}
            className={`flex min-h-0 flex-col gap-3 ${underlay ? 'absolute -inset-y-1 -right-1 left-0' : 'flex-1'} ${STEP_PANEL_ENTER_CLASS}`}
          >
            {children}
          </div>
        ) : (
          <div
            key={motionKey}
            data-direction={direction}
            className={`relative min-h-0 flex-1 ${STEP_PANEL_ENTER_CLASS}`}
          >
            <OverlayScrollArea
              className="absolute inset-x-0 top-0 -bottom-4"
              viewportRef={setBody}
              viewportProps={{
                'data-more-above': String(fadeAbove),
                'data-more-below': String(fadeBelow),
                style: {
                  maskImage:
                    fadeAbove || fadeBelow
                      ? listFadeMask(
                          fadeAbove ? LIST_FADE.top : 0,
                          fadeBelow ? LIST_FADE.bottom : 0,
                          LIST_FADE.inset,
                        )
                      : undefined,
                },
              }}
              contentClassName="flex min-h-full flex-col gap-3 px-8 pb-6 pt-8"
              thumbEndInset={16}
            >
              {children}
            </OverlayScrollArea>
          </div>
        )}
        <div
          aria-hidden
          className={`shrink-0 ${underlay ? 'mt-auto' : 'h-0 border-t-[length:var(--border-hairline)]'} border-line-depth mask-x-from-50% transition-opacity motion-reduce:transition-none ${fadeAbove || fadeBelow ? 'opacity-0' : ''}`}
        />
        {field !== undefined ? (
          <div
            data-onboarding-actions
            className="relative flex shrink-0 items-center gap-4 pb-3 pl-4 pr-3 pt-4"
          >
            {back !== undefined && (
              <div data-onboarding-obstacle className="flex shrink-0">
                {back}
              </div>
            )}
            <div data-onboarding-obstacle className="min-w-0 flex-1">
              <div className={FIELD_ENTER_CLASS}>{field}</div>
            </div>
            {trailing}
          </div>
        ) : (
          <div
            data-onboarding-actions
            className="relative grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-4 pb-3 pl-4 pr-3 pt-4"
          >
            <div className="flex min-w-0 items-center">
              {back !== undefined ? (
                <div data-onboarding-obstacle className="flex">
                  {back}
                </div>
              ) : (
                hint !== undefined && (
                  <span className="min-w-0 text-xs fg-secondary text-pretty">
                    {hint}
                  </span>
                )
              )}
            </div>
            {dots ?? <span />}
            {trailing || <span />}
          </div>
        )}
      </div>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 w-12 bg-linear-to-r from-overlay-scrim/8 to-transparent mask-y-from-85%"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 w-3 bg-linear-to-r from-overlay-scrim/8 to-transparent mask-y-from-85%"
      />
    </div>
  );
}
