'use client';

import { useMemo, type ComponentType, type JSX, type ReactNode } from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BotGlyph,
  Button,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  EmptyState,
  PageSearchControls,
  PageSearchFilters,
  PageSearchRow,
  SearchEmptyState,
  Skeleton,
  SortDropdown,
  TableActionButton,
  TableActionsCell,
  ToggleSwitch,
  Tooltip,
  WorkflowLastRunText,
  pageFilter,
  useBotIdentity,
} from '@canopy/ui-shared/components';
import {
  AppAdvisorIcon,
  ChatIcon,
  ChevronLeftMediumIcon,
  ChevronRightMediumIcon,
  GlobeIcon,
  FolderIcon,
  CircleCheckIcon,
  CognitionIcon,
  CopyIcon,
  FilterIcon,
  HistoryIcon,
  InfoIcon,
  InputIcon,
  MessageIcon,
  PencilIcon,
  PersonIcon,
  PipelineIcon,
  PlansIcon,
  PlayIcon,
  PlusIcon,
  ScheduleIcon,
  ShareIcon,
  TaskIcon,
  TerminalIcon,
  TimeslotIcon,
  TrashIcon,
  WarningIcon,
  WorkflowIcon,
  WorktreeIcon,
  type AppIconProps,
  type IconSize,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  WORKFLOW_LIBRARY_ACTION_LABELS,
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
  describeNoLibraryMatches,
  describeOtherWorktreePipelines,
  menuWorkflowLibraryActions,
  truncateStepChain,
  workflowLibraryFiltersActive,
  type WorkflowLibraryAction,
  type WorkflowLibraryFacetCounts,
  type WorkflowLibraryFilters,
  type WorkflowLibraryMaker,
  type WorkflowLibraryMakerFilter,
  type WorkflowLibraryPage,
  type WorkflowLibraryProjectScope,
  type WorkflowLibraryRow,
  type WorkflowLibraryRunsIn,
  type WorkflowLibrarySort,
  type WorkflowLibrarySource,
  type WorkflowLibraryStatusFilter,
  type WorkflowStepGlyph,
  type WorkflowTriggerKind,
} from './workflow-library-model';
import { formatNextRun } from './workflow-time';
import {
  WorkflowsRowMenu,
  type WorkflowsRowMenuItem,
  WorkflowsSearchField,
} from './workflows-controls';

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

/**
 * Each library menu row's icon and group. Share… and Copy share link are one
 * action's two forms, so they share an icon; Delete closes the menu.
 * `toggle`, `run` and `add` are row buttons today, never menu rows; they keep
 * an entry so the map stays total over the action union.
 */
const LIBRARY_MENU_ROWS: Readonly<
  Record<
    WorkflowLibraryAction,
    Pick<WorkflowsRowMenuItem, 'icon' | 'group' | 'destructive'>
  >
> = {
  toggle: { icon: <PlayIcon />, group: 'manage' },
  run: { icon: <PlayIcon />, group: 'manage' },
  add: { icon: <PlusIcon />, group: 'manage' },
  edit: { icon: <PencilIcon />, group: 'manage' },
  'open-workflow': { icon: <WorkflowIcon />, group: 'manage' },
  'view-runs': { icon: <HistoryIcon />, group: 'manage' },
  duplicate: { icon: <CopyIcon />, group: 'manage' },
  share: { icon: <ShareIcon />, group: 'share' },
  'copy-link': { icon: <ShareIcon />, group: 'share' },
  delete: { icon: <TrashIcon />, destructive: true },
};

export interface WorkflowStepChainProps {
  readonly trigger: WorkflowTriggerKind;
  readonly steps: readonly WorkflowStepGlyph[];
  /** The custom Bot an Ask step asks (BOTS-15): its glyph replaces the icon. */
  readonly askBotId?: string;
}

/**
 * A Bot's display name: the directory's (while Bots are on), the built-in
 * Bot's, or `undefined` when the host cannot name it.
 */
