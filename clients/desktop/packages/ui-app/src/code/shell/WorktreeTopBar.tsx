'use client';

import { WorktreeTopBarSurface } from '@canopy/ui-shared/components';
import type { JSX, ReactNode } from 'react';
import type {
  RemoteControlScriptDescriptor,
  RemoteControlScriptRunProjection,
} from '@canopy/protocol/remote-control/shell';
import { Button } from '@canopy/ui-shared/primitives/Button';
import {
  BranchIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  LayoutWindowIcon,
  RocketLaunchIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  ExecutionActionButton,
  LoadingSpinner,
  TitlebarIconButton,
  Tooltip,
} from '@canopy/ui-shared/components';
import { useCapabilities } from '@canopy/app-state';
import { isFeatureSurfaceAvailable } from '@canopy/app-core/gating';
import type { ActivityPanelHostActions } from '../activity/ActivityPanel';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { HEADER_PRIORITY } from '../pull-requests/PullRequestActions';
import {
  WorktreeTopBarPins,
  type WorktreeTopBarPinnedAction,
} from './WorktreeTopBarPins';

export type { WorktreeTopBarPinnedAction } from './WorktreeTopBarPins';

export type WorktreeTopBarScriptHostActions = Pick<
  ActivityPanelHostActions,
  'onRunScript' | 'onCancelScript'
>;

export interface WorktreeTopBarProps {
  readonly leadingAccessory?: ReactNode;
  readonly statusContent?: ReactNode;
  readonly launchControl?: ReactNode;
  readonly shareControl?: ReactNode;
  readonly openControl?: ReactNode;
  readonly trailingAccessory?: ReactNode;
  readonly pinnedActions?: readonly WorktreeTopBarPinnedAction[];
  readonly statusActions?: ReactNode;
  readonly primaryAction?: ReactNode;
  readonly baseBranchAccessory?: ReactNode;

  readonly workspaceBadge?: ReactNode;
  readonly workspaceName?: string;

  readonly branchLabel?: string;
  readonly baseBranchLabel?: string;
  readonly launchScript?: RemoteControlScriptDescriptor;
  readonly launchRun?: RemoteControlScriptRunProjection;
  readonly launchPending?: boolean;
  readonly launchStopping?: boolean;
  readonly commandsDisabled?: boolean;
  readonly hostActions?: WorktreeTopBarScriptHostActions;

  readonly panelLayoutActive?: boolean;
  readonly onTogglePanelLayout?: () => void;

  readonly openMenuExpanded?: boolean;
  readonly onOpenWorktreeMenu?: () => void;
}

function isLaunchRunActive(
  run: RemoteControlScriptRunProjection | undefined,
): boolean {
  return run?.status === 'queued' || run?.status === 'running';
}

const SHORT_LABEL_LENGTH = 12;

function labelShrink(label: string): string {
  return label.length <= SHORT_LABEL_LENGTH
    ? 'min-w-0 shrink'
    : 'min-w-0 shrink-9999 @[168px]/branch:min-w-10';
}

