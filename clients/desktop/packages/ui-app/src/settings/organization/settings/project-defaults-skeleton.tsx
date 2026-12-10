'use client';

import type { JSX } from 'react';
import {
  Badge,
  EmptyStateRow,
  Notice,
  OverlayScrollArea,
  PageSearchField,
  PageSearchRow,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
  SettingsCardSwitch,
  type SettingsCardProps,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  ProjectDefaultKind,
  ProjectDefaultRow,
} from './project-defaults-model';
import { RecommendedConnectorsCardSkeleton } from './recommended-connectors-skeleton';

/**
 * The Project defaults page's cards and its loading state, light so the
 * organization Settings route skeleton can draw them before the page's
 * sections load.
 */

/** The cards the page shows, in order. */
export function projectDefaultKinds(
  agentsAndPipelinesEnabled: boolean,
): readonly ProjectDefaultKind[] {
  return agentsAndPipelinesEnabled
    ? ['skill', 'plugin', 'agent', 'pipeline']
    : ['skill', 'plugin'];
}

export const PROJECT_DEFAULTS_READ_ONLY_NOTE =
  'Only owners and admins can change project defaults.';
export const PROJECT_DEFAULT_CONNECTORS_TITLE = 'Shared connections';
export const PROJECT_DEFAULT_CONNECTORS_SUBTITLE =
  'A connection that is on is in every project, including new ones. Only people added to a project can use it there.';
export const PROJECT_DEFAULT_CONNECTORS_EMPTY =
  "The organization doesn't hold any connections yet";

export const PROJECT_DEFAULTS_CARD_COPY: Record<
  ProjectDefaultKind,
  { title: string; subtitle: string; empty: string }
> = {
  skill: {
    title: 'Skills',
    subtitle:
      'A skill that is on is a default for every project, including new ones.',
    empty: 'No skills are shared with this organization yet',
  },
  plugin: {
    title: 'Plugins',
    subtitle:
      'A plugin that is on is a default for every project, including new ones.',
    empty: 'No plugins are shared with this organization yet',
  },
  agent: {
    title: 'Model presets',
    subtitle:
      'A model preset that is on is available in every project, including new ones.',
    empty: 'No model presets are shared with this organization yet',
  },
  // The `pipeline` kind is shown as a workflow, as the Workflows library
  // and Customize name it.
  pipeline: {
    title: 'Workflows',
    subtitle:
      'A workflow that is on is in every project’s workflow library, including new ones. Its schedules stay with whoever set them up.',
    empty: 'No workflows are shared with this organization yet',
  },
};

export function ProjectDefaultsCard({
  kind,
  rows,
  disabled,
  pendingKey,
  onToggle,
}: {
  kind: ProjectDefaultKind;
  rows: readonly ProjectDefaultRow[];
  disabled: boolean;
  pendingKey: string | null;
  onToggle: (row: ProjectDefaultRow, on: boolean) => void;
}): JSX.Element {
  const copy = PROJECT_DEFAULTS_CARD_COPY[kind];
  return (
    <ScrollableProjectDefaultsCard
      title={copy.title}
      subtitle={copy.subtitle}
      testId={`organization-project-defaults-${kind}s`}
    >
      {rows.length === 0 ? (
        <EmptyStateRow
          title={copy.empty}
          testId={`organization-project-defaults-${kind}s-empty`}
        />
      ) : (
        rows.map((row) => (
          <ProjectDefaultRowView
            key={row.key}
            row={row}
            disabled={disabled}
            busy={pendingKey === row.key}
            onToggle={(on) => onToggle(row, on)}
          />
        ))
      )}
    </ScrollableProjectDefaultsCard>
  );
}

export function ScrollableProjectDefaultsCard({
  children,
  title,
  ...card
}: SettingsCardProps & { title: string }): JSX.Element {
  return (
    <SettingsCard {...card} title={title}>
      <OverlayScrollArea
        className="-mx-4 max-h-88"
        contentClassName="px-4"
        edgeFadeSize={24}
        keyboardScrollLabel={title}
      >
        {children}
      </OverlayScrollArea>
    </SettingsCard>
  );
}