function useBotName(botId: string | undefined): string | undefined {
  const identity = useBotIdentity(botId);
  if (botId === undefined) return undefined;
  return (
    identity?.name ??
    (botId === APP_ADVISOR_BOT_ID ? ORCHESTRATOR_LABEL : undefined)
  );
}

/**
 * An Ask step aimed at a custom Bot: "Ask {Bot}" with the Bot's glyph while
 * Bots are on, otherwise the plain Ask glyph and "Ask a Bot".
 */
function AskBotStep({ botId }: { readonly botId: string }): JSX.Element {
  const identity = useBotIdentity(botId);
  return (
    <span
      // The title names the Bot, which is user-authored.
      className={`flex ${REPLAY_MASK_CLASS}`}
      title={identity ? `Ask ${identity.name}` : 'Ask a Bot'}
      data-step="advisor"
      data-step-bot={identity ? botId : undefined}
    >
      {identity ? (
        <BotGlyph value={identity.glyph} size="xs" />
      ) : (
        <AppAdvisorIcon size="sm" aria-hidden="true" />
      )}
    </span>
  );
}

/** The summary of a row whose Ask step asks a custom Bot (BOTS-15). */
function AskBotSummary({ botId }: { readonly botId: string }): JSX.Element {
  const name = useBotName(botId);
  // A Bot's name is user-authored, so session replay masks it.
  return name === undefined ? (
    <>Ask a Bot</>
  ) : (
    <>
      Ask <span className={REPLAY_MASK_CLASS}>{name}</span>
    </>
  );
}

/**
 * Trigger glyph, then the first three steps and `+N`: a quiet preview of the
 * workflow's shape. Decorative; the row's text carries the meaning.
 */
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
        if (step === 'advisor' && askBotId !== undefined)
          return (
            <AskBotStep
              // Steps repeat, so position is the only stable identity.
              key={`${step}-${String(index)}`}
              botId={askBotId}
            />
          );
        const Icon = STEP_GLYPHS[step];
        return (
          <span
            // Steps repeat, so position is the only stable identity.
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
  /** One page of filtered, sorted rows. */
  readonly rows: readonly WorkflowLibraryRow[];
  /** Epoch milliseconds, so the Next run column is stable within a render. */
  readonly now: number;
  readonly locale?: string;
  /** Opens the row: its editor, or the read-only detail of a shared item. */
  readonly onOpen: (row: WorkflowLibraryRow) => void;
  readonly onAction: (
    row: WorkflowLibraryRow,
    action: WorkflowLibraryAction,
  ) => void;
  /** Rows with an action in flight; their switch and Run are disabled. */
  readonly busyKeys?: ReadonlySet<string>;
  /** The row a reveal is pointing at (an install that just finished). */
  readonly highlightKey?: string | null;
  /**
   * Fold Next run under the trigger. Hosts set it at narrow widths so the
   * table never scrolls sideways.
   */
  readonly compact?: boolean;
  /**
   * Show the Runs in column (CAN-8107). The host sets it when the table has
   * room for the column, measured the same way as `compact`, so the column
   * and the Next run fold never disagree. Independent of `compact`.
   */
  readonly runsIn?: boolean;
}

/**
 * The Library table (CAN-3981): automations and pipelines in one inventory.
 * A row click or Enter opens the row; the switch, Run, Add and the More menu
 * never do.
 */
export function WorkflowsLibraryTable({
  rows,
  now,
  locale,
  onOpen,
  onAction,
  busyKeys,
  highlightKey,
  compact = false,
  runsIn = false,
}: WorkflowsLibraryTableProps): JSX.Element {
  return (
    <DataTableFrame
      layout="fixed"
      caption="Workflows"
      testId="workflows-library-table"
    >
      <WorkflowsLibraryTableHead compact={compact} runsIn={runsIn} />
      <DataTableBody>
        {rows.map((row) => (
          <WorkflowsLibraryTableRow
            key={row.key}
            row={row}
            now={now}
            locale={locale}
            compact={compact}
            runsIn={runsIn}
            busy={busyKeys?.has(row.key) === true}
            highlighted={highlightKey === row.key}
            onOpen={onOpen}
            onAction={onAction}
          />
        ))}
      </DataTableBody>
    </DataTableFrame>
  );
}

