'use client';

import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { ORCHESTRATOR_LABEL, orchestratorDisplayName } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  Badge,
  BotGlyph,
  Button,
  Checkbox,
  Count,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  DisclosureChevron,
  EmptyState,
  PageSearchControls,
  PageSearchFilters,
  PageSearchRow,
  SearchEmptyState,
  Skeleton,
  SortDropdown,
  StatusLabel,
  TableActionButton,
  TableActionsCell,
  WorkflowLastRunText,
  pageFilter,
  useBotIdentity,
} from '@canopy/ui-shared/components';
import {
  AppAdvisorIcon,
  ChatIcon,
  ChevronRightMediumIcon,
  GlobeIcon,
  FolderIcon,
  CircleCheckIcon,
  CognitionIcon,
  FilterIcon,
  InfoIcon,
  InputIcon,
  ListChecks,
  MessageIcon,
  PersonIcon,
  PipelineIcon,
  PlansIcon,
  PlayIcon,
  ScheduleIcon,
  TaskIcon,
  TerminalIcon,
  TimeslotIcon,
  WarningIcon,
  WorkflowIcon,
  WorktreeIcon,
  type AppIconProps,
  type IconSize,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { useOrchestratorName } from '../orchestrator/OrchestratorName';
import {
  resolveSelectionClick,
  shiftMouseDownSuppressesTextSelection,
} from '@canopy/ui-shared/lib/sidebar-row-selection-gestures';
import {
  WORKFLOW_LIBRARY_GATE_TEXT,
  WORKFLOW_LIBRARY_GROUP_LABELS,
  WORKFLOW_LIBRARY_GROUP_REVEAL_STEP,
  WORKFLOW_LIBRARY_UNNAMED_BOT_LABEL,
  WORKFLOW_LIBRARY_MAKER_FILTERS,
  WORKFLOW_LIBRARY_MAKER_LABELS,
  WORKFLOW_LIBRARY_NO_WORKTREE_SCOPE,
  WORKFLOW_LIBRARY_SORTS,
  WORKFLOW_LIBRARY_SORT_LABELS,
  WORKFLOW_LIBRARY_SOURCES,
  WORKFLOW_LIBRARY_SOURCE_LABELS,
  WORKFLOW_LIBRARY_STATUS_FILTERS,
  WORKFLOW_LIBRARY_STATUS_LABELS,
  WORKFLOW_NO_PROJECT,
  WORKFLOW_STEP_LABELS,
  WORKFLOW_TRIGGER_LABELS,
  describeClearLibraryFilters,
  describeLibraryRowDetail,
  describeNoLibraryMatches,
  describeOtherWorktreePipelines,
  groupLibraryRows,
  libraryGroupRowLimit,
  truncateStepChain,
  workflowLibraryFiltersActive,
  type WorkflowLibraryAction,
  type WorkflowLibraryDetailFragment,
  type WorkflowLibraryFacetCounts,
  type WorkflowLibraryFilters,
  type WorkflowLibraryGroup,
  type WorkflowLibraryMaker,
  type WorkflowLibraryMakerFilter,
  type WorkflowLibraryProjectScope,
  type WorkflowLibraryRow,
  type WorkflowLibrarySort,
  type WorkflowLibrarySource,
  type WorkflowLibraryStatusFilter,
  type WorkflowStepGlyph,
  type WorkflowTriggerKind,
} from './workflow-library-model';
import { formatNextRun } from './workflow-time';
import { SCHEDULE_FAILING_BADGE_LABEL } from './schedule-failure-notices';
import type { WorkflowsLibrarySelection } from './workflows-library-selection';
import { WorkflowsSearchField } from './workflows-controls';
import {
  WorkflowsRowActionsMenu,
  WorkflowsRowSwitch,
} from './workflows-row-controls';

type Glyph = ComponentType<AppIconProps>;

const TRIGGER_GLYPHS: Readonly<Record<WorkflowTriggerKind, Glyph>> = {
  schedule: ScheduleIcon,
  once: TimeslotIcon,
  manual: PlayIcon,
  'plan-approved': PlansIcon,
  'task-ready': TaskIcon,
  workflow: WorkflowIcon,
};

const STEP_GLYPHS: Readonly<Record<WorkflowStepGlyph, Glyph>> = {
  gate: FilterIcon,
  advisor: AppAdvisorIcon,
  chat: ChatIcon,
  message: MessageIcon,
  agent: CognitionIcon,
  script: TerminalIcon,
  input: InputIcon,
  pipeline: PipelineIcon,
  step: PipelineIcon,
};

function TriggerGlyph({
  trigger,
  size = 'sm',
}: {
  readonly trigger: WorkflowTriggerKind;
  readonly size?: IconSize;
}): JSX.Element {
  const Icon = TRIGGER_GLYPHS[trigger];
  return <Icon size={size} aria-hidden="true" />;
}

function useBotName(botId: string | undefined): string | undefined {
  const identity = useBotIdentity(botId);
  return botId === APP_ADVISOR_BOT_ID
    ? orchestratorDisplayName(identity?.name)
    : identity?.name;
}

function BotNameText({ name }: { readonly name: string }): JSX.Element {
  return name === ORCHESTRATOR_LABEL ? (
    <>{name}</>
  ) : (
    <span className={REPLAY_MASK_CLASS}>{name}</span>
  );
}

function AskBotSummary({ botId }: { readonly botId: string }): JSX.Element {
  const name = useBotName(botId);
  if (name === undefined) return <>Ask a Bot</>;
  return (
    <>
      Ask <BotNameText name={name} />
    </>
  );
}

export interface WorkflowStepChainProps {
  readonly trigger: WorkflowTriggerKind;
  readonly steps: readonly WorkflowStepGlyph[];
  readonly askBotId?: string;
}

function AskBotStep({ botId }: { readonly botId: string }): JSX.Element {
  const identity = useBotIdentity(botId);
  const name = useBotName(botId);
  return (
    <span
      className={`flex ${REPLAY_MASK_CLASS}`}
      title={`Ask ${name ?? 'a Bot'}`}
      data-step="advisor"
      data-step-bot={identity ? botId : undefined}
    >
      {identity ? (
        <BotGlyph value={identity.glyph} botId={identity.botId} size="xs" />
      ) : (
        <AppAdvisorIcon size="sm" aria-hidden="true" />
      )}
    </span>
  );
}

export function WorkflowStepChain({
  trigger,
  steps,
  askBotId,
}: WorkflowStepChainProps): JSX.Element {
  const { shown, more } = truncateStepChain(steps);
  return (
    <span
      className="flex shrink-0 items-center gap-1 fg-tertiary"
      data-testid="workflows-step-chain"
      aria-hidden="true"
    >
      <span
        className="flex fg-secondary"
        title={WORKFLOW_TRIGGER_LABELS[trigger]}
      >
        <TriggerGlyph trigger={trigger} />
      </span>
      {shown.length > 0 ? (
        <ChevronRightMediumIcon
          size="sm"
          aria-hidden="true"
          className="fg-quaternary"
        />
      ) : null}
      {shown.map((step, index) => {
        if (step === 'advisor')
          return (
            <AskBotStep
              key={`${step}-${String(index)}`}
              botId={askBotId ?? APP_ADVISOR_BOT_ID}
            />
          );
        const Icon = STEP_GLYPHS[step];
        return (
          <span
            key={`${step}-${String(index)}`}
            className="flex"
            title={WORKFLOW_STEP_LABELS[step]}
            data-step={step}
          >
            <Icon size="sm" aria-hidden="true" />
          </span>
        );
      })}
      {more > 0 ? (
        <span
          className="text-2xs tabular-nums fg-tertiary"
          data-testid="workflows-step-chain-more"
        >
          +{more}
        </span>
      ) : null}
    </span>
  );
}

export interface WorkflowsLibraryTableProps {
  readonly rows: readonly WorkflowLibraryRow[];
  readonly now: number;
  readonly locale?: string;
  readonly onOpen: (row: WorkflowLibraryRow) => void;
  readonly onAction: (
    row: WorkflowLibraryRow,
    action: WorkflowLibraryAction,
  ) => void;
  readonly busyKeys?: ReadonlySet<string>;
  readonly highlightKey?: string | null;
  readonly compact?: boolean;
  readonly collapsedGroups?: ReadonlySet<string>;
  readonly onCollapsedGroupsChange?: (groups: ReadonlySet<string>) => void;
  readonly showAll?: boolean;
  readonly selection?: WorkflowsLibrarySelection;
}

const NO_GROUPS: ReadonlySet<string> = new Set();

export function WorkflowsLibraryTable({
  rows,
  now,
  locale,
  onOpen,
  onAction,
  busyKeys,
  highlightKey,
  compact = false,
  collapsedGroups,
  onCollapsedGroupsChange,
  showAll: searching = false,
  selection,
}: WorkflowsLibraryTableProps): JSX.Element {
  const showAll = searching || selection?.mode === true;
  const groups = useMemo(() => groupLibraryRows(rows), [rows]);
  const lone = groups.length <= 1;
  const limit = libraryGroupRowLimit(groups.length);
  const [ownCollapsed, setOwnCollapsed] =
    useState<ReadonlySet<string>>(NO_GROUPS);
  const collapsed = collapsedGroups ?? ownCollapsed;
  const setCollapsed = onCollapsedGroupsChange ?? setOwnCollapsed;
  const [shown, setShown] = useState<Readonly<Record<string, number>>>({});

  let revealGroupKey: string | undefined;
  let revealIndex = -1;
  if (highlightKey) {
    for (const { group, rows: groupRows } of groups) {
      const index = groupRows.findIndex((row) => row.key === highlightKey);
      if (index >= 0) {
        revealGroupKey = group.key;
        revealIndex = index;
        break;
      }
    }
  }
  const revealedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!highlightKey || revealGroupKey === undefined) {
      if (!highlightKey) revealedRef.current = null;
      return;
    }
    if (revealedRef.current === highlightKey) return;
    revealedRef.current = highlightKey;
    if (collapsed.has(revealGroupKey)) {
      const next = new Set(collapsed);
      next.delete(revealGroupKey);
      setCollapsed(next);
    }
    setShown((current) =>
      (current[revealGroupKey] ?? limit) > revealIndex
        ? current
        : { ...current, [revealGroupKey]: revealIndex + 1 },
    );
  }, [
    collapsed,
    highlightKey,
    limit,
    revealGroupKey,
    revealIndex,
    setCollapsed,
  ]);

  const visibleByGroup = groups.map(({ group, rows: groupRows }) => {
    const open = showAll || lone || !collapsed.has(group.key);
    const count = showAll
      ? groupRows.length
      : Math.min(groupRows.length, shown[group.key] ?? limit);
    const visible = open ? groupRows.slice(0, count) : [];
    return {
      group,
      groupRows,
      open,
      count,
      visible,
      more: open ? groupRows.length - visible.length : 0,
    };
  });
  const renderedRows = visibleByGroup.flatMap(({ visible }) => visible);
  const reportRows = selection?.reportRows;
  useEffect(() => {
    reportRows?.(renderedRows);
  });
  useEffect(() => (): void => reportRows?.([]), [reportRows]);

  const table = (
    <DataTableFrame
      layout="fixed"
      caption="Workflows"
      testId="workflows-library-table"
    >
      <WorkflowsLibraryTableHead compact={compact} />
      {visibleByGroup.map(
        ({ group, groupRows, open, count, visible, more }) => {
          return (
            <DataTableBody key={group.key}>
              {lone ? null : (
                <WorkflowsLibraryGroupRow
                  group={group}
                  count={groupRows.length}
                  expanded={open}
                  disabled={showAll}
                  onToggle={(): void => {
                    const next = new Set(collapsed);
                    if (next.has(group.key)) next.delete(group.key);
                    else next.add(group.key);
                    setCollapsed(next);
                  }}
                />
              )}
              {visible.map((row) => (
                <WorkflowsLibraryTableRow
                  key={row.key}
                  row={row}
                  group={group}
                  now={now}
                  locale={locale}
                  compact={compact}
                  busy={busyKeys?.has(row.key) === true}
                  highlighted={highlightKey === row.key}
                  onOpen={onOpen}
                  onAction={onAction}
                  selection={selection}
                />
              ))}
              {more > 0 ? (
                <DataTableRow data-testid="workflows-library-show-more">
                  <DataTableCell colSpan={5}>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={(): void =>
                        setShown((current) => ({
                          ...current,
                          [group.key]:
                            count + WORKFLOW_LIBRARY_GROUP_REVEAL_STEP,
                        }))
                      }
                    >
                      <span className="tabular-nums">
                        {`Show ${String(Math.min(more, WORKFLOW_LIBRARY_GROUP_REVEAL_STEP))} more`}
                      </span>
                    </Button>
                  </DataTableCell>
                </DataTableRow>
              ) : null}
            </DataTableBody>
          );
        },
      )}
    </DataTableFrame>
  );
  if (selection === undefined) return table;
  return <div data-workflows-library-selection-keeper="">{table}</div>;
}

