import { useMemo, useRef, useState, type JSX } from 'react';
import type {
  ExecutionState,
  MaterializedJob,
  JobResult,
} from '@canopy/execution-engine/types/pipeline';
import {
  getPresentJobStatuses,
  presentedJobStatus,
  type JobStatus,
  type JobStatusCount,
} from '@/lib/pipelineDetailsView';
import type { PipelineEditDeepLink } from '@/stores/navigationStore';
import { CostIcon } from '@canopy/ui-shared/components/cost';
import { capitalizeFirstLetter } from '@canopy/ui-shared/lib';
import {
  Surface,
  Button,
  Count,
  ListRow,
  Picker,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerOptionTrailing,
  StatusGlyph,
} from '@canopy/ui-shared/components';
import { pipelineStatusGlyphState } from '../utils';
import { ChevronIcon } from '@canopy/ui-shared/icons';
import { isPipelineDetailsDefinitionSelection } from './pipelineDetailTypes';
import {
  FileIcon as AppCatalogFileIcon,
  BoardIcon as AppCatalogBoardIcon,
  FilterIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export interface PipelineDetailsTarget {
  jobId: string;
  variantJobId?: string;
}

export interface PipelineDetailsCostTarget {
  entry: 'cost';
}

export interface PipelineDetailsDefinitionTarget {
  entry: 'definition';
}

export type PipelineDetailsSelection =
  | PipelineDetailsTarget
  | PipelineDetailsCostTarget
  | PipelineDetailsDefinitionTarget
  | null;

export function PipelineDetailsNav({
  id,
  state,
  jobOrder,
  selected,
  costEntry,
  statusFilter,
  onSelect,
  onStatusFilter,
  onOpenDefinition,
}: {
  id?: string;
  state: ExecutionState;
  jobOrder: string[];
  selected: PipelineDetailsSelection;
  costEntry?: { amount: string };
  statusFilter: JobStatus | 'all';
  onSelect: (target: PipelineDetailsSelection) => void;
  onStatusFilter: (status: JobStatus | 'all') => void;
  onOpenDefinition: (link: PipelineEditDeepLink) => void;
}): JSX.Element {
  const present = getPresentJobStatuses(state);
  const visibleJobs = jobOrder.filter((id) => {
    if (statusFilter === 'all') return true;
    const group = state.job_groups[id];
    return (
      presentedJobStatus(group?.status) === statusFilter ||
      group?.variant_job_ids.some(
        (physicalId) =>
          presentedJobStatus(state.jobs[physicalId]?.status) === statusFilter,
      )
    );
  });
  const openDefinition = (): void => {
    onOpenDefinition({ pipelineId: state.pipeline_id, cwd: state.cwd });
  };
  const costSelected =
    selected !== null && 'entry' in selected && selected.entry === 'cost';
  const definitionSelected = isPipelineDetailsDefinitionSelection(selected);

  return (
    <Surface
      as="nav"
      variant="panel"
      boundary="right"
      id={id}
      aria-label="Jobs"
      className="flex w-64 shrink-0 flex-col overflow-y-auto"
      data-testid="pipeline-details-nav"
    >
      <div className="flex flex-col gap-0.5 px-2 pt-2">
        <ListRow
          focusInset
          selected={selected === null}
          aria-current={selected === null ? 'true' : undefined}
          onClick={(): void => onSelect(null)}
          data-testid="pipeline-details-nav-summary"
          icon={<AppCatalogBoardIcon size="sm" aria-hidden="true" />}
        >
          Summary
        </ListRow>

        {costEntry !== undefined ? (
          <ListRow
            focusInset
            selected={costSelected}
            aria-current={costSelected ? 'true' : undefined}
            onClick={(): void => onSelect({ entry: 'cost' })}
            data-testid="pipeline-job-list-cost"
            icon={<CostIcon size="sm" />}
            trailing={
              <span className="text-2xs fg-secondary">{costEntry.amount}</span>
            }
          >
            Cost
          </ListRow>
        ) : null}

        <ListRow
          focusInset
          selected={definitionSelected}
          aria-current={definitionSelected ? 'true' : undefined}
          onClick={(): void => onSelect({ entry: 'definition' })}
          data-testid="pipeline-job-list-definition"
          icon={<AppCatalogFileIcon size="sm" aria-hidden="true" />}
        >
          Definition used
        </ListRow>
      </div>

      <div className="flex items-center justify-between px-4 pb-1 pt-3 text-2xs fg-secondary">
        <span>All jobs · {visibleJobs.length}</span>
        <PipelineStatusFilter
          present={present}
          value={statusFilter}
          total={jobOrder.length}
          onChange={onStatusFilter}
        />
      </div>

      <div className="flex flex-1 flex-col gap-0.5 px-2 pb-2">
        {visibleJobs.map((jobId) => (
          <PipelineNavJob
            key={jobId}
            jobId={jobId}
            state={state}
            selected={selected}
            statusFilter={statusFilter}
            onSelect={onSelect}
          />
        ))}
      </div>

      <Surface variant="section" boundary="top">
        <div className="px-4 py-2 text-s">
          <Button
            variant="link"
            onClick={openDefinition}
            data-testid="pipeline-details-open-definition"
          >
            Open current definition ↗
          </Button>
        </div>
      </Surface>
    </Surface>
  );
}

function PipelineNavJob({
  jobId,
  state,
  selected,
  statusFilter,
  onSelect,
}: {
  jobId: string;
  state: ExecutionState;
  selected: PipelineDetailsSelection;
  statusFilter: JobStatus | 'all';
  onSelect: (target: PipelineDetailsSelection) => void;
}): JSX.Element {
  const group = state.job_groups[jobId];
  const jobDef = state.pipeline_snapshot.jobs[jobId];
  const isMatrix = group?.kind === 'matrix';
  const children = (group?.variant_job_ids ?? []).map((physicalJobId) => ({
    id: physicalJobId,
    definition: state.job_definitions[physicalJobId],
    result: state.jobs[physicalJobId],
  }));
  const name = jobDef?.name ?? jobId;
  const selectedJob =
    selected !== null && 'jobId' in selected ? selected : null;
  const selectedInJob = selectedJob?.jobId === jobId;
  const parentActive = selectedInJob && selectedJob?.variantJobId === undefined;

  const filteredChildren = useMemo(
    () =>
      statusFilter === 'all'
        ? children
        : children.filter(
            (child) =>
              presentedJobStatus(child.result?.status) === statusFilter,
          ),
    [children, statusFilter],
  );
  const filterRevealsChildren =
    statusFilter !== 'all' &&
    presentedJobStatus(group?.status) !== statusFilter &&
    filteredChildren.length > 0;

  const [userExpanded, setUserExpanded] = useState(false);
  const expanded =
    isMatrix &&
    (userExpanded ||
      filterRevealsChildren ||
      (selectedInJob && selectedJob?.variantJobId !== undefined));

  return (
    <div>
      <div className="flex items-center gap-0.5">
        {isMatrix && (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            onClick={(): void => setUserExpanded((value) => !value)}
            aria-expanded={expanded}
            aria-label={expanded ? 'Collapse variants' : 'Expand variants'}
            data-testid={`pipeline-details-nav-job-toggle-${jobId}`}
          >
            <ChevronIcon open={expanded} />
          </Button>
        )}
        <ListRow
          focusInset
          onClick={(): void => onSelect({ jobId })}
          selected={parentActive}
          aria-current={parentActive ? 'true' : undefined}
          data-testid={`pipeline-details-nav-job-${jobId}`}
          icon={
            <StatusGlyph
              state={pipelineStatusGlyphState(group?.status ?? 'pending')}
              size={12}
            />
          }
          trailing={
            isMatrix ? (
              <span
                className="text-2xs"
                data-testid={`pipeline-details-nav-job-child-count-${jobId}`}
              >
                <Count value={children.length} /> variants
              </span>
            ) : undefined
          }
        >
          {name}
        </ListRow>
      </div>
      {expanded && (
        <Surface
          as="ul"
          variant="section"
          boundary="left"
          padding="navigation-inset"
          className="overflow-y-auto"
          extent="workflow-navigation"
          data-testid={`pipeline-details-nav-children-${jobId}`}
        >
          {filteredChildren.map((child) => (
            <li key={child.id}>
              <PipelineNavMatrixVariant
                jobId={jobId}
                child={child}
                active={selectedInJob && selectedJob?.variantJobId === child.id}
                onSelect={onSelect}
              />
            </li>
          ))}
        </Surface>
      )}
    </div>
  );
}

function PipelineNavMatrixVariant({
  jobId,
  child,
  active,
  onSelect,
}: {
  jobId: string;
  child: {
    id: string;
    definition: MaterializedJob;
    result: JobResult;
  };
  active: boolean;
  onSelect: (target: PipelineDetailsSelection) => void;
}): JSX.Element {
  return (
    <ListRow
      size="sm"
      focusInset
      onClick={(): void => onSelect({ jobId, variantJobId: child.id })}
      selected={active}
      aria-current={active ? 'true' : undefined}
      data-testid={`pipeline-details-nav-child-${jobId}-${child.id}`}
      icon={
        <StatusGlyph
          state={pipelineStatusGlyphState(child.result?.status ?? 'pending')}
          size={12}
        />
      }
      description={
        <span className="text-3xs">
          {JSON.stringify(child.definition?.matrix?.values ?? {})}
        </span>
      }
    >
      <span className="text-2xs">{child.definition?.name ?? child.id}</span>
    </ListRow>
  );
}

function PipelineStatusFilter({
  present,
  value,
  total,
  onChange,
}: {
  present: JobStatusCount[];
  value: JobStatus | 'all';
  total: number;
  onChange: (status: JobStatus | 'all') => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const active = value !== 'all';
  const options: ReadonlyArray<{
    readonly status: JobStatus | 'all';
    readonly label: string;
    readonly count: number;
  }> = [
    { status: 'all', label: 'All', count: total },
    ...present.map(({ status, count }) => ({
      status,
      label: capitalizeFirstLetter(status),
      count,
    })),
  ];

  return (
    <div
      className="relative"
      onKeyDown={(event): void => {
        if (event.key !== 'Escape' || !open || event.defaultPrevented) return;
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }}
    >
      <Button
        ref={buttonRef}
        variant={active ? 'secondary' : 'ghost'}
        size="sm"
        iconOnly
        onClick={(): void => setOpen((v) => !v)}
        data-testid="pipeline-details-filter-button"
        data-active={active ? 'true' : 'false'}
        aria-label="Filter by status"
        aria-expanded={open}
        aria-haspopup="true"
      >
        <FilterIcon
          size="sm"
          fill={active ? 'currentColor' : 'none'}
          aria-hidden="true"
        />
      </Button>
      <Picker
        open={open}
        onOpenChange={setOpen}
        anchorRef={buttonRef}
        placement="bottom-right"
        gap={4}
        interaction="menu"
        aria-label="Filter by status"
        data-testid="pipeline-details-filter-popover"
      >
        {options.map((option) => {
          const selected = option.status === value;
          return (
            <PickerOption
              key={option.status}
              role="menuitemradio"
              aria-checked={selected}
              selected={selected}
              onClick={(): void => {
                onChange(option.status);
                setOpen(false);
              }}
            >
              <PickerOptionContent>
                <PickerOptionLabel>{option.label}</PickerOptionLabel>
              </PickerOptionContent>
              <PickerOptionTrailing tone="tertiary">
                {option.count}
              </PickerOptionTrailing>
              <PickerOptionCheck selected={selected} reserveSpace />
            </PickerOption>
          );
        })}
      </Picker>
    </div>
  );
}
