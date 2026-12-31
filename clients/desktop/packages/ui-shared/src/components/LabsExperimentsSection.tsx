import type { ComponentType, JSX, ReactNode } from 'react';
import { EARLY_ACCESS_EXPERIMENT_ID } from '@canopy/protocol/experiments';

import {
  Activity,
  BarChart4BarsIcon,
  CardStackIcon,
  ExperimentIcon,
  HistoryIcon,
  SidebarIcon,
  type AppIcon,
} from '../icons/AppIcons';
import { ErrorBanner } from '../primitives/StatusBlocks';
import { ToggleSwitch } from '../primitives/ToggleSwitch';
import { SettingsMarkLabel } from './settings/SettingsMarkLabel';

type LabsExperimentMarkId =
  | typeof EARLY_ACCESS_EXPERIMENT_ID
  | 'sidebar'
  | 'activity-card'
  | 'prompt-stash'
  | 'statistics-page'
  | 'audit-trail-page';

const LABS_EXPERIMENT_MARKS: Readonly<Record<LabsExperimentMarkId, AppIcon>> = {
  [EARLY_ACCESS_EXPERIMENT_ID]: ExperimentIcon,
  sidebar: SidebarIcon,
  'activity-card': Activity,
  'prompt-stash': CardStackIcon,
  'statistics-page': BarChart4BarsIcon,
  'audit-trail-page': HistoryIcon,
};

function isLabsExperimentMarkId(id: string): id is LabsExperimentMarkId {
  return Object.prototype.hasOwnProperty.call(LABS_EXPERIMENT_MARKS, id);
}

export function LabsExperimentMark({
  experimentId,
}: {
  readonly experimentId: string;
}): JSX.Element {
  const Mark = isLabsExperimentMarkId(experimentId)
    ? LABS_EXPERIMENT_MARKS[experimentId]
    : ExperimentIcon;
  return <Mark size="md" className="shrink-0" />;
}

export interface LabsExperimentRowView {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly disabledReason?: string;
  readonly group?: 'early-access' | 'pages';
}

export interface LabsExperimentsSectionLayout {
  readonly Section: ComponentType<{
    readonly title?: ReactNode;
    readonly description?: ReactNode;
    readonly headingId?: string;
    readonly dataTestId?: string;
    readonly children?: ReactNode;
  }>;
  readonly Group: ComponentType<{ readonly children?: ReactNode }>;
  readonly Row: ComponentType<{
    readonly label: ReactNode;
    readonly description?: ReactNode;
    readonly control?: ReactNode;
    readonly htmlFor?: string;
    readonly dataTestId?: string;
  }>;
}

export interface LabsExperimentsSectionProps {
  readonly rows: readonly LabsExperimentRowView[];
  readonly error?: string | null;
  readonly errorDetails?: string;
  readonly onToggle: (experimentId: string, enabled: boolean) => void;
  readonly layout: LabsExperimentsSectionLayout;
  readonly trailingRows?: ReactNode;
}

function toggleIdFor(id: string): string {
  return id === EARLY_ACCESS_EXPERIMENT_ID
    ? 'settings-experimental-features-toggle'
    : `settings-labs-experiment-toggle-${id}`;
}

function toggleTestIdFor(id: string): string {
  return id === EARLY_ACCESS_EXPERIMENT_ID
    ? 'experimental-features-toggle'
    : `labs-experiment-toggle-${id}`;
}

export function LabsExperimentsSection({
  rows,
  error,
  errorDetails,
  onToggle,
  layout,
  trailingRows,
}: LabsExperimentsSectionProps): JSX.Element | null {
  const hasTrailingRows =
    trailingRows !== undefined &&
    trailingRows !== null &&
    trailingRows !== false;
  if (rows.length === 0 && !hasTrailingRows) return null;
  const earlyAccessRows = rows.filter((row) => row.group !== 'pages');
  const pageRows = rows.filter((row) => row.group === 'pages');
  return (
    <>
      {earlyAccessRows.length > 0 && (
        <layout.Section
          title="Try new features early"
          headingId="settings-experimental-features-heading"
          dataTestId="settings-experimental-features"
        >
          <ErrorBanner
            errorSource="labs-experiments-section"
            className=""
            error={error}
            details={errorDetails}
          />
          <LabsExperimentRows
            rows={earlyAccessRows}
            onToggle={onToggle}
            layout={layout}
          />
        </layout.Section>
      )}
      {(pageRows.length > 0 || hasTrailingRows) && (
        <layout.Section
          title="Experiments"
          headingId="settings-labs-pages-heading"
          dataTestId="settings-labs-pages"
        >
          {earlyAccessRows.length === 0 && (
            <ErrorBanner
              errorSource="labs-experiments-section"
              className=""
              error={error}
              details={errorDetails}
            />
          )}
          <LabsExperimentRows
            rows={pageRows}
            onToggle={onToggle}
            layout={layout}
            trailingRows={trailingRows}
          />
        </layout.Section>
      )}
    </>
  );
}

function LabsExperimentRows({
  rows,
  onToggle,
  layout: { Group, Row },
  trailingRows,
}: Pick<
  LabsExperimentsSectionProps,
  'rows' | 'onToggle' | 'layout' | 'trailingRows'
>): JSX.Element {
  return (
    <Group>
      {rows.map((row) => {
        const descriptionId = `labs-experiment-description-${row.id}`;
        const disabledReasonId = `labs-experiment-disabled-reason-${row.id}`;
        const description = <span id={descriptionId}>{row.description}</span>;
        return (
          <Row
            key={row.id}
            label={
              <SettingsMarkLabel
                mark={<LabsExperimentMark experimentId={row.id} />}
                title={row.name}
                subtitle={
                  row.disabledReason === undefined ? (
                    description
                  ) : (
                    <>
                      {description}
                      <span
                        id={disabledReasonId}
                        data-testid={disabledReasonId}
                        className="block text-xs text-pretty fg-tertiary"
                      >
                        {row.disabledReason}
                      </span>
                    </>
                  )
                }
              />
            }
            htmlFor={toggleIdFor(row.id)}
            dataTestId={`labs-experiment-row-${row.id}`}
            control={
              <ToggleSwitch
                id={toggleIdFor(row.id)}
                checked={row.checked}
                disabled={row.disabled}
                label={row.name}
                describedBy={
                  row.disabledReason === undefined
                    ? descriptionId
                    : `${descriptionId} ${disabledReasonId}`
                }
                onChange={(next) => onToggle(row.id, next)}
                dataTestId={toggleTestIdFor(row.id)}
              />
            }
          />
        );
      })}
      {trailingRows}
    </Group>
  );
}