function useLibraryGroupLabel(group: WorkflowLibraryGroup): string {
  const botName = useBotName(group.kind === 'bot' ? group.botId : undefined);
  if (group.kind === 'bot')
    return group.name ?? botName ?? WORKFLOW_LIBRARY_UNNAMED_BOT_LABEL;
  if (group.kind === 'project') return group.name;
  return WORKFLOW_LIBRARY_GROUP_LABELS[group.kind];
}

function LibraryGroupGlyph({
  group,
}: {
  readonly group: WorkflowLibraryGroup;
}): JSX.Element | null {
  const identity = useBotIdentity(
    group.kind === 'bot' ? group.botId : undefined,
  );
  if (group.kind === 'project')
    return (
      <FolderIcon
        size="sm"
        aria-hidden="true"
        className="shrink-0 fg-tertiary"
      />
    );
  if (group.kind !== 'bot') return null;
  return identity ? (
    <BotGlyph value={identity.glyph} botId={identity.botId} size="xs" />
  ) : (
    <AppAdvisorIcon
      size="sm"
      aria-hidden="true"
      className="shrink-0 fg-tertiary"
    />
  );
}

export function WorkflowLibraryGroupTitle({
  group,
}: {
  readonly group: WorkflowLibraryGroup;
}): JSX.Element {
  const label = useLibraryGroupLabel(group);
  const masked =
    group.kind === 'project' ||
    (group.kind === 'bot' && label !== ORCHESTRATOR_LABEL);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <LibraryGroupGlyph group={group} />
      <span
        className={`truncate font-medium fg-primary ${masked ? REPLAY_MASK_CLASS : ''}`}
        data-testid="workflows-library-group-label"
      >
        {label}
      </span>
    </span>
  );
}