export function WorktreeTopBar({
  leadingAccessory,
  statusContent,
  launchControl,
  shareControl,
  openControl,
  trailingAccessory,
  pinnedActions,
  statusActions,
  primaryAction,
  baseBranchAccessory,
  workspaceBadge,
  workspaceName,
  branchLabel,
  baseBranchLabel,
  launchScript,
  launchRun,
  launchPending,
  launchStopping,
  commandsDisabled,
  hostActions,
  panelLayoutActive,
  onTogglePanelLayout,
  openMenuExpanded,
  onOpenWorktreeMenu,
}: WorktreeTopBarProps): JSX.Element {
  const capabilities = useCapabilities();
  const onRunScript = hostActions?.onRunScript;
  const onCancelScript = hostActions?.onCancelScript;

  const openAvailable =
    isFeatureSurfaceAvailable(capabilities, 'native-worktree-open') &&
    onOpenWorktreeMenu != null;
  const layoutAvailable =
    isFeatureSurfaceAvailable(capabilities, 'panel-layout-controls') &&
    onTogglePanelLayout != null;
  const pins =
    capabilities.scriptActions === true && capabilities.terminalPty === true
      ? (pinnedActions ?? [])
      : [];

  const stopping = launchStopping === true;
  const showStop = isLaunchRunActive(launchRun) || stopping;
  const showLaunch = !showStop && launchScript != null;
  const showProject = workspaceName != null && workspaceName !== '';
  const showBranch = branchLabel != null && branchLabel !== '';

  return (
    <WorktreeTopBarSurface data-testid="worktree-top-bar">
      {leadingAccessory}
      <div className="min-w-0 flex-1">
        {statusContent ?? (
          <div
            data-testid="worktree-top-status"
            className="@container/prbar electron-drag min-h-11.5 px-4 py-2.5"
          >
            <div className="flex min-h-6.5 items-center gap-3 text-xs">
              {(showProject || showBranch) && (
                <div className="@container/branch min-w-0 flex-1">
                  <div className="group/branch electron-no-drag flex items-center gap-1.5 fg-secondary">
                    <span
                      className="hidden h-5 w-5 shrink-0 items-center justify-center @[20px]/branch:inline-flex"
                      data-testid="worktree-top-badge-slot"
                    >
                      {workspaceBadge ?? <BranchIcon size="sm" />}
                    </span>
                    {showProject && (
                      <span
                        data-testid="worktree-top-project"
                        className={`${REPLAY_MASK_CLASS} ${labelShrink(workspaceName)} hidden truncate font-medium fg-primary @[230px]/branch:block`}
                        title={workspaceName}
                      >
                        {workspaceName}
                      </span>
                    )}
                    {showBranch && (
                      <span
                        data-testid="worktree-top-branch"
                        className={`${labelShrink(branchLabel)} relative hidden truncate @[48px]/branch:block`}
                        style={{ direction: 'rtl', textAlign: 'left' }}
                        title={branchLabel}
                      >
                        <span className={`${REPLAY_MASK_CLASS} fg-primary/80`}>
                          {'\u200E'}
                          {branchLabel}
                        </span>
                      </span>
                    )}
                    {showBranch &&
                      baseBranchLabel != null &&
                      baseBranchLabel !== '' && (
                        <>
                          <span className="hidden shrink-0 fg-secondary/50 @[168px]/branch:inline">
                            <ChevronRightIcon size="sm" />
                          </span>
                          <span
                            data-testid="worktree-top-base-branch"
                            className={`${labelShrink(baseBranchLabel)} hidden items-center px-0.5 @[168px]/branch:inline-flex`}
                            title={baseBranchLabel}
                          >
                            <span
                              className="truncate"
                              style={{ direction: 'rtl' }}
                            >
                              {'\u200E'}
                              {baseBranchLabel}
                            </span>
                          </span>
                          <span className="hidden @[80px]/branch:contents">
                            {baseBranchAccessory}
                          </span>
                        </>
                      )}
                  </div>
                </div>
              )}

              {statusActions != null && (
                <div
                  data-testid="worktree-top-status-actions"
                  className={`${HEADER_PRIORITY.badgesSlot} ml-auto flex shrink-0 items-center gap-1 electron-no-drag empty:hidden`}
                >
                  {statusActions}
                </div>
              )}
              {primaryAction != null && (
                <div
                  className={`${HEADER_PRIORITY.createPrSlot} pl-1 flex shrink-0 items-center gap-2 electron-no-drag empty:hidden`}
                >
                  {primaryAction}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      <div className="electron-drag flex shrink-0 items-center gap-2 pr-2.25">
        <WorktreeTopBarPins pins={pins} />
        {shareControl != null && (
          <div className="electron-no-drag flex shrink-0 items-center empty:hidden">
            {shareControl}
          </div>
        )}
        {openControl ??
          (openAvailable && (
            <Button
              variant="ghost"
              size="compact"
              className="electron-no-drag"
              data-testid="worktree-top-open"
              onClick={onOpenWorktreeMenu}
              aria-haspopup="menu"
              aria-expanded={openMenuExpanded === true}
            >
              Open
              <ChevronDownIcon size="sm" className="shrink-0" />
            </Button>
          ))}
        {launchControl ?? (
          <div className="flex items-center gap-1.5">
            {showStop && (
              <Tooltip label={stopping ? 'Stopping scripts' : 'Stop scripts'}>
                <Button
                  variant="ghost-destructive"
                  size="compact"
                  className="electron-no-drag"
                  data-testid="worktree-top-stop"
                  onClick={(): void => {
                    if (launchRun != null && onCancelScript != null) {
                      void onCancelScript(launchRun);
                    }
                  }}
                  disabled={
                    commandsDisabled === true ||
                    onCancelScript == null ||
                    stopping
                  }
                  aria-label={stopping ? 'Stopping scripts' : 'Stop scripts'}
                >
                  <LoadingSpinner />
                  {stopping ? 'Stopping' : 'Stop'}
                </Button>
              </Tooltip>
            )}
            {showLaunch && (
              <ExecutionActionButton
                label="Launch"
                ariaLabel="Launch scripts"
                variant="primary"
                iconOnlyWhenNarrow
                touchArea="expanded"
                dataTestId="worktree-top-launch"
                onClick={(): void => {
                  if (launchScript != null && onRunScript != null) {
                    void onRunScript(launchScript);
                  }
                }}
                disabled={
                  commandsDisabled === true ||
                  launchPending === true ||
                  onRunScript == null
                }
                title={
                  launchPending === true
                    ? 'Launch in progress'
                    : 'Launch scripts'
                }
                icon={<RocketLaunchIcon size="sm" />}
              />
            )}
          </div>
        )}
        {layoutAvailable && (
          <TitlebarIconButton
            data-testid="worktree-top-layout-toggle"
            onClick={onTogglePanelLayout}
            icon={LayoutWindowIcon}
            aria-label="Toggle panel layout"
            aria-pressed={panelLayoutActive === true}
            title="Toggle panel layout"
          />
        )}
        {trailingAccessory}
      </div>
    </WorktreeTopBarSurface>
  );
}