function ProjectDefaultRowView({
  row,
  disabled,
  busy,
  onToggle,
}: {
  row: ProjectDefaultRow;
  disabled: boolean;
  busy: boolean;
  onToggle: (on: boolean) => void;
}): JSX.Element {
  const testKey = `${row.ref.kind}-${row.ref.id}`;
  return (
    <div
      className={SETTINGS_CARD_ROW_CLASS}
      data-testid={`organization-project-default-row-${testKey}`}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-s font-medium fg-primary">{row.name}</p>
          {!row.available && (
            <Badge
              data-testid={`organization-project-default-unavailable-${testKey}`}
            >
              Unavailable
            </Badge>
          )}
        </div>
        {!row.available ? (
          <p className="text-xs text-pretty fg-secondary">
            It was deleted or is no longer shared with this organization.
          </p>
        ) : (
          <>
            {row.description !== null && (
              <p className="line-clamp-2 text-xs text-pretty fg-secondary">
                {row.description}
              </p>
            )}
            {row.sharedBy !== null && (
              <p
                className="text-xs text-pretty fg-tertiary"
                data-testid={`organization-project-default-shared-by-${testKey}`}
              >
                Shared by{' '}
                <span className={REPLAY_BLOCK_CLASS}>{row.sharedBy}</span>
              </p>
            )}
          </>
        )}
      </div>
      <SettingsCardSwitch
        checked={row.isDefault}
        disabled={disabled}
        busy={busy}
        label={`Default for every project: ${row.name}`}
        onChange={onToggle}
        dataTestId={`organization-project-default-toggle-${testKey}`}
      />
    </div>
  );
}

const noop = (): void => undefined;

function sampleRow(kind: ProjectDefaultKind): ProjectDefaultRow {
  return {
    key: `sample-${kind}`,
    ref: { kind, id: `sample-${kind}` },
    name: 'Sample item',
    description: 'What it does, in a sentence.',
    sharedBy: 'Alex Morgan',
    available: true,
    isDefault: false,
  };
}

function SampleSkeleton({
  label,
  children,
}: {
  readonly label: string;
  readonly children: JSX.Element;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label={label}
      testId="settings-skeleton-form"
      className="w-full"
    >
      {children}
    </Skeleton>
  );
}

export interface ProjectDefaultsSkeletonProps {
  /** Organization projects are on: the page also lists agents and workflows. */
  readonly agentsAndPipelinesEnabled: boolean;
  /** The viewer may change the defaults (owners and admins). */
  readonly canEdit: boolean;
}

/**
 * The page while it loads, card for card as an organization with something
 * shared lays it out: the search row, one card per kind with a sample row,
 * then Shared connections and Recommended connectors for an editor. Card
 * titles show; their contents are bars.
 */
export function ProjectDefaultsSkeleton({
  agentsAndPipelinesEnabled,
  canEdit,
}: ProjectDefaultsSkeletonProps): JSX.Element {
  return (
    <div className="flex flex-col gap-10">
      {!canEdit && <Notice>{PROJECT_DEFAULTS_READ_ONLY_NOTE}</Notice>}
      <div className="flex flex-col gap-4">
        <SampleSkeleton label="Loading project defaults">
          <PageSearchRow>
            <PageSearchField
              aria-label="Search project defaults"
              placeholder="Search project defaults"
              value=""
              onValueChange={noop}
            />
          </PageSearchRow>
        </SampleSkeleton>
        <div className="flex flex-col gap-10">
          {projectDefaultKinds(agentsAndPipelinesEnabled).map((kind) => (
            <ScrollableProjectDefaultsCard
              key={kind}
              title={PROJECT_DEFAULTS_CARD_COPY[kind].title}
              subtitle={PROJECT_DEFAULTS_CARD_COPY[kind].subtitle}
            >
              <SampleSkeleton label="Loading project defaults">
                <ProjectDefaultRowView
                  row={sampleRow(kind)}
                  disabled
                  busy={false}
                  onToggle={noop}
                />
              </SampleSkeleton>
            </ScrollableProjectDefaultsCard>
          ))}
        </div>
      </div>
      {canEdit ? (
        <ScrollableProjectDefaultsCard
          title={PROJECT_DEFAULT_CONNECTORS_TITLE}
          subtitle={PROJECT_DEFAULT_CONNECTORS_SUBTITLE}
        >
          <SampleSkeleton label="Loading connections">
            <EmptyStateRow title={PROJECT_DEFAULT_CONNECTORS_EMPTY} />
          </SampleSkeleton>
        </ScrollableProjectDefaultsCard>
      ) : null}
      <RecommendedConnectorsCardSkeleton canEdit={canEdit} />
    </div>
  );
}