function WorkflowsLibraryGroupRow({
  group,
  count,
  expanded,
  disabled = false,
  onToggle,
}: {
  readonly group: WorkflowLibraryGroup;
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
}): JSX.Element {
  const label = useLibraryGroupLabel(group);
  return (
    <DataTableRow
      data-testid="workflows-library-group"
      data-group-key={group.key}
      data-group-kind={group.kind}
    >
      <DataTableCell colSpan={5} rowHeader tone="primary">
        <span className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-expanded={expanded}
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
            disabled={disabled}
            data-testid="workflows-library-group-toggle"
            onClick={onToggle}
          >
            <DisclosureChevron
              direction={expanded ? 'down' : 'right'}
              size="sm"
              animated
            />
          </Button>
          <WorkflowLibraryGroupTitle group={group} />
          <Count value={count} />
        </span>
      </DataTableCell>
    </DataTableRow>
  );
}

const MAKER_LINES = {
  made: { label: 'Made by', testId: 'workflows-library-made-by' },
  changed: { label: 'Changed by', testId: 'workflows-library-changed-by' },
  added: { label: 'Added by', testId: 'workflows-library-added-by' },
} as const;

function WorkflowMakerText({
  maker,
  line,
}: {
  readonly maker: WorkflowLibraryMaker;
  readonly line: 'made' | 'changed' | 'added';
}): JSX.Element {
  const listedName = useBotName(maker.kind === 'bot' ? maker.botId : undefined);
  const botName =
    maker.kind !== 'bot'
      ? undefined
      : maker.botId === APP_ADVISOR_BOT_ID
        ? listedName
        : (maker.name ?? listedName);
  let who: ReactNode;
  if (maker.kind === 'you') who = 'you';
  else if (maker.kind === 'bot')
    who = botName === undefined ? 'a Bot' : <BotNameText name={botName} />;
  else if (maker.projectName === undefined) who = 'an agent';
  else
    who = (
      <>
        an agent in{' '}
        <span className={REPLAY_MASK_CLASS}>{maker.projectName}</span>
      </>
    );
  return (
    <span data-testid={MAKER_LINES[line].testId}>
      {MAKER_LINES[line].label} {who}
    </span>
  );
}