/**
 * The Runs in cell (CAN-8107): a Bot's name (a custom Bot's with its glyph,
 * while Bots are on), a project's name, `Several` across schedules that
 * disagree, or a dash. A custom Bot the host cannot name reads as a dash
 * rather than its id.
 */
function WorkflowRunsInText({
  runsIn,
}: {
  readonly runsIn: WorkflowLibraryRunsIn | undefined;
}): JSX.Element {
  const botId = runsIn?.kind === 'bot' ? runsIn.botId : undefined;
  const identity = useBotIdentity(
    botId === APP_ADVISOR_BOT_ID ? undefined : botId,
  );
  const dash = <span className="fg-quaternary">—</span>;
  if (runsIn === undefined || runsIn.kind === 'none') return dash;
  if (runsIn.kind === 'several')
    return <span className="fg-secondary">Several</span>;
  if (runsIn.kind === 'bot') {
    if (runsIn.name === undefined && identity !== null)
      return (
        <span className="flex min-w-0 items-center gap-1.5 fg-secondary">
          <BotGlyph value={identity.glyph} size="xs" />
          {/* A Bot's name is user-authored. */}
          <span className={`truncate ${REPLAY_MASK_CLASS}`}>
            {identity.name}
          </span>
        </span>
      );
    const name =
      runsIn.name ??
      (runsIn.botId === APP_ADVISOR_BOT_ID ? ORCHESTRATOR_LABEL : undefined);
    return name === undefined ? (
      dash
    ) : (
      <span
        className={`fg-secondary ${
          runsIn.botId === APP_ADVISOR_BOT_ID ? '' : REPLAY_MASK_CLASS
        }`}
      >
        {name}
      </span>
    );
  }
  // A project's title is user-authored, so session replay masks it.
  return runsIn.name === undefined ? (
    dash
  ) : (
    <span className={`fg-secondary ${REPLAY_MASK_CLASS}`}>{runsIn.name}</span>
  );
}

const MAKER_LINES = {
  made: { label: 'Made by', testId: 'workflows-library-made-by' },
  changed: { label: 'Changed by', testId: 'workflows-library-changed-by' },
  added: { label: 'Added by', testId: 'workflows-library-added-by' },
} as const;

/** The Library table's column heads. */
/**
 * The "Made by" line under a workflow's name (BOTS-17): "Made by you", "Made
 * by an agent in storefront", "Made by Orchestrator". A custom Bot is named
 * while Bots are on (BOTS-15), and reads as "a Bot" otherwise. With
 * `line: 'changed'`, the quiet note under it (D14): "Changed
 * by Orchestrator", "Changed by an agent in storefront". With `line:
 * 'added'`, a schedule's "Added by" line (CAN-7409), worded as on a
 * workflow's Trigger tab.
 */
function WorkflowMadeByLine({
  maker,
  line = 'made',
}: {
  readonly maker: WorkflowLibraryMaker;
  readonly line?: 'made' | 'changed' | 'added';
}): JSX.Element {
  const listedName = useBotName(maker.kind === 'bot' ? maker.botId : undefined);
  const botName = maker.kind === 'bot' ? (maker.name ?? listedName) : undefined;
  let who: ReactNode;
  if (maker.kind === 'you') who = 'you';
  else if (maker.kind === 'bot')
    who =
      botName === undefined ? (
        'a Bot'
      ) : maker.botId === APP_ADVISOR_BOT_ID ? (
        botName
      ) : (
        // A custom Bot's name is user-authored, so session replay masks it.
        <span className={REPLAY_MASK_CLASS}>{botName}</span>
      );
  else if (maker.projectName === undefined) who = 'an agent';
  else
    // A project's title is user-authored, so session replay masks it.
    who = (
      <>
        an agent in{' '}
        <span className={REPLAY_MASK_CLASS}>{maker.projectName}</span>
      </>
    );
  return (
    <span
      className="truncate text-xs fg-tertiary"
      data-testid={MAKER_LINES[line].testId}
    >
      {MAKER_LINES[line].label} {who}
    </span>
  );
}

