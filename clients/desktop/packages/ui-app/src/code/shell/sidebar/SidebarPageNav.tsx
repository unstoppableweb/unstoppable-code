'use client';

import { SidebarPageNavFrame } from '@canopy/ui-shared/components';
import { useId, type JSX, type ReactNode, type Ref } from 'react';
import { Stack, SidebarNavRow } from '@canopy/ui-shared/components';
import { BackIcon } from '@canopy/ui-shared/icons/AppIcons';
import { SidebarScrollArea } from './SidebarScrollArea';

export type SidebarPageNavSurface = 'app-material' | 'sidebar';

export interface SidebarPageNavProps {
  readonly ariaLabel: string;
  readonly sidebarTestId: string;
  readonly backTestId: string;
  readonly scrollViewportTestId: string;
  readonly onBack: () => void;
  readonly children: ReactNode;
  readonly surface: SidebarPageNavSurface;
  readonly backLabel?: string;
  readonly backButtonRef?: Ref<HTMLButtonElement>;
  readonly width?: number;
  readonly topInset?: ReactNode;
  readonly pinned?: ReactNode;
  readonly trailing?: ReactNode;
  readonly controlsInDragRegion?: boolean;
}

const CONTENT_CLASSNAME: Readonly<Record<SidebarPageNavSurface, string>> = {
  'app-material': 'settings-sidebar-content absolute inset-0 flex flex-col',
  sidebar: 'absolute inset-0 flex flex-col',
};

export function SidebarPageNav({
  ariaLabel,
  sidebarTestId,
  backTestId,
  scrollViewportTestId,
  onBack,
  children,
  surface,
  backLabel = 'Back',
  backButtonRef,
  width,
  topInset,
  pinned,
  trailing,
  controlsInDragRegion = false,
}: SidebarPageNavProps): JSX.Element {
  return (
    <SidebarPageNavFrame
      aria-label={ariaLabel}
      material={surface === 'app-material'}
      className={width === undefined ? 'w-full' : undefined}
      style={width === undefined ? undefined : { width }}
      data-testid={sidebarTestId}
    >
      <div className={CONTENT_CLASSNAME[surface]}>
        {topInset}
        <div
          className={
            controlsInDragRegion
              ? 'electron-no-drag shrink-0 px-2 pt-2'
              : 'shrink-0 px-2 pt-2'
          }
        >
          <SidebarNavRow
            ref={backButtonRef}
            onClick={onBack}
            data-testid={backTestId}
            className="text-left"
            tone="secondary"
            icon={<BackIcon size={16} />}
          >
            {backLabel}
          </SidebarNavRow>
          {pinned ? <div className="pt-2">{pinned}</div> : null}
        </div>
        <SidebarScrollArea
          className="min-h-0 flex-1"
          contentClassName="px-2"
          viewportClassName={
            controlsInDragRegion
              ? 'settings-nav-scroll-mask electron-no-drag pb-2'
              : 'settings-nav-scroll-mask pb-2'
          }
          viewportTestId={scrollViewportTestId}
        >
          {children}
        </SidebarScrollArea>
      </div>
      {trailing}
    </SidebarPageNavFrame>
  );
}

export interface SidebarPageNavGroupProps {
  readonly label: ReactNode | null;
  readonly ariaLabel?: string;
  readonly testId: string;
  readonly children: ReactNode;
}

export function SidebarPageNavGroup({
  label,
  ariaLabel,
  testId,
  children,
}: SidebarPageNavGroupProps): JSX.Element {
  const headingId = useId();
  if (label === null) {
    return (
      <section aria-label={ariaLabel} className="pt-1" data-testid={testId}>
        <div className="flex flex-col gap-px">{children}</div>
      </section>
    );
  }
  return (
    <div className="pt-3 empty:hidden">
      <Stack
        aria-labelledby={headingId}
        as="section"
        gap="tight"
        data-testid={testId}
      >
        <div id={headingId} className="px-2 text-xs font-normal fg-tertiary">
          {label}
        </div>
        <div className="flex flex-col gap-px">{children}</div>
      </Stack>
    </div>
  );
}