function LibraryDetailFragmentText({
  fragment,
}: {
  readonly fragment: WorkflowLibraryDetailFragment;
}): JSX.Element {
  switch (fragment.kind) {
    case 'ask':
      return (
        <span data-testid="workflows-library-summary">
          <AskBotSummary botId={fragment.botId} />
        </span>
      );
    case 'runs':
      return (
        <span data-testid="workflows-library-summary">
          Runs <span className={REPLAY_MASK_CLASS}>{fragment.workflow}</span>
        </span>
      );
    case 'summary':
    case 'description':
      return (
        <span
          className={REPLAY_MASK_CLASS}
          data-testid="workflows-library-summary"
        >
          {fragment.text}
        </span>
      );
    case 'gate':
      return <span>{WORKFLOW_LIBRARY_GATE_TEXT}</span>;
    case 'source':
      return (
        <span data-testid="workflows-library-source">
          <span className={fragment.isPerson ? REPLAY_MASK_CLASS : ''}>
            {fragment.label}
          </span>
          {fragment.detail ? (
            <>
              {' · '}
              <span className={REPLAY_MASK_CLASS}>{fragment.detail}</span>
            </>
          ) : null}
        </span>
      );
    case 'maker':
      return <WorkflowMakerText maker={fragment.maker} line={fragment.line} />;
  }
}

function WorkflowsLibraryDetailLine({
  fragments,
}: {
  readonly fragments: readonly WorkflowLibraryDetailFragment[];
}): JSX.Element | null {
  if (fragments.length === 0) return null;
  return (
    <span
      className="line-clamp-2 text-pretty text-xs fg-tertiary"
      data-testid="workflows-library-detail"
    >
      {fragments.map((fragment, index) => (
        <Fragment key={`${fragment.kind}-${String(index)}`}>
          {index > 0 ? ' · ' : null}
          <LibraryDetailFragmentText fragment={fragment} />
        </Fragment>
      ))}
    </span>
  );
}

function WorkflowsLibraryTableHead({
  compact,
}: {
  readonly compact: boolean;
}): JSX.Element {
  return (
    <DataTableHead>
      <DataTableHeaderCell minWidth="16rem">Workflow</DataTableHeaderCell>
      <DataTableHeaderCell width="12.5rem" showFrom="sm">
        Trigger
      </DataTableHeaderCell>
      <DataTableHeaderCell width="12rem" showFrom="md">
        Last run
      </DataTableHeaderCell>
      {compact ? null : (
        <DataTableHeaderCell width="11rem">Next run</DataTableHeaderCell>
      )}
      <DataTableHeaderCell width="8rem" align="right" labelHidden>
        On or off, and actions
      </DataTableHeaderCell>
    </DataTableHead>
  );
}

export interface WorkflowsLibraryTableSkeletonProps {
  readonly rows?: number;
  readonly compact?: boolean;
}

const SAMPLE_NOW = Date.UTC(2026, 0, 1, 12);
const SAMPLE_HOUR_MS = 3_600_000;

interface SampleWorkflow {
  readonly key: string;
  readonly name: string;
  readonly summary: string;
  readonly triggerText: string;
  readonly lastRunHoursAgo: number;
  readonly nextRunInHours: number;
}

function sampleWorkflowRow(sample: SampleWorkflow): WorkflowLibraryRow {
  return {
    key: sample.key,
    kind: 'automation',
    name: sample.name,
    triggers: ['schedule'],
    triggerText: sample.triggerText,
    steps: ['agent'],
    summary: sample.summary,
    source: 'built-in',
    sourceLabel: 'Built-in',
    lastRun: {
      state: 'success',
      at: SAMPLE_NOW - sample.lastRunHoursAgo * SAMPLE_HOUR_MS,
    },
    nextRunAt: SAMPLE_NOW + sample.nextRunInHours * SAMPLE_HOUR_MS,
    enabled: true,
    actions: ['toggle', 'run', 'edit'],
  };
}

const SAMPLE_WORKFLOW_VALUES: readonly SampleWorkflow[] = [
  {
    key: 'sample-review',
    name: 'Review pull requests',
    summary: 'Start chat',
    triggerText: 'Every weekday at 9:00 AM',
    lastRunHoursAgo: 2,
    nextRunInHours: 20,
  },
  {
    key: 'sample-digest',
    name: 'Morning digest',
    summary: 'Start chat',
    triggerText: 'Every day at 8:00 AM',
    lastRunHoursAgo: 20,
    nextRunInHours: 21,
  },
  {
    key: 'sample-release',
    name: 'Release notes',
    summary: '4 steps',
    triggerText: 'Every Monday at 9:00 AM',
    lastRunHoursAgo: 48,
    nextRunInHours: 70,
  },
  {
    key: 'sample-triage',
    name: 'Triage new issues',
    summary: 'Start chat',
    triggerText: 'Every hour at :45',
    lastRunHoursAgo: 1,
    nextRunInHours: 1,
  },
  {
    key: 'sample-tests',
    name: 'Fix failing tests',
    summary: '2 steps',
    triggerText: 'Every 6 hours at :15',
    lastRunHoursAgo: 6,
    nextRunInHours: 2,
  },
];

