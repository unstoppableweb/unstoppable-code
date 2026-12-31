import type { JSX, ReactNode } from 'react';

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

export function OnboardingPoint({
  icon,
  trailing,
  onPress,
  children,
  dataTestId,
}: {
  readonly icon: ReactNode;
  readonly trailing?: ReactNode;
  readonly onPress?: () => void;
  readonly children: ReactNode;
  readonly dataTestId?: string;
}): JSX.Element {
  return (
    <li
      className={`flex items-start gap-3 py-4 text-s fg-secondary text-pretty first:pt-0 last:pb-0 ${onPress === undefined ? '' : 'group'}`}
      data-testid={dataTestId}
      onClick={
        onPress === undefined
          ? undefined
          : (event): void => {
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