function WorkflowsLibraryTableHead({
  compact,
  runsIn,
}: {
  readonly compact: boolean;
  readonly runsIn: boolean;
}): JSX.Element {
  return (
    <DataTableHead>
      {/* A phone keeps the workflow and its actions; the Workflow cell
          names the trigger. */}
      <DataTableHeaderCell>Workflow</DataTableHeaderCell>
      <DataTableHeaderCell width={compact ? '11rem' : '13rem'} showFrom="sm">
        Trigger
      </DataTableHeaderCell>
      {/* Where it runs (CAN-8107): the built-in Bot or a project. The host
          shows it when the table has room, measured like the Next run
          fold; a narrower table keeps the run columns. */}
      {runsIn ? (
        <DataTableHeaderCell width="11rem">Runs in</DataTableHeaderCell>
      ) : null}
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
  /** Body rows. Defaults to five. */
  readonly rows?: number;
  /** Match the table's narrow layout, without the Next run column. */
  readonly compact?: boolean;
  /** Match the table with the Runs in column. */
  readonly runsIn?: boolean;
}

/** A fixed clock, so the samples' Next run never depends on the real one. */
const SAMPLE_NOW = Date.UTC(2026, 0, 1, 12);
const SAMPLE_HOUR_MS = 3_600_000;

interface SampleWorkflow {
  readonly key: string;
  readonly name: string;
  readonly summary: string;
  readonly trigger: WorkflowTriggerKind;
  readonly triggerText: string;
  readonly lastRunHoursAgo: number;
  /** Absent for a workflow with no next run (a pipeline). */
  readonly nextRunInHours?: number;
}

function sampleWorkflowRow(sample: SampleWorkflow): WorkflowLibraryRow {
  return {
    key: sample.key,
    kind: sample.trigger === 'schedule' ? 'automation' : 'pipeline',
    name: sample.name,
    triggers: [sample.trigger],
    triggerText: sample.triggerText,
    steps: ['agent'],
    summary: sample.summary,
    source: 'built-in',
    sourceLabel: 'Built-in',
    lastRun: {
      state: 'success',
      at: SAMPLE_NOW - sample.lastRunHoursAgo * SAMPLE_HOUR_MS,
    },
    nextRunAt:
      sample.nextRunInHours === undefined
        ? undefined
        : SAMPLE_NOW + sample.nextRunInHours * SAMPLE_HOUR_MS,
    enabled: true,
    actions: ['toggle', 'run', 'edit'],
  };
}

/**
 * Plain sample workflows: a name, one summary line with its source, a
 * trigger, a last run and a switch, so each row stands at a loaded row's
 * height.
 */
const SAMPLE_WORKFLOW_VALUES: readonly SampleWorkflow[] = [
  {
    key: 'sample-review',
    name: 'Review pull requests',
    summary: '3 steps',
    trigger: 'plan-approved',
    triggerText: 'When a plan is approved',
    lastRunHoursAgo: 2,
  },
  {
    key: 'sample-digest',
    name: 'Morning digest',
    summary: 'Start chat',
    trigger: 'schedule',
    triggerText: 'Weekdays at 9:00 AM',
    lastRunHoursAgo: 20,
    nextRunInHours: 21,
  },
  {
    key: 'sample-release',
    name: 'Release notes',
    summary: '4 steps',
    trigger: 'manual',
    triggerText: 'Manual',
    lastRunHoursAgo: 48,
  },
  {
    key: 'sample-triage',
    name: 'Triage new issues',
    summary: 'Start chat',
    trigger: 'schedule',
    triggerText: 'Every hour',
    lastRunHoursAgo: 1,
    nextRunInHours: 1,
  },
  {
    key: 'sample-tests',
    name: 'Fix failing tests',
    summary: '2 steps',
    trigger: 'task-ready',
    triggerText: 'When a task is ready',
    lastRunHoursAgo: 6,
  },
];

const SAMPLE_WORKFLOWS: readonly WorkflowLibraryRow[] =
  SAMPLE_WORKFLOW_VALUES.map(sampleWorkflowRow);

const noop = (): void => undefined;

/**
 * The Library while its rows load: `WorkflowsLibraryTable` itself, rendered
 * from sample workflows inside the measured `Skeleton`, so the column heads
 * stay and the bars sit where the values will. The rows replace it in place.
 * Wrap it in `DelayedLoadingPlaceholder` so a fast load never flashes it.
 */
export function WorkflowsLibraryTableSkeleton({
  rows = SAMPLE_WORKFLOWS.length,
  compact = false,
  runsIn = false,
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
        runsIn={runsIn}
      />
    </Skeleton>
  );
}

interface WorkflowsLibraryTableRowProps {
  readonly row: WorkflowLibraryRow;
  readonly now: number;
  readonly locale?: string;
  readonly compact: boolean;
  readonly runsIn?: boolean;
  readonly busy: boolean;
  readonly highlighted: boolean;
  readonly onOpen: (row: WorkflowLibraryRow) => void;
  readonly onAction: (
    row: WorkflowLibraryRow,
    action: WorkflowLibraryAction,
  ) => void;
}

/** One Library row: two-line name cell, trigger, last and next run, row end. */
export function WorkflowsLibraryTableRow({
  row,
  now,
  locale,
  compact,
  runsIn = false,
  busy,
  highlighted,
  onOpen,
  onAction,
}: WorkflowsLibraryTableRowProps): JSX.Element {
  const off = row.enabled === false;
  const leadTrigger = row.triggers[0] ?? 'manual';
  const nextRun =
    row.nextRunAt !== undefined && !off
      ? formatNextRun(row.nextRunAt, now, locale)
      : undefined;
  // CAN-9815: a routine held by a usage limit shows the wait instead.
  const waiting = off ? undefined : row.waitingLabel;
  const canRun = row.actions.includes('run');
  const showRun = canRun || row.runUnavailableLabel !== undefined;
  return (
    <DataTableRow
      data-testid="workflows-library-row"
      data-row-key={row.key}
      data-row-kind={row.kind}
      data-highlighted={highlighted ? 'true' : undefined}
      selected={highlighted}
      onActivate={(): void => onOpen(row)}
    >
      <DataTableCell tone={off ? 'tertiary' : 'primary'}>
        <div className="flex min-w-0 flex-col gap-1">
          <span
            className={`truncate ${off ? 'fg-tertiary' : 'fg-primary'} ${REPLAY_MASK_CLASS}`}
            data-testid="workflows-library-name"
          >
            {row.name}
          </span>
          <span className="flex min-w-0 items-center gap-2 text-xs fg-tertiary">
            <WorkflowStepChain
              trigger={leadTrigger}
              steps={row.steps}
              {...(row.askBotId !== undefined
                ? { askBotId: row.askBotId }
                : {})}
            />
            <span className="truncate" data-testid="workflows-library-summary">
              {row.askBotId !== undefined ? (
                <AskBotSummary botId={row.askBotId} />
              ) : (
                <span className={REPLAY_MASK_CLASS}>{row.summary}</span>
              )}
              {row.sourceLabel ? (
                <>
                  {row.summary ? ' · ' : ''}
                  <span data-testid="workflows-library-source">
                    <span
                      className={row.sourceIsPerson ? REPLAY_MASK_CLASS : ''}
                    >
                      {row.sourceLabel}
                    </span>
                    {row.sourceDetail ? (
                      <>
                        {' · '}
                        <span className={REPLAY_MASK_CLASS}>
                          {row.sourceDetail}
                        </span>
                      </>
                    ) : null}
                  </span>
                </>
              ) : null}
            </span>
          </span>
          {row.madeBy ? <WorkflowMadeByLine maker={row.madeBy} /> : null}
          {row.changedBy ? (
            <WorkflowMadeByLine maker={row.changedBy} line="changed" />
          ) : null}
          {row.addedBy ? (
            <WorkflowMadeByLine maker={row.addedBy} line="added" />
          ) : null}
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
              <WarningIcon size="sm" aria-hidden="true" className="shrink-0" />
              <span className="truncate">{row.attention}</span>
            </span>
          ) : null}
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
            <span
              className="truncate text-xs fg-tertiary"
              data-testid="workflows-library-waiting"
            >
              {waiting}
            </span>
          ) : compact && nextRun ? (
            <span className="truncate text-xs tabular-nums fg-tertiary">
              Next: {nextRun}
            </span>
          ) : null}
        </div>
      </DataTableCell>
      {runsIn ? (
        <DataTableCell
          data-testid="workflows-library-runs-in"
          overflow="truncate"
        >
          <WorkflowRunsInText runsIn={row.runsIn} />
        </DataTableCell>
      ) : null}
      <DataTableCell data-testid="workflows-library-last-run" showFrom="md">
        <WorkflowLastRunText lastRun={row.lastRun} />
      </DataTableCell>
      {compact ? null : (
        <DataTableCell
          overflow="truncate"
          data-testid="workflows-library-next-run"
        >
          {waiting ? (
            <span data-testid="workflows-library-waiting">{waiting}</span>
          ) : (
            <span className="tabular-nums">
              {nextRun ?? <span className="fg-quaternary">—</span>}
            </span>
          )}
        </DataTableCell>
      )}
      <DataTableCell align="right">
        <TableActionsCell testId="workflows-library-actions">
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
                  // The accessible name says the state; the tooltip says what
                  // a press does.
                  <Tooltip label={row.enabled ? 'Turn off' : 'Turn on'}>
                    <ToggleSwitch
                      checked={row.enabled}
                      disabled={busy}
                      label={`${row.name} is ${row.enabled ? 'on' : 'off'}`}
                      dataTestId="workflows-library-toggle"
                      onChange={(): void => onAction(row, 'toggle')}
                    />
                  </Tooltip>
                ) : row.scheduleCounts ? (
                  <span
                    className="shrink-0 whitespace-nowrap text-xs fg-secondary"
                    data-testid="workflows-library-schedule-counts"
                  >
                    {`${String(row.scheduleCounts.on)} of ${String(row.scheduleCounts.total)} on`}
                  </span>
                ) : (
                  // Quiet gap where the switch sits, so Run stays aligned.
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
            <WorkflowsRowMenu
              label={`More actions for ${row.name}`}
              testId="workflows-library-menu"
              items={menuWorkflowLibraryActions(row.actions).map((action) => ({
                id: action,
                label: WORKFLOW_LIBRARY_ACTION_LABELS[action],
                ...LIBRARY_MENU_ROWS[action],
                onSelect: (): void => onAction(row, action),
              }))}
            />
          </span>
        </TableActionsCell>
      </DataTableCell>
    </DataTableRow>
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
  /** Counts from the unfiltered rows of the current context. */
  readonly counts: WorkflowLibraryFacetCounts;
  /** Trigger kinds this host can show. */
  readonly triggers: readonly WorkflowTriggerKind[];
  /** Projects in the current context; "No project" is added here. */
  readonly projects: readonly WorkflowsLibraryProjectOption[];
  /**
   * Leave the Shared count out when the share list failed to load, rather
   * than showing a 0 that reads as "nothing is shared".
   */
  readonly sharedCountUnknown?: boolean;
  /**
   * Offer the Made by filter. Only a host that knows who made its
   * workflows sets it; elsewhere every value would match nothing.
   */
  readonly madeByFilter?: boolean;
  /** Rows in the unfiltered set and after filtering, for the result line. */
  readonly total: number;
  readonly matched: number;
}

