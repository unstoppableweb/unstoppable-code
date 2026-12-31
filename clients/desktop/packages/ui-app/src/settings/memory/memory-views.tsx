'use client';

import type { JSX, ReactNode } from 'react';
import { TabBar } from '@canopy/ui-shared/components';
import { SettingsLink } from '../host';

export type MemoryView = 'facts' | 'graph' | 'ops';

const VIEWS: ReadonlyArray<{
  readonly key: MemoryView;
  readonly label: string;
  readonly suffix: string;
}> = [
  { key: 'facts', label: 'Facts', suffix: '' },
  { key: 'graph', label: 'Graph', suffix: '/graph' },
  { key: 'ops', label: 'Operations', suffix: '/ops' },
];

export function memoryViewHref(orgId: string, view: MemoryView): string {
  const suffix = VIEWS.find((entry) => entry.key === view)?.suffix ?? '';
  return `/organization/${orgId}/memory${suffix}`;
}

export const MEMORY_FACT_PAGE_GRID_CLASS =
  'grid items-start gap-5 xl:grid-cols-[minmax(320px,0.8fr)_minmax(0,1.2fr)]';

const noop = (): void => undefined;

export function MemoryViewFrame({
  view,
  onViewChange,
  children,
}: {
  readonly view: MemoryView;
  readonly onViewChange?: (next: MemoryView) => void;
  readonly children: ReactNode;
}): JSX.Element {
  const tabs = (
    <TabBar
      items={VIEWS.map((entry) => ({
        id: entry.key,
        label: entry.label,
        dataTestId: `memory-views-tab-${entry.key}`,
      }))}
      value={view}
      onChange={onViewChange ?? noop}
      label="Memory views"
      scrollable
      dataTestId="memory-views-tabs"
    />
  );
  return (
    <div
      className="flex flex-col gap-6"
      data-testid={onViewChange === undefined ? undefined : 'memory-view'}
    >
      {onViewChange === undefined ? (
        <div className="contents" inert>
          {tabs}
        </div>
      ) : (
        tabs
      )}
      {children}
    </div>
  );
}

export function MemoryFactsBackLink({
  orgId,
}: {
  readonly orgId: string;
}): JSX.Element {
  return (
    <SettingsLink
      href={memoryViewHref(orgId, 'facts')}
      data-testid="memory-fact-back"
      className="self-start text-s font-medium fg-secondary transition-colors hover:fg-primary"
    >
      ← Facts
    </SettingsLink>
  );
}
