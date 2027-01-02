import type { JSX } from 'react';
import {
  BottombarHiddenBottomWideIcon,
  BulletListIcon,
  SidebarHiddenRightWideIcon,
} from '../icons/AppIcons';
import { Dot } from '../primitives/Badge';
import { TitlebarIconButton } from './TitlebarIconButton';

type Toggle = { readonly shown: boolean; readonly toggle: () => void };
export interface WorkspacePanelOptions {
  readonly activity?: Toggle & {
    readonly controls?: string;
    readonly attention?: string;
  };
  readonly terminal?: Toggle & { readonly status?: string };
  readonly side: Toggle;
}

export function WorkspacePanelToggles({
  activity,
  terminal,
  side,
}: WorkspacePanelOptions): JSX.Element {
  const activityLabel = activity?.shown ? 'Hide activity' : 'Show activity';
  return (
    <div
      role="group"
      aria-label="Workspace controls"
      className="electron-no-drag inline-flex items-center gap-1"
    >
      {activity && (
        <span className="relative inline-flex">
          <TitlebarIconButton
            surface="panelChrome"
            data-testid="worktree-activity-card-toggle"
            icon={BulletListIcon}
            aria-label={activityLabel}
            aria-description={activity.attention}
            title={activityLabel}
            holdHoverWhenExpanded
            aria-expanded={activity.shown}
            aria-controls={activity.shown ? activity.controls : undefined}
            onClick={activity.toggle}
          />
          {activity.attention && (
            <span className="pointer-events-none absolute right-0.5 top-0.5 inline-flex">
              <Dot
                tone="attention"
                data-testid="worktree-activity-card-needs-you"
              />
            </span>
          )}
        </span>
      )}
      {terminal && (
        <TitlebarIconButton
          surface="panelChrome"
          data-testid="workspace-layout-terminal-toggle"
          icon={BottombarHiddenBottomWideIcon}
          aria-label="Toggle bottom drawer"
          aria-description={terminal.status}
          title={terminal.status ?? 'Toggle bottom drawer'}
          aria-pressed={terminal.shown}
          stateFill="subtle"
          onClick={terminal.toggle}
        />
      )}
      <TitlebarIconButton
        surface="panelChrome"
        data-testid="workspace-layout-side-panel-toggle"
        icon={SidebarHiddenRightWideIcon}
        aria-label="Toggle side panel"
        title="Toggle side panel"
        aria-pressed={side.shown}
        stateFill="subtle"
        onClick={side.toggle}
      />
    </div>
  );
}