/**
 * The filters a Library applies and shows (BOTS-15). A Bot filter counts
 * only while the Bot filter lists that Bot: with Bots off in Labs, or once
 * the picked Bot is deleted or archived, the menu cannot show it, so it must
 * not hide rows either. The host's stored choice is kept, so it applies
 * again when its Bot is back.
 */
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

/**
 * Library search. The Trigger / Status / Project / Source filters with
 * counts sit behind one Filter dropdown after the field (more than fit
 * inline), then the sort; while there is a query the field shows how many
 * workflows match.
 */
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
}: WorkflowsLibraryToolbarProps): JSX.Element {
  // BOTS-15: the Bot filter, only while Bots are on in Labs.
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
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
                label: ORCHESTRATOR_LABEL,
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
            // A Bot's name is user-authored.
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
  return (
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
      </PageSearchControls>
    </PageSearchRow>
  );
}

export interface WorkflowsLibraryPaginationProps {
  readonly page: WorkflowLibraryPage;
  readonly onPageChange: (page: number) => void;
}

/** `1–25 of 38 workflows` and the page buttons. */
export function WorkflowsLibraryPagination({
  page,
  onPageChange,
}: WorkflowsLibraryPaginationProps): JSX.Element {
  const numbers = Array.from({ length: page.pageCount }, (_, i) => i + 1);
  return (
    <div
      className="flex items-center justify-between gap-4 pt-3 text-xs fg-tertiary"
      data-testid="workflows-library-pagination"
    >
      <span className="tabular-nums" data-testid="workflows-library-range">
        {page.from}–{page.to} of {page.total}{' '}
        {page.total === 1 ? 'workflow' : 'workflows'}
      </span>
      {page.pageCount > 1 ? (
        <nav aria-label="Pages" className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label="Previous page"
            disabled={page.page === 1}
            data-testid="workflows-library-page-previous"
            onClick={(): void => onPageChange(page.page - 1)}
          >
            <ChevronLeftMediumIcon size="sm" aria-hidden="true" />
          </Button>
          {numbers.map((number) => (
            <Button
              key={number}
              variant={number === page.page ? 'secondary' : 'ghost'}
              size="compact"
              aria-current={number === page.page ? 'page' : undefined}
              data-testid={`workflows-library-page-${String(number)}`}
              onClick={(): void => onPageChange(number)}
            >
              <span className="tabular-nums">{number}</span>
            </Button>
          ))}
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label="Next page"
            disabled={page.page === page.pageCount}
            data-testid="workflows-library-page-next"
            onClick={(): void => onPageChange(page.page + 1)}
          >
            <ChevronRightMediumIcon size="sm" aria-hidden="true" />
          </Button>
        </nav>
      ) : null}
    </div>
  );
}

export interface WorkflowsLibraryProjectScopeLineProps {
  readonly scope: WorkflowLibraryProjectScope;
}

/**
 * Under the toolbar (CAN-965): the project and worktree the Library reads
 * project pipelines from, since the list holds that checkout's copies only.
 * Mounted only by a host that lists project pipelines.
 */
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
          {/* The names carry the line: one ink step up and medium weight,
              so a generic name like "New worktree" reads as a name. */}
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
  /** Project pipelines only other worktrees of the project hold. */
  readonly count: number;
  readonly projectName: string;
  /**
   * `false` when some other worktree couldn't be read, so `count` is a lower
   * bound. Defaults to `true`.
   */
  readonly complete?: boolean;
}

/**
 * Under the pagination (CAN-965): how many project pipelines exist in other
 * worktrees of the project and not in the selected one. Nothing at zero.
 */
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
  /**
   * The New workflow control for the first-use state; omitted when the host
   * cannot create one. A filtered Library offers Clear filters alone.
   */
  readonly newWorkflow?: ReactNode;
}

/**
 * The Library with nothing to show: `No workflows match …` with the one
 * action that clears it when a search or filter hides every row, otherwise
 * the first-use state.
 */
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
