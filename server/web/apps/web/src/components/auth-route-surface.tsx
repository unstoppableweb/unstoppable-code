import type { JSX, ReactNode } from 'react';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import marketingStyles from './unstoppable-marketing-pages.module.css';

export function AuthRouteSurface({
  marketing,
  positioned = true,
  children,
}: {
  readonly marketing: boolean;
  readonly positioned?: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return marketing ? (
    <div className={marketingStyles.authStage}>{children}</div>
  ) : (
    <Surface
      variant="centered-page"
      className={positioned ? 'relative' : undefined}
    >
      {children}
    </Surface>
  );
}

export function AuthRouteCard({
  marketing,
  dark = true,
  children,
}: {
  readonly marketing: boolean;
  readonly dark?: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  if (marketing) {
    return dark ? (
      <div
        data-theme="unstoppable"
        className={`${marketingStyles.authCard} dark`}
      >
        {children}
      </div>
    ) : (
      <div className={marketingStyles.authCard}>{children}</div>
    );
  }
  return (
    <Surface
      variant="elevated"
      corner="16"
      className={dark ? 'relative w-full max-w-sm' : 'w-full max-w-sm'}
    >
      <div className="p-8">{children}</div>
    </Surface>
  );
}
