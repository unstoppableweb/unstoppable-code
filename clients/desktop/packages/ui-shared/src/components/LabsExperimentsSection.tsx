import type { ComponentType, JSX, ReactNode } from 'react';
import {
  BOTS_EXPERIMENT_ID,
  EARLY_ACCESS_EXPERIMENT_ID,
  ORCHESTRATOR_PAGE_EXPERIMENT_ID,
} from '@canopy/protocol/experiments';

import {
  Activity,
  AppAdvisorIcon,
  BarChart4BarsIcon,
  Bot,
  CustomizeIcon,
  ExperimentIcon,
  HistoryIcon,
  KanbanIcon,
  LayoutDashboardIcon,
  SidebarIcon,
  SteerIcon,
  type AppIcon,
} from '../icons/AppIcons';
import { ErrorBanner } from '../primitives/StatusBlocks';
import { ToggleSwitch } from '../primitives/ToggleSwitch';
import { SettingsMarkLabel } from './settings/SettingsMarkLabel';

/**
 * The Labs experiments that have a mark of their own. The registry lives in
 * `@canopy/protocol` and desktop-shared, which main and the web server also
 * read, so the marks stay here, in the UI. Add the id here with its mark when
 * the registry gains an experiment; until then it shows the Labs mark.
 */
type LabsExperimentMarkId =
  | typeof EARLY_ACCESS_EXPERIMENT_ID
  | 'sidebar'
  | 'activity-card'
  | typeof ORCHESTRATOR_PAGE_EXPERIMENT_ID
  | typeof BOTS_EXPERIMENT_ID
  | 'overview-page'
  | 'kanban-page'
  | 'statistics-page'
  | 'audit-trail-page'
  | 'customize-discovery'
  | 'steer-by-default';

/**
 * Each experiment's mark. An experiment that brings back a page takes that
 * page's sidebar icon (`sidebar-nav-items.tsx`), so the feature reads the
 * same in Labs as in the sidebar.
 */
const LABS_EXPERIMENT_MARKS: Readonly<Record<LabsExperimentMarkId, AppIcon>> = {
  [EARLY_ACCESS_EXPERIMENT_ID]: ExperimentIcon,
  sidebar: SidebarIcon,
  'activity-card': Activity,
  [ORCHESTRATOR_PAGE_EXPERIMENT_ID]: AppAdvisorIcon,
  [BOTS_EXPERIMENT_ID]: Bot,
  'overview-page': LayoutDashboardIcon,
  'kanban-page': KanbanIcon,
  'statistics-page': BarChart4BarsIcon,
  'audit-trail-page': HistoryIcon,
  'customize-discovery': CustomizeIcon,
  'steer-by-default': SteerIcon,
};

function isLabsExperimentMarkId(id: string): id is LabsExperimentMarkId {
  return Object.prototype.hasOwnProperty.call(LABS_EXPERIMENT_MARKS, id);
}

/**
 * A Labs experiment's mark for the settings mark column: its own, or the
 * Labs mark for an experiment without one.
 */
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

/** One listed experiment, as its host resolved it for display. */
export interface LabsExperimentRowView {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The switch position: effective state, or a pending save's request. */
  readonly checked: boolean;
  /** True while the state is loading or a save for this row is pending. */
  readonly disabled: boolean;
  /** Why the switch is unavailable, shown under the description. */
  readonly disabledReason?: string;
  /**
   * Which section lists the row. `pages` lists experiments that bring back a
   * page hidden by default. Absent means `early-access`.
   */
  readonly group?: 'early-access' | 'pages';
}

/**
 * The host's settings layout kit. The section is pure presentation, so each
 * host supplies the section, the box, and the row it uses for every other
 * setting.
 */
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
  /** Listed experiments; Early access first, then registry order. */
  readonly rows: readonly LabsExperimentRowView[];
  /** The save error to show above the rows, if any. */
  readonly error?: string | null;
  /** The save error's raw reason: copied by `Copy details`, never shown. */
  readonly errorDetails?: string;
  readonly onToggle: (experimentId: string, enabled: boolean) => void;
  readonly layout: LabsExperimentsSectionLayout;
  /**
   * The host's own experiment rows, drawn in its layout kit after the listed
   * experiments in the Experiments box: experiments that are not plain
   * on/off choices of the account, such as a device preference.
   */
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

/**
 * Settings → Labs: one switch per listed Labs experiment, in two
 * sections. "Try new features early" holds Early access and the experiments
 * it gates; "Experiments" holds the page experiments and then the host's own
 * rows. A section renders only when it has rows, and the save error shows
 * above the first one.
 */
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
            // The mark in the settings mark column, the description beside
            // it as the subtitle; the switch is described by its ids.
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
