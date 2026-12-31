import { useState, type JSX } from 'react';
import {
  Button,
  LoadingSpinner,
  WorkspaceKindBadge,
  type ProjectAppearance,
} from '@canopy/ui-shared/components';
import { FailedProjectRow, ProjectStatusRow } from './FailedProjectRow';

/**
 * A project the host is still adding: a clone that has not produced a
 * workspace row yet. The host owns the lifecycle and every policy decision
 * (which actions are allowed, when the row goes away); this is presentation.
 */
export interface SidebarPendingProject {
  readonly id: string;
  readonly name: string;
  readonly appearance?: ProjectAppearance;
  readonly multiRepo?: boolean;
  readonly status: 'cloning' | 'cancelling' | 'failed';
  /** Replaces the default status line while the row is not failed. */
  readonly statusText?: string;
  /** Failure detail, or the reason an unresolved row stopped. */
  readonly message?: string;
  /**
   * False when the host can no longer tell whether work is still happening,
   * so the row must not show motion. Defaults to true for non-failed rows.
   */
  readonly active?: boolean;
  /** True while a Retry is being submitted; disables the control. */
  readonly retrying?: boolean;
  readonly onRetry?: () => void;
  /**
   * Stops a running clone. Offered on a `cloning` row only; after a click the
   * row shows "Cancelling…" with the control disabled until the host's next
   * snapshot moves or removes it. A rejection is reported in the row, which
   * offers Cancel again.
   */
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
  // From the click until the host answers, the row reads as cancelling. A
  // job that stopped being cancellable first (the host ignored the Cancel)
  // drops `onCancel`, and the row reads as cloning again.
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
    // The host's next snapshot moves the row to cancelling or removes it, so
    // the pending state is held after success. The Cancel was clicked here,
    // so its failure is reported here, and the row offers Cancel again.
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
            <span
              className="flex shrink-0 fg-tertiary"
              data-testid={`sidebar-pending-project-spinner-${project.id}`}
            >
              <LoadingSpinner sizePx={14} />
            </span>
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