const SAMPLE_WORKFLOWS: readonly WorkflowLibraryRow[] =
  SAMPLE_WORKFLOW_VALUES.map(sampleWorkflowRow);

const noop = (): void => undefined;

export function WorkflowsLibraryTableSkeleton({
  rows = SAMPLE_WORKFLOWS.length,
  compact = false,
}: WorkflowsLibraryTableSkeletonProps): JSX.Element {
  const shown = SAMPLE_WORKFLOWS.slice(
    0,
    Math.max(1, Math.min(SAMPLE_WORKFLOWS.length, Math.floor(rows))),
  );
  return (
    <Skeleton
      loading
      label="Loading workflows"
      testId="workflows-library-skeleton"
    >
      <WorkflowsLibraryTable
        rows={shown}
        now={SAMPLE_NOW}
        locale="en-US"
        onOpen={noop}
        onAction={noop}
        compact={compact}
      />
    </Skeleton>
  );
}

interface WorkflowsLibraryTableRowProps {
  readonly row: WorkflowLibraryRow;
  readonly group: WorkflowLibraryGroup;
  readonly now: number;
  readonly locale?: string;
  readonly compact: boolean;
  readonly busy: boolean;
  readonly highlighted: boolean;
  readonly onOpen: (row: WorkflowLibraryRow) => void;
  readonly onAction: (
    row: WorkflowLibraryRow,
    action: WorkflowLibraryAction,
  ) => void;
  readonly selection?: WorkflowsLibrarySelection;
}

