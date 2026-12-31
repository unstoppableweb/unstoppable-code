'use client';

import {
  ControlButton,
  ProjectBrowseAvatar,
  ProjectBrowseName,
  ProjectCatalogRow,
} from '@canopy/ui-shared/components';
import { type JSX, type ReactNode, type SyntheticEvent } from 'react';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { formatRelativeTime } from '@canopy/ui-shared/lib';
import { CHAT_LABEL } from '@canopy/protocol';
import { hasCompleteOrgProjectRepositories } from '@canopy/protocol/org-projects';
import type {
  OrgProjectRepositoryVisibility,
  OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import { Badge } from '@canopy/ui-shared/primitives/Badge';

const VISIBILITY_LABEL: Record<OrgProjectRepositoryVisibility, string> = {
  PUBLIC: 'Public',
  PRIVATE: 'Private',
  INTERNAL: 'Internal',
};

export const ORG_PROJECT_ROW_COLUMNS_CLASS =
  'grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 sm:grid-cols-[minmax(0,1fr)_auto_auto]';

function orgProjectRowName(project: OrgProjectSummary): string {
  return project.topology === 'multi-repo'
    ? project.name
    : (project.repository?.name ?? project.name);
}

export interface OrgProjectRowProps {
  readonly project: OrgProjectSummary;
  readonly testIdPrefix: string;
  readonly name?: string;
  readonly replayBlock?: string;
  readonly description?: string | null;
  readonly pills?: ReactNode;
  readonly hidePrivatePill?: boolean;
  readonly status?: string | null;
  readonly middle?: ReactNode;
  readonly actions?: ReactNode;
  readonly onActivate?: (() => void) | undefined;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly columns?: boolean;
}

function projectDescription(project: OrgProjectSummary): string | null {
  if (project.topology !== 'multi-repo')
    return project.repository?.description ?? null;
  if (
    !hasCompleteOrgProjectRepositories(project) ||
    !project.repositories?.length
  )
    return 'Full repository list unavailable';
  return `${project.repositories.length} ${project.repositories.length === 1 ? 'repository' : 'repositories'} · ${project.repositories.map((repository) => `${repository.owner}/${repository.name}`).join(', ')}`;
}

function joinClasses(...classes: string[]): string {
  return classes.filter(Boolean).join(' ');
}

function stop(event: SyntheticEvent): void {
  event.stopPropagation();
}

export function OrgProjectRow({
  project,
  testIdPrefix,
  name = orgProjectRowName(project),
  replayBlock = '',
  description = projectDescription(project),
  pills,
  hidePrivatePill = false,
  status = null,
  middle,
  actions,
  onActivate,
  disabled = false,
  busy,
  columns = false,
}: OrgProjectRowProps): JSX.Element {
  const multiRepo = project.topology === 'multi-repo';
  const browseRepository = columns || multiRepo ? null : project.repository;
  const visibility = multiRepo
    ? null
    : (project.repository?.visibility ?? null);
  const updatedAt = project.repository?.updatedAt ?? null;
  const activatable = onActivate !== undefined;
  const hasMiddle = middle !== undefined && middle !== null;
  const hasActions = actions !== undefined && actions !== null;
  const activate = (): void => {
    if (!disabled && !busy) onActivate?.();
  };
  const nameLabel = browseRepository ? (
    <ProjectBrowseName
      owner={browseRepository.owner}
      name={name}
      testId={`${testIdPrefix}-name-${project.id}`}
    />
  ) : (
    <span
      data-testid={`${testIdPrefix}-name-${project.id}`}
      className={joinClasses(
        'truncate text-s fg-primary',
        replayBlock,
        multiRepo ? REPLAY_MASK_CLASS : '',
      )}
    >
      {name}
    </span>
  );
  return (
    <ProjectCatalogRow
      columns={Boolean(columns)}
      activatable={activatable}
      data-testid={`${testIdPrefix}-row-${project.id}`}
      aria-busy={busy}
    >
      {!columns && (
        <ProjectBrowseAvatar owner={browseRepository?.owner} name={name} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {activatable ? (
            <ControlButton
              presentation="card-open"
              appearance={{ content: 'hug', corner: 'row' }}
              aria-disabled={disabled || busy || undefined}
              onClick={activate}
            >
              {nameLabel}
            </ControlButton>
          ) : (
            nameLabel
          )}
          {visibility && (
            <Badge data-testid={`${testIdPrefix}-visibility-${project.id}`}>
              {VISIBILITY_LABEL[visibility]}
            </Badge>
          )}
          {project.visibility === 'private' && !hidePrivatePill && (
            <Badge
              className="shrink-0"
              data-testid={`${testIdPrefix}-private-${project.id}`}
            >
              Only you
            </Badge>
          )}
          {pills}
        </div>
        {project.kind === 'COWORK' && (
          <div className="truncate text-xs fg-secondary">{CHAT_LABEL}</div>
        )}
        {description && (
          <div
            data-testid={`${testIdPrefix}-description-${project.id}`}
            className={joinClasses(
              'line-clamp-2 text-xs fg-secondary',
              replayBlock,
              multiRepo ? REPLAY_MASK_CLASS : '',
            )}
          >
            {description}
          </div>
        )}
        {(status !== null || updatedAt) && (
          <div className="truncate text-xs fg-tertiary">
            {status !== null && <span className="fg-secondary">{status}</span>}
            {status !== null && updatedAt && ' · '}
            {updatedAt && (
              <span data-testid={`${testIdPrefix}-updated-${project.id}`}>
                Updated {formatRelativeTime(updatedAt)}
              </span>
            )}
          </div>
        )}
      </div>
      {(hasMiddle || columns) && (
        <div className="hidden shrink-0 text-xs fg-secondary sm:block">
          {middle}
        </div>
      )}
      {(hasActions || columns) && (
        <div
          className="relative z-10 flex shrink-0 items-center justify-end gap-2"
          onClick={stop}
          onKeyDown={stop}
        >
          {actions}
        </div>
      )}
    </ProjectCatalogRow>
  );
}
