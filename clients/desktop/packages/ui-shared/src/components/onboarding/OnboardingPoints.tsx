import type { JSX, ReactNode } from 'react';

/**
 * The short points under a step's title on the onboarding card (the welcome
 * step's): one line each, led by its glyph, with a hairline between one
 * point and the next, 12px from each.
 */
export function OnboardingPoints({
  children,
  dataTestId,
}: {
  readonly children: ReactNode;
  readonly dataTestId?: string;
}): JSX.Element {
  return (
    <ul className="flex flex-col divide-y" data-testid={dataTestId}>
      {children}
    </ul>
  );
}

/**
 * One point, led by its glyph. A point that is a choice carries its control
 * at the trailing edge, level with the first line.
 */
export function OnboardingPoint({
  icon,
  trailing,
  onPress,
  children,
  dataTestId,
}: {
  readonly icon: ReactNode;
  readonly trailing?: ReactNode;
  /**
   * A press anywhere on the point outside its control, for the pointer: the
   * whole line then works as the control does. The control stays the one
   * thing the keyboard and a screen reader reach, so pass what it does.
   */
  readonly onPress?: () => void;
  readonly children: ReactNode;
  readonly dataTestId?: string;
}): JSX.Element {
  return (
    <li
      // `group` on a point that can be pressed: the switch draws its hover
      // (the knob's stretch) while its enclosing `group` is hovered, so the
      // whole line shows it, not the switch alone.
      className={`flex items-start gap-3 py-3 text-s fg-secondary text-pretty first:pt-0 last:pb-0 ${onPress === undefined ? '' : 'group'}`}
      data-testid={dataTestId}
      onClick={
        onPress === undefined
          ? undefined
          : (event): void => {
              // A press on the control is the control's own.
              if (
                event.target instanceof Element &&
                event.target.closest('[data-onboarding-point-control]') !== null
              )
                return;
              onPress();
            }
      }
    >
      <span className="flex h-5 shrink-0 items-center fg-tertiary">{icon}</span>
      <span className="min-w-0 flex-1">{children}</span>
      {trailing !== undefined && (
        <span
          data-onboarding-point-control=""
          className="flex h-5 shrink-0 items-center gap-2"
        >
          {trailing}
        </span>
      )}
    </li>
  );
}
