'use client';

import {
  useId,
  type JSX,
  type ReactNode,
  type Ref,
  type TransitionEventHandler,
} from 'react';
import { Surface } from '@canopy/ui-shared/components';
import { OrchestratorName } from './OrchestratorName';

export interface OrchestratorNavFrameProps {
  readonly presentation: 'window' | 'rail';
  readonly collapsed?: boolean;
  readonly navRef?: Ref<HTMLElement>;
  readonly onTransitionEnd?: TransitionEventHandler<HTMLElement>;
  readonly controls?: ReactNode;
  readonly children: ReactNode;
  readonly testId: string;
}

export function OrchestratorNavFrame({
  presentation,
  collapsed = false,
  navRef,
  onTransitionEnd,
  controls,
  children,
  testId,
}: OrchestratorNavFrameProps): JSX.Element {
  const labelId = useId();
  const label = (
    <span id={labelId} className="sr-only">
      <OrchestratorName /> navigation
    </span>
  );
  if (presentation === 'window') {
    return (
      <nav
        ref={navRef}
        data-testid={testId}
        data-collapsed={collapsed ? 'true' : 'false'}
        aria-labelledby={labelId}
        onTransitionEnd={onTransitionEnd}
        className={`flex h-full shrink-0 flex-col overflow-hidden transition-[width] duration-150 ease-out ${collapsed ? 'w-0' : 'w-60'}`}
      >
        {label}
        {!collapsed && (
          <div className="electron-drag h-10.75 shrink-0">{controls}</div>
        )}
        {children}
      </nav>
    );
  }
  return (
    <Surface
      aria-labelledby={labelId}
      data-testid={testId}
      as="nav"
      variant="rail"
      extent="parent"
      className="flex min-h-0 flex-col overflow-hidden"
    >
      {label}
      <div className="flex h-10.75 shrink-0 items-center px-2">{controls}</div>
      {children}
    </Surface>
  );
}
