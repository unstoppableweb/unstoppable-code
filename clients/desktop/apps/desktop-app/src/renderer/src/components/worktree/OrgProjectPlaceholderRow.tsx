import { sidebarFailureMeta } from '@/lib/sidebar-failure-toast';
import { Surface } from '@canopy/ui-shared/components';
import {
  OrgProjectRelationshipNotice,
  type OrgProjectRelationshipActions,
} from './OrgProjectRelationshipNotice';
import { useRef, type JSX, type ReactNode } from 'react';
import { FailedProjectRow, SidebarList } from '@canopy/ui-app';
import { LoadingSpinner } from '../shared/loading';
import { Button, Tooltip } from '@canopy/ui-shared/components';
import { FolderIcon } from '@canopy/ui-shared/icons/AppIcons';
import type {
  OrgProjectPlaceholderState,
  OrgProjectSummary,
  OrgProjectSetupProgress,
} from '@canopy/protocol/org-projects';
import { ORG_PROJECT_STATE_TEXT } from './orgProjectStateText';
import { useGitHubStore } from '@/stores/githubStore';

const UNFINISHED_TEXT = 'Setup did not finish';

interface OrgProjectPlaceholderRowProps {
  relationship?: OrgProjectRelationshipActions;
  project: OrgProjectSummary;
  state: OrgProjectPlaceholderState;
  progress?: OrgProjectSetupProgress;
  unfinished?: boolean;
  onSetup: (
    projectId: string,
    restoreFocusTarget?: HTMLElement | null,
  ) => Promise<void>;
  onCancel: (projectId: string) => Promise<void>;
}

export function OrgProjectPlaceholderRow({
  project,
  relationship,
  state,
  progress,
  unfinished,
  onSetup,
  onCancel,
}: OrgProjectPlaceholderRowProps): JSX.Element {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const running =
    progress?.state === 'claiming' || progress?.state === 'materializing';
  const failed = progress?.state === 'failed';
  const reclaimable = failed && progress?.errorCode === 'claim-expired';
  const retryable =
    failed && !reclaimable && progress?.errorCode !== 'completion-pending';
  const actionable =
    project.listed && (reclaimable || (!unfinished && (!failed || retryable)));
  const statusText = unfinished
    ? UNFINISHED_TEXT
    : ORG_PROJECT_STATE_TEXT[state];
  const available =
    state === 'ready-to-set-up' ||
    state === 'choose-folder' ||
    state === 'needs-github-access';
  const actOnSetup = (
    action: (projectId: string) => Promise<void>,
    failure = {
      title: "Couldn't set up the project",
      message: `“${project.name}” isn't set up on this computer yet.`,
    },
  ): void => {
    void action(project.id).catch((error: unknown): void => {
      useGitHubStore.getState().addToast(
        failure.message,
        'error',
        undefined,
        sidebarFailureMeta({
          title: failure.title,
          caught: error,
          retry: () => actOnSetup(action, failure),
        }),
      );
    });
  };
  const setup = (): void =>
    actOnSetup((projectId) => onSetup(projectId, rowRef.current));
  const notice = relationship && actionable && !running && (
    <OrgProjectRelationshipNotice
      actions={relationship}
      onSetupSeparately={setup}
    />
  );
  if (failed || (unfinished && !running)) {
    return (
      <div
        ref={rowRef}
        tabIndex={-1}
        data-testid={`sidebar-org-project-placeholder-${project.id}`}
      >
        <FailedProjectRow
          project={project}
          message={progress?.message ?? statusText}
          retryTestId={`sidebar-org-project-retry-${project.id}`}
          onRetry={actionable && available ? setup : undefined}
        >
          {notice}
        </FailedProjectRow>
      </div>
    );
  }
  return (
    <div
      ref={rowRef}
      tabIndex={-1}
      className="flex flex-wrap items-center gap-2 px-3 py-2"
      data-testid={`sidebar-org-project-placeholder-${project.id}`}
    >
      <Tooltip label={statusText}>
        <Surface
          as="span"
          variant="dashed"
          corner="8"
          role="img"
          aria-label={statusText}
          className="flex shrink-0 items-center justify-center"
        >
          <span className="p-1 fg-quaternary">
            <FolderIcon size="sm" aria-hidden="true" />
          </span>
        </Surface>
      </Tooltip>
      <div className="min-w-0 flex-1">
        <div className="truncate text-s fg-primary" title={project.name}>
          {project.name}
        </div>
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs fg-secondary">
          <span role="status">
            {progress?.message ?? statusText}
            {running && progress?.percent != null
              ? ` ${progress.percent}%`
              : ''}
          </span>
          {!running && actionable && (
            <Button
              variant="link"
              disabled={!available}
              aria-label={`Set up ${project.name}`}
              data-testid={`sidebar-org-project-setup-${project.id}`}
              className="shrink-0"
              onClick={setup}
            >
              Set up
            </Button>
          )}
        </div>
      </div>
      {running && (
        <div className="flex items-center gap-2">
          <LoadingSpinner tone="accent" />
          <Button
            size="sm"
            variant="secondary"
            data-testid={`sidebar-org-project-cancel-${project.id}`}
            onClick={(): void =>
              actOnSetup(onCancel, {
                title: "Couldn't cancel the setup",
                message: `“${project.name}” is still being set up.`,
              })
            }
          >
            Cancel
          </Button>
        </div>
      )}
      {notice && <div className="w-full min-w-0">{notice}</div>}
    </div>
  );
}

interface OrgProjectPlaceholderSectionProps {
  children: ReactNode;
}

export function OrgProjectPlaceholderSection({
  children,
}: OrgProjectPlaceholderSectionProps): JSX.Element {
  return (
    <div data-testid="sidebar-section-shared-projects">
      <div className="flex h-8 items-center gap-1 px-2 text-s font-normal">
        <span className="shrink-0 whitespace-nowrap fg-quaternary">
          Shared projects
        </span>
      </div>
      <SidebarList>{children}</SidebarList>
    </div>
  );
}
