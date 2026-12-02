import { useState, type JSX } from 'react';
import { Button, Surface } from '@canopy/ui-shared/components';
import { FolderIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

/**
 * An indexed project the host could not load: its settings could not be read,
 * so no workspace row exists (CAN-7883). The host decides which projects get a
 * row (only those it can place in the selected context) and what Reload does;
 * this is presentation. The row is not selectable, draggable, or a context
 * menu target, and it never claims the project's folder is missing.
 */
export interface SidebarUnavailableProject {
  readonly id: string;
  readonly name: string;
  /**
   * Reloads the project list. The row disables Reload until the promise
   * settles; the host's next snapshot removes the row once the project loads.
   * The host reports a failed reload itself and resolves, keeping the row.
   */
  readonly onReload?: () => Promise<void>;
}

export function UnavailableProjectRow({
  project,
}: {
  readonly project: SidebarUnavailableProject;
}): JSX.Element {
  const [reloading, setReloading] = useState(false);
  const onReload = project.onReload;
  const reload = (): void => {
    if (onReload === undefined || reloading) return;
    setReloading(true);
    // A failed reload keeps the row, so Reload is offered again. The host
    // reports the failure; the row only stops waiting.
    void onReload().finally((): void => {
      setReloading(false);
    });
  };
  const nameId = `sidebar-unavailable-project-name-${project.id}`;
  const statusId = `sidebar-unavailable-project-status-${project.id}`;
  return (
    <div
      role="group"
      aria-labelledby={nameId}
      aria-describedby={statusId}
      className="flex items-start gap-2 py-1.5 pl-2 pr-3"
      data-unavailable-project-row=""
      data-testid={`sidebar-unavailable-project-${project.id}`}
    >
      {/* Dashed like the pending project row: the project is not here. */}
      <Surface
        as="span"
        variant="dashed"
        size="small"
        className="mt-0.5 shrink-0"
      >
        <span
          aria-hidden="true"
          className="flex size-4 items-center justify-center fg-quaternary"
        >
          <FolderIcon size="sm" aria-hidden="true" />
        </span>
      </Surface>
      <div className="min-w-0 flex-1 flex flex-col gap-1">
        <div>
          <div
            id={nameId}
            className={`${REPLAY_MASK_CLASS} truncate-fade text-s fg-primary`}
            title={project.name}
          >
            {project.name}
          </div>
          <div
            id={statusId}
            className="break-words text-xs fg-secondary"
            data-testid={`sidebar-unavailable-project-status-${project.id}`}
          >
            {/* The settings failed to read; the folder may be fine. */}
            Couldn't load. This project's settings couldn't be read.
          </div>
        </div>
        {onReload && (
          <div className="flex items-center gap-3 text-xs">
            <Button
              variant="link"
              disabled={reloading}
              aria-label={`Reload ${project.name}`}
              data-testid={`sidebar-unavailable-project-reload-${project.id}`}
              className="shrink-0"
              onClick={reload}
            >
              {reloading ? 'Reloading…' : 'Reload'}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

export function UnavailableProjectRows({
  projects,
}: {
  readonly projects: readonly SidebarUnavailableProject[];
}): JSX.Element | null {
  if (projects.length === 0) return null;
  return (
    <>
      {projects.map((project) => (
        <UnavailableProjectRow key={project.id} project={project} />
      ))}
    </>
  );
}
