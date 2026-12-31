import type { JSX } from 'react';
import {
  CUSTOMIZE_LABEL,
  ORCHESTRATOR_LABEL,
  REMOTE_CONTROL_LABEL,
} from '@canopy/protocol';
import type { SidebarNavItemKey } from '@canopy/protocol/sidebar';
import {
  AppAdvisorIcon,
  BarChart4BarsIcon,
  CustomizeIcon,
  FeedIcon,
  HistoryIcon,
  RaisedHandIcon,
  RemoteControlIcon,
  ShareIcon,
  WorkflowsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { ClaudeLogo } from '@canopy/ui-shared/icons';
import { ARTIFACTS_PAGE_TITLE } from '../../shared-artifacts/page-labels';
import { OrchestratorGlyph } from '../../orchestrator/OrchestratorGlyph';
import { DECISIONS_COPY } from '../../bots/decisions/decisions-copy';

export type { SidebarNavItemKey };

const DEFAULT_NAV_ICON_SIZE = 16;

export interface SidebarNavItemDef {
  readonly key: SidebarNavItemKey;
  readonly label: string;
  readonly icon: JSX.Element;
}

export function getSidebarNavItemDefs(
  iconSize: number = DEFAULT_NAV_ICON_SIZE,
): Record<SidebarNavItemKey, SidebarNavItemDef> {
  return {
    'app-advisor': {
      key: 'app-advisor',
      label: ORCHESTRATOR_LABEL,
      icon: (
        <OrchestratorGlyph
          size="xs"
          fallback={<AppAdvisorIcon size={iconSize} />}
        />
      ),
    },
    decisions: {
      key: 'decisions',
      label: DECISIONS_COPY.title,
      icon: <RaisedHandIcon size={iconSize} aria-hidden="true" />,
    },
    workflows: {
      key: 'workflows',
      label: 'Workflows',
      icon: <WorkflowsIcon size={iconSize} />,
    },
    plugins: {
      key: 'plugins',
      label: CUSTOMIZE_LABEL,
      icon: <CustomizeIcon size={iconSize} />,
    },
    feed: {
      key: 'feed',
      label: 'Feed',
      icon: <FeedIcon size={iconSize} />,
    },
    statistics: {
      key: 'statistics',
      label: 'Statistics',
      icon: <BarChart4BarsIcon size={iconSize} aria-hidden="true" />,
    },
    'remote-control': {
      key: 'remote-control',
      label: REMOTE_CONTROL_LABEL,
      icon: <RemoteControlIcon size={iconSize} />,
    },
    audit: {
      key: 'audit',
      label: 'Audit trail',
      icon: <HistoryIcon size={iconSize} />,
    },
    'shared-artifacts': {
      key: 'shared-artifacts',
      label: ARTIFACTS_PAGE_TITLE,
      icon: <ShareIcon size={iconSize} />,
    },
    workers: {
      key: 'workers',
      label: 'Claude workers',
      icon: (
        <ClaudeLogo width={iconSize} height={iconSize} aria-hidden="true" />
      ),
    },
  };
}