function WorkflowsLibraryTableRow({
  row,
  group,
  now,
  locale,
  compact,
  busy,
  highlighted,
  onOpen,
  onAction,
  selection,
}: WorkflowsLibraryTableRowProps): JSX.Element {
  const selectable = selection?.isSelectable(row) === true;
  const checked = selection?.isSelected(row.key) === true;
  const selecting = selection?.mode === true;
  const unpickableReason =
    selecting && !selectable ? selection?.unselectableReason(row) : undefined;
  const unpickableReasonId = useId();
  const off = row.enabled === false;
  const nextRun =
    row.nextRunAt !== undefined && !off
      ? formatNextRun(row.nextRunAt, now, locale)
      : undefined;
  const waiting = off ? undefined : row.waitingLabel;
  const canRun = row.actions.includes('run');
  const showRun = canRun || row.runUnavailableLabel !== undefined;
  const fragments = describeLibraryRowDetail(row, group);
  return (
    <DataTableRow
      data-testid="workflows-library-row"
      data-row-key={row.key}
      data-row-kind={row.kind}
      data-highlighted={highlighted ? 'true' : undefined}
      selected={highlighted}
      checked={checked}
      onMouseDown={(event): void => {
        if (shiftMouseDownSuppressesTextSelection(event, selectable))
          event.preventDefault();
      }}
      onActivate={(event): void => {
        if (selection === undefined) {
          onOpen(row);
          return;
        }
        if (selecting) {
          if (!selectable) return;
          if (event.shiftKey) selection.selectRange(row.key);
          else selection.toggle(row.key);
          return;
        }
        switch (
          resolveSelectionClick(event, {
            selectable,
            active: selection.count > 0,
          })
        ) {
          case 'toggle':
            selection.toggle(row.key);
            return;
          case 'range':
            selection.selectRange(row.key);
            return;
          case 'open-and-clear':
            if (selectable) selection.anchor(row.key);
            else selection.exit();
            onOpen(row);
            return;
          case 'open':
            if (selectable) selection.anchor(row.key);
            onOpen(row);
            return;
        }
      }}
    >
      <DataTableCell tone={off ? 'tertiary' : 'primary'} overflow="wrap">
        <div className="flex min-w-0 items-start gap-3">
          {selecting ? (
            <span className={`flex pt-0.5 ${REPLAY_MASK_CLASS}`}>
              <Checkbox
                checked={checked}
                disabled={!selectable}
                aria-label={`Select ${row.name}`}
                aria-describedby={
                  unpickableReason === undefined
                    ? undefined
                    : unpickableReasonId
                }
                data-testid="workflows-library-row-checkbox"
                onChange={(): void => selection?.toggle(row.key)}
              />
            </span>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span
                className={`min-w-0 ${off ? 'fg-tertiary' : 'fg-primary'} ${REPLAY_MASK_CLASS}`}
                data-testid="workflows-library-name"
              >
                {row.name}
              </span>
              {row.failing ? (
                <Badge
                  tone="danger"
                  className="shrink-0"
                  data-testid="workflows-library-failing"
                >
                  {SCHEDULE_FAILING_BADGE_LABEL}
                </Badge>
              ) : null}
            </span>
            {unpickableReason === undefined ? null : (
              <span
                id={unpickableReasonId}
                className="text-xs fg-secondary"
                data-testid="workflows-library-unselectable-reason"
              >
                {unpickableReason}
              </span>
            )}
            <WorkflowsLibraryDetailLine fragments={fragments} />
            <span
              className="truncate text-xs fg-tertiary sm:hidden"
              data-testid="workflows-library-trigger-folded"
            >
              {row.triggerText}
            </span>
            {row.attention ? (
              <span
                className="inline-flex min-w-0 items-center gap-1 text-xs fg-warning"
                data-testid="workflows-library-attention"
              >
                <WarningIcon
                  size="sm"
                  aria-hidden="true"
                  className="shrink-0"
                />
                <span className="truncate">{row.attention}</span>
              </span>
            ) : null}
          </div>
        </div>
      </DataTableCell>
      <DataTableCell showFrom="sm">
        <div className="flex min-w-0 flex-col gap-1">
          <span
            className="truncate fg-secondary"
            data-testid="workflows-library-trigger"
          >
            {row.triggerText}
          </span>
          {compact && waiting ? (
            row.waitingTone === 'attention' ? (
              <span
                className="truncate text-xs"
                data-testid="workflows-library-waiting"
              >
                <StatusLabel tone="attention">{waiting}</StatusLabel>
              </span>
            ) : (
              <span
                className="truncate text-xs fg-tertiary"
                data-testid="workflows-library-waiting"
              >
                {waiting}
              </span>
            )
          ) : compact && nextRun ? (
            <span className="truncate text-xs tabular-nums fg-tertiary">
              Next: {nextRun}
            </span>
          ) : null}
        </div>
      </DataTableCell>
      <DataTableCell data-testid="workflows-library-last-run" showFrom="md">
        <WorkflowLastRunText lastRun={row.lastRun} />
      </DataTableCell>
      {compact ? null : (
        <DataTableCell
          overflow="truncate"
          title={waiting}
          data-testid="workflows-library-next-run"
        >
          {waiting && row.waitingTone === 'attention' ? (
            <StatusLabel
              tone="attention"
              data-testid="workflows-library-waiting"
            >
              {waiting}
            </StatusLabel>
          ) : waiting ? (
            <span data-testid="workflows-library-waiting">{waiting}</span>
          ) : (
            <span className="tabular-nums">
              {nextRun ?? <span className="fg-quaternary">—</span>}
            </span>
          )}
        </DataTableCell>
      )}
      <DataTableCell align="right">
        <WorkflowsLibraryRowControls selecting={selecting}>
          <span className="flex items-center gap-2">
            {row.installable ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={row.installing === true || busy}
                aria-busy={row.installing === true}
                data-testid="workflows-library-add"
                onClick={(): void => onAction(row, 'add')}
              >
                Add
              </Button>
            ) : (
              <>
                {row.enabled !== undefined && row.actions.includes('toggle') ? (
                  <WorkflowsRowSwitch
                    name={row.name}
                    enabled={row.enabled}
                    disabled={busy}
                    testId="workflows-library-toggle"
                    onToggle={(): void => onAction(row, 'toggle')}
                  />
                ) : row.scheduleCounts ? (
                  <span
                    className="shrink-0 whitespace-nowrap text-xs fg-secondary"
                    data-testid="workflows-library-schedule-counts"
                  >
                    {`${String(row.scheduleCounts.on)} of ${String(row.scheduleCounts.total)} on`}
                  </span>
                ) : (
                  <span className="w-8 shrink-0" aria-hidden="true" />
                )}
                {showRun ? (
                  <TableActionButton
                    label={
                      canRun
                        ? `Run ${row.name}`
                        : (row.runUnavailableLabel ?? `Run ${row.name}`)
                    }
                    disabled={!canRun || busy}
                    testId="workflows-library-run"
                    onClick={(): void => onAction(row, 'run')}
                  >
                    <PlayIcon size="sm" aria-hidden="true" />
                  </TableActionButton>
                ) : null}
              </>
            )}
            <WorkflowsRowActionsMenu
              name={row.name}
              testId="workflows-library-menu"
              actions={row.actions}
              onAction={(action): void => onAction(row, action)}
              extraItems={
                selection !== undefined && selectable
                  ? [
                      {
                        id: 'select-multiple',
                        label: 'Select multiple',
                        icon: <ListChecks />,
                        group: 'select',
                        onSelect: (): void => selection.enterWith(row.key),
                      },
                    ]
                  : []
              }
            />
          </span>
        </WorkflowsLibraryRowControls>
      </DataTableCell>
    </DataTableRow>
  );
}

function WorkflowsLibraryRowControls({
  selecting,
  children,
}: {
  readonly selecting: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  if (!selecting)
    return (
      <TableActionsCell testId="workflows-library-actions">
        {children}
      </TableActionsCell>
    );
  return (
    <div
      className="pointer-events-none flex items-center justify-end opacity-40"
      data-testid="workflows-library-actions"
      inert
    >
      {children}
    </div>
  );
}

export interface WorkflowsLibraryProjectOption {
  readonly id: string;
  readonly name: string;
}

export interface WorkflowsLibraryToolbarProps {
  readonly filters: WorkflowLibraryFilters;
  readonly onFiltersChange: (filters: WorkflowLibraryFilters) => void;
  readonly sort: WorkflowLibrarySort;
  readonly onSortChange: (sort: WorkflowLibrarySort) => void;
  readonly counts: WorkflowLibraryFacetCounts;
  readonly triggers: readonly WorkflowTriggerKind[];
  readonly projects: readonly WorkflowsLibraryProjectOption[];
  readonly sharedCountUnknown?: boolean;
  readonly madeByFilter?: boolean;
  readonly total: number;
  readonly matched: number;
  readonly selection?: WorkflowsLibrarySelection;
}

export function useShownLibraryFilters(
  filters: WorkflowLibraryFilters,
): WorkflowLibraryFilters {
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
  return useMemo(() => {
    const { bot } = filters;
    const listed =
      bot === null ||
      (bots !== null &&
        (bot === APP_ADVISOR_BOT_ID || bots.some((b) => b.botId === bot)));
    return listed ? filters : { ...filters, bot: null };
  }, [bots, filters]);
}

export function WorkflowsLibraryToolbar({
  filters,
  onFiltersChange,
  sort,
  onSortChange,
  counts,
  triggers,
  projects,
  sharedCountUnknown = false,
  madeByFilter = false,
  total,
  matched,
  selection,
}: WorkflowsLibraryToolbarProps): JSX.Element {
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
  const orchestratorName = useOrchestratorName();
  const pageFilters = [
    pageFilter<WorkflowTriggerKind>({
      key: 'trigger',
      title: 'Trigger',
      groupIcon: <PlayIcon />,
      anyLabel: 'Any trigger',
      multiple: true,
      options: triggers.map((trigger) => ({
        value: trigger,
        label: WORKFLOW_TRIGGER_LABELS[trigger],
        count: counts.triggers[trigger],
        icon: <TriggerGlyph trigger={trigger} />,
      })),
      selected: filters.triggers,
      onToggle: (trigger): void =>
        onFiltersChange({
          ...filters,
          triggers: filters.triggers.includes(trigger)
            ? filters.triggers.filter((value) => value !== trigger)
            : [...filters.triggers, trigger],
        }),
      onClear: (): void => onFiltersChange({ ...filters, triggers: [] }),
      testId: 'workflows-library-filter-trigger',
    }),
    pageFilter<WorkflowLibraryStatusFilter>({
      key: 'status',
      title: 'Status',
      groupIcon: <CircleCheckIcon />,
      anyLabel: 'Any status',
      options: WORKFLOW_LIBRARY_STATUS_FILTERS.map((status) => ({
        value: status,
        label: WORKFLOW_LIBRARY_STATUS_LABELS[status],
        count: counts.statuses[status],
      })),
      selected: filters.status === null ? [] : [filters.status],
      onToggle: (status): void =>
        onFiltersChange({
          ...filters,
          status: filters.status === status ? null : status,
        }),
      onClear: (): void => onFiltersChange({ ...filters, status: null }),
      testId: 'workflows-library-filter-status',
    }),
    pageFilter<string>({
      key: 'project',
      title: 'Project',
      groupIcon: <FolderIcon />,
      anyLabel: 'Any project',
      options: [
        ...projects.map((project) => ({
          value: project.id,
          label: project.name,
          count: counts.projects[project.id] ?? 0,
        })),
        {
          value: WORKFLOW_NO_PROJECT,
          label: 'No project',
          count: counts.projects[WORKFLOW_NO_PROJECT] ?? 0,
        },
      ],
      selected: filters.project === null ? [] : [filters.project],
      onToggle: (project): void =>
        onFiltersChange({
          ...filters,
          project: filters.project === project ? null : project,
        }),
      onClear: (): void => onFiltersChange({ ...filters, project: null }),
      testId: 'workflows-library-filter-project',
      replayPrivacy: { maskClassName: REPLAY_MASK_CLASS },
    }),
    ...(bots !== null
      ? [
          pageFilter<string>({
            key: 'bot',
            title: 'Bot',
            groupIcon: <AppAdvisorIcon />,
            anyLabel: 'Any Bot',
            options: [
              {
                value: APP_ADVISOR_BOT_ID,
                label: orchestratorName,
                count: counts.bots[APP_ADVISOR_BOT_ID] ?? 0,
              },
              ...bots.map((bot) => ({
                value: bot.botId,
                label: bot.name,
                count: counts.bots[bot.botId] ?? 0,
              })),
            ],
            selected: filters.bot === null ? [] : [filters.bot],
            onToggle: (bot): void =>
              onFiltersChange({
                ...filters,
                bot: filters.bot === bot ? null : bot,
              }),
            onClear: (): void => onFiltersChange({ ...filters, bot: null }),
            testId: 'workflows-library-filter-bot',
            replayPrivacy: { maskClassName: REPLAY_MASK_CLASS },
          }),
        ]
      : []),
    pageFilter<WorkflowLibrarySource>({
      key: 'source',
      title: 'Source',
      groupIcon: <GlobeIcon />,
      anyLabel: 'Any source',
      options: WORKFLOW_LIBRARY_SOURCES.map((source) => ({
        value: source,
        label: WORKFLOW_LIBRARY_SOURCE_LABELS[source],
        count:
          source === 'shared' && sharedCountUnknown
            ? undefined
            : counts.sources[source],
      })),
      selected: filters.source === null ? [] : [filters.source],
      onToggle: (source): void =>
        onFiltersChange({
          ...filters,
          source: filters.source === source ? null : source,
        }),
      onClear: (): void => onFiltersChange({ ...filters, source: null }),
      testId: 'workflows-library-filter-source',
    }),
    ...(madeByFilter
      ? [
          pageFilter<WorkflowLibraryMakerFilter>({
            key: 'made-by',
            title: 'Made by',
            groupIcon: <PersonIcon />,
            anyLabel: 'Anyone',
            options: WORKFLOW_LIBRARY_MAKER_FILTERS.map((maker) => ({
              value: maker,
              label: WORKFLOW_LIBRARY_MAKER_LABELS[maker],
              count: counts.makers[maker],
            })),
            selected: filters.madeBy === null ? [] : [filters.madeBy],
            onToggle: (maker): void =>
              onFiltersChange({
                ...filters,
                madeBy: filters.madeBy === maker ? null : maker,
              }),
            onClear: (): void => onFiltersChange({ ...filters, madeBy: null }),
            testId: 'workflows-library-filter-made-by',
          }),
        ]
      : []),
  ];
  const row = (
    <PageSearchRow testId="workflows-library-toolbar">
      <WorkflowsSearchField
        value={filters.query}
        onChange={(next): void => onFiltersChange({ ...filters, query: next })}
        placeholder="Search workflows"
        testId="workflows-library-search"
        count={`${String(matched)} of ${String(total)}`}
      />
      <PageSearchControls>
        <PageSearchFilters
          filters={pageFilters}
          onClearAll={(): void =>
            onFiltersChange({
              ...filters,
              triggers: [],
              status: null,
              project: null,
              source: null,
              madeBy: null,
              bot: null,
            })
          }
          testId="workflows-library-filter"
        />
        <SortDropdown<WorkflowLibrarySort>
          value={sort}
          options={WORKFLOW_LIBRARY_SORTS.map((value) => ({
            value,
            label: WORKFLOW_LIBRARY_SORT_LABELS[value],
          }))}
          onChange={onSortChange}
          testId="workflows-library-sort"
        />
        {selection === undefined ? null : (
          <WorkflowsLibrarySelectControls selection={selection} />
        )}
      </PageSearchControls>
    </PageSearchRow>
  );
  if (selection === undefined) return row;
  return <div data-workflows-library-selection-keeper="">{row}</div>;
}

function WorkflowsLibrarySelectControls({
  selection,
}: {
  readonly selection: WorkflowsLibrarySelection;
}): JSX.Element {
  return (
    <span
      className="flex shrink-0 items-center gap-1"
      data-workflows-library-selection-keeper=""
    >
      {selection.mode ? (
        <>
          <Button
            variant="ghost"
            size="compact"
            aria-pressed={selection.allSelected}
            data-testid="workflows-library-select-all"
            onClick={selection.toggleAll}
          >
            {selection.allSelected ? 'Select none' : 'Select all'}
          </Button>
          <Button
            variant="ghost"
            size="compact"
            data-testid="workflows-library-select-done"
            onClick={selection.exit}
          >
            Done
          </Button>
        </>
      ) : (
        <Button
          variant="ghost"
          size="compact"
          data-testid="workflows-library-select"
          onClick={selection.enter}
        >
          Select
        </Button>
      )}
    </span>
  );
}

export interface WorkflowsLibraryProjectScopeLineProps {
  readonly scope: WorkflowLibraryProjectScope;
}

export function WorkflowsLibraryProjectScopeLine({
  scope,
}: WorkflowsLibraryProjectScopeLineProps): JSX.Element {
  return (
    <p
      className="flex min-w-0 items-center gap-1.5 text-xs fg-tertiary"
      data-testid="workflows-library-project-scope"
    >
      <WorktreeIcon size="sm" aria-hidden="true" className="shrink-0" />
      {scope.kind === 'no-worktree' ? (
        <span className="truncate">{WORKFLOW_LIBRARY_NO_WORKTREE_SCOPE}</span>
      ) : (
        <span className="truncate">
          Project pipelines from{' '}
          <span className={`font-medium fg-secondary ${REPLAY_MASK_CLASS}`}>
            {scope.projectName}
          </span>
          {' / '}
          <span className={`font-medium fg-secondary ${REPLAY_MASK_CLASS}`}>
            {scope.worktreeName}
          </span>
          {scope.hasProjectPipelines ? '' : '. This worktree has none.'}
        </span>
      )}
    </p>
  );
}

export interface WorkflowsLibraryOtherWorktreesHintProps {
  readonly count: number;
  readonly projectName: string;
  readonly complete?: boolean;
}

export function WorkflowsLibraryOtherWorktreesHint({
  count,
  projectName,
  complete = true,
}: WorkflowsLibraryOtherWorktreesHintProps): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <p
      className="flex min-w-0 items-center gap-1.5 text-xs fg-tertiary"
      data-testid="workflows-library-other-worktrees"
    >
      <InfoIcon size="sm" aria-hidden="true" className="shrink-0" />
      <span className="truncate tabular-nums">
        {describeOtherWorktreePipelines(count, complete)}{' '}
        <span className={REPLAY_MASK_CLASS}>{projectName}</span>
      </span>
    </p>
  );
}

export interface WorkflowsLibraryEmptyStateProps {
  readonly filters: WorkflowLibraryFilters;
  readonly onClearFilters: () => void;
  readonly newWorkflow?: ReactNode;
}

export function WorkflowsLibraryEmptyState({
  filters,
  onClearFilters,
  newWorkflow,
}: WorkflowsLibraryEmptyStateProps): JSX.Element {
  const filtered = workflowLibraryFiltersActive(filters);
  if (filtered) {
    return (
      <SearchEmptyState
        testId="workflows-library-no-matches"
        title={describeNoLibraryMatches(filters)}
        actionLabel={describeClearLibraryFilters(filters)}
        onAction={onClearFilters}
        actionTestId="workflows-library-empty-clear"
      />
    );
  }
  return (
    <EmptyState
      testId="workflows-library-empty"
      title="No workflows yet"
      subtitle="Workflows you create or add show up here, whether they run on a schedule or when you start them."
      action={
        <div className="flex flex-wrap items-center justify-center gap-2">
          {newWorkflow}
        </div>
      }
    />
  );
}
