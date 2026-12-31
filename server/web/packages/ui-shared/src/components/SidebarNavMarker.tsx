import type { JSX } from 'react';
import { ExperimentIcon, WrenchIcon } from '../icons/AppIcons';
import { Tooltip } from '../primitives/Tooltip';

export type SidebarNavMarkerKind = 'dev' | 'labs';

export const SIDEBAR_NAV_MARKER_LABELS: Record<SidebarNavMarkerKind, string> = {
  dev: 'Dev',
  labs: 'Labs',
};

export const SIDEBAR_NAV_MARKER_TOOLTIPS: Record<SidebarNavMarkerKind, string> =
  {
    dev: 'Dev only. Not shown in shipped builds.',
    labs: 'Labs experiment. Turn it off in Settings → Labs.',
  };

const MARKER_ICONS: Record<SidebarNavMarkerKind, typeof ExperimentIcon> = {
  dev: WrenchIcon,
  labs: ExperimentIcon,
};

export interface SidebarNavMarkerProps {
  readonly kind: SidebarNavMarkerKind;
  'data-testid'?: string;
}

export function SidebarNavMarker({
  kind,
  'data-testid': testId,
}: SidebarNavMarkerProps): JSX.Element {
  const Icon = MARKER_ICONS[kind];
  return (
    <Tooltip
      label={SIDEBAR_NAV_MARKER_TOOLTIPS[kind]}
      placement="right"
      className="ml-auto"
    >
      <span
        role="img"
        aria-label={SIDEBAR_NAV_MARKER_LABELS[kind]}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center fg-quaternary"
        data-testid={testId ?? `sidebar-entry-marker-${kind}`}
      >
        <Icon size={16} />
      </span>
    </Tooltip>
  );
}
