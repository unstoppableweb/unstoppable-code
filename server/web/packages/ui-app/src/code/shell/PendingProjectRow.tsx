import { useState, type JSX } from 'react';
import {
  Button,
  LoadingSpinner,
  WorkspaceKindBadge,
  type ProjectAppearance,
} from '@canopy/ui-shared/components';
import { FailedProjectRow, ProjectStatusRow } from './FailedProjectRow';

export interface SidebarPendingProject {
  readonly id: string;
  readonly name: string;
  readonly appearance?: ProjectAppearance;
  readonly multiRepo?: boolean;
  readonly status: 'cloning' | 'cancelling' | 'failed';
  readonly statusText?: string;
  readonly message?: string;
  readonly active?: boolean;
  readonly retrying?: boolean;
  readonly onRetry?: () => void;
  readonly onCancel?: () => Promise<void>;
  readonly onDismiss?: () => void;
}

export function PendingProjectRow({
  project,
}: {
  readonly project: SidebarPendingProject;
}): JSX.Element {
  const [cancelSent, setCancelSent] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  const icon = project.appearance ? (
    <WorkspaceKindBadge
      size="sm"
      kind={project.multiRepo ? 'multi-repo' : 'single-repo'}
      {...project.appearance}
    />
  ) : undefined;
  if (project.status === 'failed') {
    return (
      <div
        data-pending-project-row=""
        data-status={project.status}
        data-testid={`sidebar-pending-project-${project.id}`}
      >
        <FailedProjectRow
          icon={icon}
          project={project}
          message={project.message ?? `Couldn't clone ${project.name}`}
          onRetry={project.onRetry}
          retrying={project.retrying}
          onDismiss={project.onDismiss}
        />
      </div>
    );
  }
  const cloning = project.status === 'cloning';
  const onCancel = cloning ? project.onCancel : undefined;
  const cancelPending = cancelSent && onCancel !== undefined;
  const statusLine = [
    cancelPending
      ? 'Cancelling…'
      : (project.statusText ?? (cloning ? 'Cloning…' : 'Cancelling…')),
    project.message,
    cloning && !cancelPending && cancelFailed ? "Couldn't cancel." : null,
  ]
    .filter(Boolean)
    .join(' ');
  const cancel = (): void => {
    if (onCancel === undefined || cancelSent) return;
    setCancelSent(true);
    setCancelFailed(false);
    void onCancel().catch((): void => {
      setCancelSent(false);
      setCancelFailed(true);
    });
  };
  return (
    <div
      data-pending-project-row=""
      data-status={project.status}
      data-testid={`sidebar-pending-project-${project.id}`}
    >
      <ProjectStatusRow
        icon={icon}
        project={project}
        message={statusLine}
        onDismiss={project.onDismiss}
        indicator={
          project.active !== false && (
            <LoadingSpinner
              sizePx={12}
              tone="accent"
              dataTestId={`sidebar-pending-project-spinner-${project.id}`}
            />
          )
        }
      >
        {onCancel && (
          <Button
            variant="secondary"
            size="xs"
            className="self-end"
            disabled={cancelPending}
            aria-label="Cancel cloning"
            data-testid={`sidebar-pending-project-cancel-${project.id}`}
            onClick={cancel}
          >
            Cancel
          </Button>
        )}
      </ProjectStatusRow>
    </div>
  );
}

export function PendingProjectRows({
  projects,
}: {
  readonly projects: readonly SidebarPendingProject[];
}): JSX.Element | null {
  if (projects.length === 0) return null;
  return (
    <>
      {projects.map((project) => (
        <PendingProjectRow key={project.id} project={project} />
      ))}
    </>
  );
}
