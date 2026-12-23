'use client';
import type { JSX } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  Button,
  Tooltip,
  TitlebarIconButton,
} from '@canopy/ui-shared/components';
import {
  BackIcon,
  PlusMediumIcon,
  SettingsIcon,
  SidebarHiddenLeftWideIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export interface OrchestratorNavControlsProps {
  presentation?: 'toolbar' | 'titlebar';
  collapsed: boolean;
  onBack?: () => void;
  onToggleCollapsed: () => void;
  onOpenSettings?: () => void;
  /** The settings button's name; a custom Bot's names its settings. */
  settingsLabel?: string;
  onCreateWorkEntry: () => void;
}

const DEFAULT_SETTINGS_LABEL = `${ORCHESTRATOR_LABEL} settings`;

/** Exact web counterpart of desktop AppAdvisorTitlebarCorner controls. */
export function OrchestratorNavControls({
  presentation = 'toolbar',
  collapsed,
  onBack,
  onToggleCollapsed,
  onOpenSettings,
  settingsLabel = DEFAULT_SETTINGS_LABEL,
  onCreateWorkEntry,
}: OrchestratorNavControlsProps): JSX.Element {
  // A custom Bot's label holds its name. The button shows only an icon, so
  // the mask hides just that label from session replay.
  const settingsMask =
    settingsLabel === DEFAULT_SETTINGS_LABEL ? '' : REPLAY_MASK_CLASS;
  if (presentation === 'titlebar') {
    return (
      <>
        <TitlebarIconButton
          onClick={onToggleCollapsed}
          icon={SidebarHiddenLeftWideIcon}
          aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
          aria-expanded={!collapsed}
          // The navigation stays open for good, so its toggle rests unfilled.
          holdHoverWhenExpanded={false}
          data-testid="app-advisor-nav-collapse"
          tooltipLabel=""
        />
        <span className={`contents ${settingsMask}`}>
          <TitlebarIconButton
            onClick={onOpenSettings}
            icon={SettingsIcon}
            iconSize={14}
            aria-label={settingsLabel}
            tooltipLabel="Settings"
            data-testid="app-advisor-nav-settings"
          />
        </span>
        <TitlebarIconButton
          onClick={onCreateWorkEntry}
          icon={PlusMediumIcon}
          iconSize={14}
          aria-label="New work entry"
          data-testid="app-advisor-nav-new-entry"
        />
      </>
    );
  }
  return (
    <div
      className="flex items-center"
      data-testid="remote-control-app-advisor-nav-controls"
    >
      <Tooltip label="Back">
        <Button
          variant="ghost"
          size="compact"
          iconOnly
          onClick={onBack}
          aria-label="Back to projects"
          data-testid="remote-control-app-advisor-back"
        >
          <BackIcon size={16} aria-hidden="true" />
        </Button>
      </Tooltip>
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        onClick={onToggleCollapsed}
        aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
        aria-expanded={!collapsed}
        data-testid="remote-control-app-advisor-nav-collapse"
      >
        <SidebarHiddenLeftWideIcon size={16} aria-hidden="true" />
      </Button>
      <span className={`contents ${settingsMask}`}>
        <Tooltip label="Settings">
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            onClick={onOpenSettings}
            aria-label={settingsLabel}
            data-testid="remote-control-app-advisor-nav-settings"
          >
            <SettingsIcon size={14} aria-hidden="true" />
          </Button>
        </Tooltip>
      </span>
      <Tooltip label="New work entry">
        <Button
          variant="ghost"
          size="compact"
          iconOnly
          onClick={() => onCreateWorkEntry()}
          aria-label="New work entry"
          data-testid="remote-control-app-advisor-nav-new-entry"
        >
          <PlusMediumIcon size={14} aria-hidden="true" />
        </Button>
      </Tooltip>
    </div>
  );
}
