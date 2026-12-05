'use client';

import { type JSX, type ReactNode, type SyntheticEvent } from 'react';
import { CHAT_UNIT_LABEL, ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  Badge,
  Button,
  CompositeListRow,
  DagProgressBar,
  DetailMoreMenu,
  Disclosure,
  ExecutionActionButton,
  Inline,
  PipelineDispatchedTime,
  RunStepTimeline,
  Stack,
  StatusGlyph,
  Surface,
  WordBoundaryTruncatedText,
  type DetailMoreMenuItem,
  type DagJobMeta,
  type DagJobStatus,
} from '@canopy/ui-shared/components';
import {
  canResumeExecution,
  canRetryExecution,
  canRerunExecution,
  compactPipelineStatusReasonLabel,
  computeDagTiers,
  hasRerunReplayData,
  parseIsoToEpoch,
  runStatusGlyphState,
  STATUS_GLYPHS,
  statusBadgeClassName,
  statusBadgeTone,
  type BadgeTone,
  type ExecutionTreeNode,
  type PipelineStatusReason,
  type StatusBadgeTone,
  type StatusGlyphState,
} from '@canopy/ui-shared/lib';
import {
  EyeIcon,
  PipelineIcon,
  PlanModeIcon,
  RerunIcon,
} from '@canopy/ui-shared/icons';
import {
  CloseIcon as AppCatalogCloseIcon,
  MessageIcon as AppCatalogMessageIcon,
  FileIcon as AppCatalogFileIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  HookTriggerIndicator,
  type PipelineHookTriggerSource,
} from './PipelineQueuedCards';

export type PipelineRunStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'success'
  | 'failure'
  | 'cancelled';

export interface PipelineRunSummary {
  readonly id: string;
  readonly pipeline_id: string;
  readonly pipeline_name: string;
  readonly status: PipelineRunStatus;
  readonly status_reasons: readonly PipelineStatusReason[];
  readonly started_at: string;
  readonly project_id?: string;
  readonly worktree_id?: string;
  readonly planId?: string;
  readonly plan_modified?: boolean;
  readonly has_plan?: boolean;
  readonly has_report?: boolean;
  readonly rerun_source_id?: string;
  readonly parent_execution_id?: string;
  readonly hidden?: boolean;
  readonly trigger_source?: PipelineHookTriggerSource;
}

export interface PipelineRunJobDefinition {
  readonly name?: string;
  readonly needs: readonly string[];
  readonly steps: readonly { readonly id: string }[];
}

/**
 * The result shape needed to render one physical matrix variant.
 */
export interface PipelineRunJobResult {
  readonly status: string;
  readonly started_at?: string;
  readonly completed_at?: string;
  readonly steps: Readonly<
    Record<
      string,
      {
        readonly status: string;
      }
    >
  >;
}

export interface PipelineRunJobGroup {
  readonly kind: 'single' | 'matrix';
  readonly status: string;
  readonly variant_job_ids: readonly string[];
  readonly started_at?: string;
  readonly completed_at?: string;
  readonly resolved_max_parallel?: number;
}

const TERMINAL_VARIANT_STATUSES = new Set([
  'success',
  'failure',
  'cancelled',
  'skipped',
]);

/** `3 / 5 complete` for a matrix job, or `undefined` for ordinary jobs. */
function getMatrixVariantProgress(
  group: PipelineRunJobGroup | undefined,
  jobs: Readonly<Record<string, PipelineRunJobResult>>,
): string | undefined {
  if (group?.kind !== 'matrix') return undefined;
  const complete = group.variant_job_ids.filter((id) =>
    TERMINAL_VARIANT_STATUSES.has(jobs[id]?.status),
  ).length;
  return `${String(complete)} / ${String(group.variant_job_ids.length)} complete`;
}

/**
 * `3 succeeded · 1 failed · 1 running`.
 *
 * Counts read the actual **outcome** where it disagrees with status, so a
 * `continue_on_error` fan-out never reports its failed children as clean.
 */
function getMatrixVariantBreakdown(
  group: PipelineRunJobGroup | undefined,
  jobs: Readonly<Record<string, PipelineRunJobResult>>,
): string | undefined {
  if (group?.kind !== 'matrix' || group.variant_job_ids.length === 0) {
    return undefined;
  }
  const BUCKETS: Readonly<Record<string, string>> = {
    success: 'succeeded',
    failure: 'failed',
    running: 'running',
    restarting: 'running',
    paused: 'paused',
    queued: 'queued',
    waiting_for_capacity: 'queued',
    pending: 'queued',
    skipped: 'skipped',
    cancelled: 'cancelled',
  };
  const ORDER = [
    'succeeded',
    'failed',
    'running',
    'paused',
    'queued',
    'skipped',
    'cancelled',
  ];
  const counts = new Map<string, number>();
  for (const id of group.variant_job_ids) {
    const status = jobs[id]?.status;
    if (!status) continue;
    const label = BUCKETS[status];
    if (label === undefined) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = ORDER.filter((label) => (counts.get(label) ?? 0) > 0).map(
    (label) => `${String(counts.get(label))} ${label}`,
  );
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function toDagJobStatus(status: string | undefined): DagJobStatus | undefined {
  switch (status) {
    case 'pending':
    case 'running':
    case 'restarting':
    case 'success':
    case 'failure':
    case 'paused':
    case 'cancelled':
    case 'skipped':
      return status;
    default:
      return undefined;
  }
}

export interface PipelineRunExecutionState {
  readonly pipeline_snapshot: {
    readonly jobs: Readonly<Record<string, PipelineRunJobDefinition>>;
  };
  readonly jobs: Readonly<Record<string, PipelineRunJobResult>>;
  readonly job_groups: Readonly<Record<string, PipelineRunJobGroup>>;
  readonly event_name?: string;
  readonly inputs_persisted?: boolean;
  readonly rerun_context?: {
    readonly event_data?: {
      readonly task_ready?: { readonly task_text?: string };
      readonly plan_ready?: { readonly plan_text?: string };
    };
  };
  readonly trigger_source?: PipelineHookTriggerSource;
  readonly status_reasons?: readonly PipelineStatusReason[];
  readonly pending_pauses?: readonly {
    readonly id: string;
    readonly kind: 'input' | 'action';
    readonly job_id: string;
    readonly logical_job_id: string;
    readonly step_id: string;
    readonly request?: {
      readonly title?: string;
      readonly message?: string;
      readonly fields: readonly unknown[];
    };
  }[];
}

export interface PipelineRunPauseResponse {
  readonly checkpoint_id: string;
  readonly job_id: string;
  readonly step_id: string;
  readonly answers?: Readonly<Record<string, string | number | boolean>>;
}

export interface PipelineRunBreadcrumbEntry {
  readonly executionId: string;
  readonly label: string;
}

export type PipelineRunRenderSlot = (run: PipelineRunSummary) => ReactNode;

/**
 * Exported so the shared run DETAIL gates its Cancel chip on the same
 * predicate the rows do, rather than minting a third copy (desktop has one).
 */
export function isPipelineExecutionActiveStatus(
  status: PipelineRunStatus,
): boolean {
  return status === 'pending' || status === 'running' || status === 'paused';
}

/**
 * Execution status → shared status-badge tone. `pending` is a muted paused
 * chip so a queued run reads quieter than a paused one.
 */
function getPipelineExecutionStatusBadgeTone(status: PipelineRunStatus): {
  tone: StatusBadgeTone;
  muted: boolean;
} {
  switch (status) {
    case 'running':
      return { tone: 'active', muted: false };
    case 'success':
      return { tone: 'success', muted: false };
    case 'failure':
      return { tone: 'failed', muted: false };
    case 'cancelled':
    case 'paused':
      return { tone: 'paused', muted: false };
    default:
      return { tone: 'paused', muted: true };
  }
}

export function getPipelineExecutionStatusBadgeClassName(
  status: PipelineRunStatus,
): string {
  const { tone, muted } = getPipelineExecutionStatusBadgeTone(status);
  return statusBadgeClassName(tone, { muted });
}

/**
 * The execution status at the head of a run row, as the shared `Badge`'s
 * tone and quiet state; the badge's label is the raw status. Completed rows
 * pass `muted` to quiet it beside their deemphasized timestamp.
 */
export function pipelineRunStatusBadge(
  status: PipelineRunStatus,
  options: { readonly muted?: boolean } = {},
): { tone: BadgeTone; muted: boolean } {
  const { tone, muted } = getPipelineExecutionStatusBadgeTone(status);
  return {
    tone: statusBadgeTone(tone),
    muted: options.muted === true || muted,
  };
}

function getStepProgress(
  jobResult: PipelineRunJobResult | undefined,
  jobDefinition: PipelineRunJobDefinition,
): string | undefined {
  if (!jobResult) return undefined;
  const total = jobDefinition.steps.length;
  if (total === 0) return undefined;
  let completed = 0;
  for (const step of jobDefinition.steps) {
    const status = jobResult.steps[step.id]?.status;
    if (
      status === 'success' ||
      status === 'failure' ||
      status === 'cancelled' ||
      status === 'skipped'
    ) {
      completed++;
    }
  }
  return `${completed}/${total}`;
}

/** A run's jobs as the DAG progress bar draws them, from its execution state. */
export function pipelineRunDag(executionState: PipelineRunExecutionState): {
  tiers: string[][];
  jobs: Record<string, DagJobMeta>;
} {
  const jobDefinitions = executionState.pipeline_snapshot.jobs;
  const jobs: Record<string, DagJobMeta> = {};
  for (const [jobId, jobDefinition] of Object.entries(jobDefinitions)) {
    const group = executionState.job_groups?.[jobId];
    const result = executionState.jobs[group?.variant_job_ids[0] ?? jobId];
    jobs[jobId] = {
      jobId,
      name: jobDefinition.name ?? jobId,
      status: toDagJobStatus(group?.status ?? result?.status),
      startedAt: group?.started_at ?? result?.started_at,
      completedAt: group?.completed_at ?? result?.completed_at,
      stepProgress:
        group?.kind === 'matrix'
          ? undefined
          : getStepProgress(result, jobDefinition),
      variantProgress: getMatrixVariantProgress(group, executionState.jobs),
      variantBreakdown: getMatrixVariantBreakdown(group, executionState.jobs),
      maxParallel: group?.resolved_max_parallel,
    };
  }
  return { tiers: computeDagTiers(jobDefinitions), jobs };
}

export function PipelineRunDagProgressBar({
  executionState,
  muted = false,
  onJobClick,
}: {
  executionState: PipelineRunExecutionState;
  muted?: boolean;
  /** Omit when a job has nowhere to open: its dot then opens its card on press. */
  onJobClick?: (jobId: string) => void;
}): JSX.Element {
  const { tiers, jobs } = pipelineRunDag(executionState);
  return (
    <DagProgressBar
      tiers={tiers}
      jobs={jobs}
      muted={muted}
      onJobClick={onJobClick}
    />
  );
}

export function RerunLineageLabel({
  summary,
  summaryLookup,
  onOpenSource,
}: {
  summary: Pick<PipelineRunSummary, 'rerun_source_id'>;
  summaryLookup: Readonly<Record<string, PipelineRunSummary>>;
  onOpenSource: (executionId: string) => void;
}): JSX.Element | null {
  const sourceId = summary.rerun_source_id;
  if (!sourceId) return null;
  const sourceSummary = summaryLookup[sourceId];
  const label = sourceSummary?.pipeline_name ?? 'an earlier run';
  // It opens another run, so it reads as a link; the row must not also open.
  return (
    <div className="text-xs">
      <Button
        variant="link"
        onClick={(event): void => {
          event.stopPropagation();
          onOpenSource(sourceId);
        }}
        onKeyDown={(event): void => event.stopPropagation()}
      >
        Started over from {label}
      </Button>
    </div>
  );
}

const stopPropagation = (event: SyntheticEvent): void =>
  event.stopPropagation();

/**
 * A run's box, which opens the run anywhere it is pressed: the card is the
 * row, so its hover, click target and focus ring share one rounded edge. A
 * sub-workflow run sits in its parent's card as a plain row (a card inside a
 * card is the nesting layout.md rules out), and its section stops its clicks
 * and keys so they never also open the parent.
 */
function RunCard({
  nested,
  summary,
  onOpen,
  children,
  childrenSection,
}: {
  nested: boolean;
  summary: PipelineRunSummary;
  onOpen: () => void;
  children: ReactNode;
  childrenSection: ReactNode;
}): JSX.Element {
  const row = {
    'data-testid': `pipeline-run-card-${summary.id}`,
    // The raw status, for UI automation; the visible label is copy.
    'data-run-status': summary.status,
    'data-run-id': summary.id,
    onClick: onOpen,
  };
  const section =
    childrenSection === undefined ? null : (
      <div onClick={stopPropagation} onKeyDown={stopPropagation}>
        {childrenSection}
      </div>
    );
  if (nested) {
    return (
      <div className="py-2">
        <Stack gap="item">
          <CompositeListRow presentation="workflow-card" {...row}>
            <Stack gap="item">{children}</Stack>
          </CompositeListRow>
          {section}
        </Stack>
      </div>
    );
  }
  return (
    <Surface
      as={CompositeListRow}
      variant="subtle"
      interactive
      focusRing
      padding="default"
      gap="item"
      {...row}
    >
      {children}
      {section}
    </Surface>
  );
}

/**
 * The run's name, the line under it (the status glyph beside the state it
 * names, when the run was dispatched, any markers the host adds), then the
 * rerun link and job dots. The name, glyph and first action share the card's
 * left edge; the dots keep the 4px inset their scroller owns.
 */
function RunCardHeading({
  summary,
  hookTriggerSource,
  glyphState,
  stateLabel,
  markers,
  children,
}: {
  summary: PipelineRunSummary;
  hookTriggerSource: PipelineHookTriggerSource | undefined;
  glyphState: StatusGlyphState | null;
  stateLabel: string;
  markers?: ReactNode;
  children?: ReactNode;
}): JSX.Element {
  return (
    <Stack gap="tight" className="min-w-0">
      <div className="min-w-0 text-xs font-medium fg-primary">
        <WordBoundaryTruncatedText
          text={summary.pipeline_name}
          hoverTitle
          className="block"
        />
      </div>
      <Inline gap="tight" wrap>
        <Inline gap="tight">
          {glyphState !== null && <StatusGlyph state={glyphState} />}
          <span className="text-xs fg-secondary">{stateLabel}</span>
        </Inline>
        {parseIsoToEpoch(summary.started_at) !== null && (
          <span aria-hidden="true" className="text-xs fg-tertiary">
            ·
          </span>
        )}
        <PipelineDispatchedTime
          startedAt={summary.started_at}
          testId={`pipeline-run-dispatched-${summary.id}`}
        />
        <HookTriggerIndicator triggerSource={hookTriggerSource} />
        {summary.plan_modified === true && (
          <Badge tone="special">Plan updated</Badge>
        )}
        {markers}
      </Inline>
      {children}
    </Stack>
  );
}

/**
 * A ghost action has no edge, so its ink starts at the compact button's
 * 12px padding. Leading a row, it gives that back so its label sits on the
 * card's left edge (layout.md: judge by ink); its hover fill keeps 4px of the
 * card's 16px padding.
 */
const GHOST_LEAD_CLASS = '-ml-3';

/**
 * A trailing icon-only ghost draws its 14px glyph centered in a 28px circle,
 * 7px in from its edge. Ending a row, it gives back 8px so the glyph ends on
 * the card's right edge, matching the lead (1px past, the nearest step).
 */
const GHOST_TRAIL_CLASS = '-mr-2';

export function FollowUpButton({
  label,
  icon,
  onClick,
  disabled = false,
  dataTestId,
}: {
  label: string;
  icon: JSX.Element;
  onClick: () => void;
  disabled?: boolean;
  dataTestId?: string;
}): JSX.Element {
  return (
    <ExecutionActionButton
      label={label}
      ariaLabel={label}
      icon={icon}
      onClick={onClick}
      disabled={disabled}
      dataTestId={dataTestId}
    />
  );
}

export interface ActiveRunRowProps {
  summary: PipelineRunSummary;
  executionState?: PipelineRunExecutionState;
  cancellingId: string | null;
  resumingId: string | null;
  mutationPending?: boolean;
  onOpenDetail: () => void;
  /** Hosts that cannot stop a run omit it, and the Stop chip is not rendered. */
  onCancel?: (id: string) => void;
  /** Optional like `onCancel`: absent hides the Resume chip. */
  onResume?: (id: string, pauseResponses?: PipelineRunPauseResponse[]) => void;
  onJobClick: (jobId: string) => void;
  /** Optional like `onCancel`: absent hides the plan chip. */
  onOpenPlan?: (executionId: string) => void;
  summaryLookup: Readonly<Record<string, PipelineRunSummary>>;
  onOpenSource: (executionId: string) => void;
  renderAdvisorBadge?: PipelineRunRenderSlot;
  renderWatcherButton?: PipelineRunRenderSlot;
  childrenSection?: ReactNode;
  /** A sub-workflow run, drawn as a row inside its parent's card. */
  nested?: boolean;
}

export function ActiveRunRow({
  summary,
  executionState,
  cancellingId,
  resumingId,
  mutationPending = false,
  onOpenDetail,
  onCancel,
  onResume,
  onJobClick,
  onOpenPlan,
  summaryLookup,
  onOpenSource,
  renderAdvisorBadge,
  renderWatcherButton,
  childrenSection,
  nested = false,
}: ActiveRunRowProps): JSX.Element {
  const hookTriggerSource =
    summary.trigger_source ?? executionState?.trigger_source;
  const inputRequested =
    executionState?.pending_pauses?.some(
      (checkpoint) => checkpoint.kind === 'input',
    ) === true;
  const canResumeFromPreview =
    summary.status === 'paused' &&
    executionState !== undefined &&
    !inputRequested;
  // A run waiting on the user's input is the Needs you state; any other
  // pause names its reason (a usage limit, a sign-in) where it has one.
  const glyphState = runStatusGlyphState(summary.status, inputRequested);
  const stateLabel = inputRequested
    ? 'Needs input'
    : summary.status === 'paused'
      ? compactPipelineStatusReasonLabel(
          executionState?.status_reasons ?? summary.status_reasons,
        )
      : glyphState !== null
        ? STATUS_GLYPHS[glyphState].label
        : summary.status;
  const canOpenPlan = Boolean(summary.planId) && onOpenPlan !== undefined;
  const canStop =
    onCancel !== undefined && isPipelineExecutionActiveStatus(summary.status);
  const canResume = canResumeFromPreview && onResume !== undefined;
  const stopping = cancellingId === summary.id;
  const resuming = resumingId === summary.id;
  return (
    <RunCard
      nested={nested}
      summary={summary}
      onOpen={onOpenDetail}
      childrenSection={childrenSection}
    >
      <RunCardHeading
        summary={summary}
        hookTriggerSource={hookTriggerSource}
        glyphState={glyphState}
        stateLabel={stateLabel}
        markers={
          <>
            {renderAdvisorBadge?.(summary)}
            {renderWatcherButton?.(summary)}
          </>
        }
      >
        <RerunLineageLabel
          summary={summary}
          summaryLookup={summaryLookup}
          onOpenSource={onOpenSource}
        />
        {executionState && (
          <PipelineRunDagProgressBar
            executionState={executionState}
            onJobClick={onJobClick}
          />
        )}
      </RunCardHeading>
      {(canResume || canStop || canOpenPlan) && (
        <Inline gap="inline">
          {canResume && onResume !== undefined && (
            <ExecutionActionButton
              label="Resume"
              loading={resuming}
              loadingLabel="Resuming…"
              loadingSpinnerOnly
              ariaLabel="Resume"
              variant="ghost"
              className={GHOST_LEAD_CLASS}
              dataTestId={`pipeline-run-resume-${summary.id}`}
              onClick={(): void => onResume(summary.id)}
              disabled={mutationPending}
            />
          )}
          {canStop && onCancel !== undefined && (
            <ExecutionActionButton
              label="Stop"
              loading={stopping}
              loadingLabel="Stopping…"
              loadingSpinnerOnly
              ariaLabel="Stop workflow run"
              variant="ghost-destructive"
              className={canResume ? '' : GHOST_LEAD_CLASS}
              dataTestId={`pipeline-run-cancel-${summary.id}`}
              onClick={(): void => onCancel(summary.id)}
              disabled={mutationPending}
            />
          )}
          {canOpenPlan && onOpenPlan !== undefined && (
            <span className={`ml-auto inline-flex ${GHOST_TRAIL_CLASS}`}>
              <ExecutionActionButton
                label=""
                icon={<PlanModeIcon size="sm" />}
                onClick={() => onOpenPlan(summary.id)}
                dataTestId={`pipeline-run-plan-${summary.id}`}
                ariaLabel="Open plan"
                title="Open plan"
                variant="ghost"
                // Alone at the row's end, with room above and below.
                touchArea="expanded"
              />
            </span>
          )}
        </Inline>
      )}
    </RunCard>
  );
}

export interface CompletedRunRowProps {
  summary: PipelineRunSummary;
  executionState?: PipelineRunExecutionState;
  onOpenDetail: () => void;
  /**
   * The follow-up, plan, report, retry and start-over actions are optional
   * like `onDebugFailure`: a host that cannot perform one omits it and its
   * chip is not rendered.
   */
  onChatFollowUp?: (executionId: string) => void;
  onReportChatFollowUp?: (executionId: string) => void;
  onViewReport?: (executionId: string) => void;
  onPipelineFollowUp?: (executionId: string) => void;
  onOpenPlan?: (executionId: string) => void;
  onRetry?: (executionId: string) => void;
  onRerun?: (executionId: string) => void;
  /**
   * Optional: hosts with no App Advisor surface (the web portal) omit it and
   * the Debug chip is not rendered at all. A permanently disabled control is
   * the defect CAN-2865 removes, so absent must stay absent here.
   */
  onDebugFailure?: (executionId: string) => void;
  onResumePauseReason: () => void;
  onToggleHidden?: () => void;
  chatFollowUpDisabled?: boolean;
  onJobClick: (jobId: string) => void;
  retrying: boolean;
  rerunning: boolean;
  mutationPending?: boolean;
  debuggingFailureId: string | null;
  summaryLookup: Readonly<Record<string, PipelineRunSummary>>;
  onOpenSource: (executionId: string) => void;
  renderWatcherButton?: PipelineRunRenderSlot;
  childrenSection?: ReactNode;
  /** See {@link ActiveRunRowProps.nested}. */
  nested?: boolean;
}

export function CompletedRunRow({
  summary,
  executionState,
  onOpenDetail,
  onChatFollowUp,
  onReportChatFollowUp,
  onViewReport,
  onPipelineFollowUp,
  onOpenPlan,
  onRetry,
  onRerun,
  onDebugFailure,
  onResumePauseReason,
  onToggleHidden,
  chatFollowUpDisabled = false,
  onJobClick,
  retrying,
  rerunning,
  mutationPending = false,
  debuggingFailureId,
  summaryLookup,
  onOpenSource,
  renderWatcherButton,
  childrenSection,
  nested = false,
}: CompletedRunRowProps): JSX.Element {
  const canResume = canResumeExecution(summary);
  const canRetry = onRetry !== undefined && canRetryExecution(summary);
  const canRerun = onRerun !== undefined && canRerunExecution(summary);
  const canDebug = onDebugFailure !== undefined && summary.status === 'failure';
  const hasPlan = summary.has_plan === true;
  const hasReport = summary.has_report === true;
  // A successful run's report is its result, so View report leads; a failed
  // run leads with Debug and keeps the report in More.
  const reportLeads = !canDebug && hasReport && onViewReport !== undefined;
  const rerunSupported = hasRerunReplayData(executionState);
  const hidden = summary.hidden === true;
  const hookTriggerSource =
    summary.trigger_source ?? executionState?.trigger_source;
  const pauseReasonLabel = compactPipelineStatusReasonLabel(
    executionState?.status_reasons ?? summary.status_reasons,
  );
  const glyphState = runStatusGlyphState(summary.status);

  const moreItems: DetailMoreMenuItem[] = [];
  if (hasPlan && onChatFollowUp !== undefined) {
    moreItems.push({
      id: 'plan-chat',
      label: `${CHAT_UNIT_LABEL} about the plan`,
      icon: <AppCatalogMessageIcon size="sm" />,
      testId: `pipeline-run-chat-follow-up-${summary.id}`,
      onSelect: () => onChatFollowUp(summary.id),
      disabled: chatFollowUpDisabled,
    });
  }
  if (hasPlan && onPipelineFollowUp !== undefined) {
    moreItems.push({
      id: 'plan-workflow',
      label: 'Run a workflow on the plan',
      icon: <PipelineIcon />,
      testId: `pipeline-run-pipeline-follow-up-${summary.id}`,
      onSelect: () => onPipelineFollowUp(summary.id),
    });
  }
  if (hasPlan && summary.planId && onOpenPlan !== undefined) {
    moreItems.push({
      id: 'open-plan',
      label: 'Open plan',
      icon: <PlanModeIcon size="sm" />,
      testId: `pipeline-run-plan-${summary.id}`,
      onSelect: () => onOpenPlan(summary.id),
    });
  }
  if (hasReport && onReportChatFollowUp !== undefined) {
    moreItems.push({
      id: 'report-chat',
      label: `${CHAT_UNIT_LABEL} about the report`,
      icon: <AppCatalogMessageIcon size="sm" />,
      testId: `pipeline-run-report-follow-up-${summary.id}`,
      onSelect: () => onReportChatFollowUp(summary.id),
      disabled: chatFollowUpDisabled,
    });
  }
  if (hasReport && !reportLeads && onViewReport !== undefined) {
    moreItems.push({
      id: 'view-report',
      label: 'View report',
      icon: <AppCatalogFileIcon size="sm" aria-hidden="true" />,
      testId: `pipeline-run-view-report-${summary.id}`,
      onSelect: () => onViewReport(summary.id),
    });
  }
  if (canRerun && onRerun !== undefined) {
    moreItems.push({
      id: 'start-over',
      label: rerunning ? 'Starting over…' : 'Start over',
      icon: <RerunIcon size="sm" />,
      testId: `pipeline-run-rerun-${summary.id}`,
      onSelect: () => onRerun(summary.id),
      disabled: rerunning || mutationPending || !rerunSupported,
      reason: rerunSupported
        ? undefined
        : "This run didn't keep its inputs, so it can't start over.",
    });
  }
  if (onToggleHidden !== undefined) {
    moreItems.push({
      id: 'toggle-hidden',
      label: hidden ? 'Show run' : 'Dismiss',
      icon: hidden ? <EyeIcon /> : <AppCatalogCloseIcon size="sm" />,
      testId: `pipeline-run-toggle-hidden-${summary.id}`,
      onSelect: onToggleHidden,
      separatorBefore: true,
    });
  }

  // Every action is a ghost (buttons.md: a repeated row action on a raised
  // surface). Order carries the next step: Debug or View report leads when
  // present; otherwise the resume chip or Try again does.
  const ghostLeads = !canDebug && !reportLeads;
  const hasActions =
    canDebug ||
    reportLeads ||
    canResume ||
    canRetry ||
    rerunning ||
    moreItems.length > 0;

  return (
    <RunCard
      nested={nested}
      summary={summary}
      onOpen={onOpenDetail}
      childrenSection={childrenSection}
    >
      <RunCardHeading
        summary={summary}
        hookTriggerSource={hookTriggerSource}
        glyphState={glyphState}
        stateLabel={
          glyphState !== null ? STATUS_GLYPHS[glyphState].label : summary.status
        }
        markers={renderWatcherButton?.(summary)}
      >
        <RerunLineageLabel
          summary={summary}
          summaryLookup={summaryLookup}
          onOpenSource={onOpenSource}
        />
        {executionState && (
          <PipelineRunDagProgressBar
            executionState={executionState}
            muted={summary.status !== 'failure'}
            onJobClick={onJobClick}
          />
        )}
      </RunCardHeading>
      {hasActions && (
        <Inline gap="inline">
          {canDebug && onDebugFailure !== undefined && (
            <ExecutionActionButton
              label="Debug"
              loading={debuggingFailureId === summary.id}
              loadingLabel="Debugging…"
              loadingSpinnerOnly
              onClick={() => onDebugFailure(summary.id)}
              disabled={
                debuggingFailureId !== null && debuggingFailureId !== summary.id
              }
              dataTestId={`pipeline-run-debug-failure-${summary.id}`}
              ariaLabel={`Debug with ${ORCHESTRATOR_LABEL}`}
              variant="ghost"
              className={GHOST_LEAD_CLASS}
            />
          )}
          {reportLeads && onViewReport !== undefined && (
            <ExecutionActionButton
              label="View report"
              onClick={() => onViewReport(summary.id)}
              dataTestId={`pipeline-run-view-report-${summary.id}`}
              ariaLabel={`View report for ${summary.pipeline_name}`}
              variant="ghost"
              className={GHOST_LEAD_CLASS}
            />
          )}
          {canResume && (
            <ExecutionActionButton
              label={pauseReasonLabel}
              onClick={onResumePauseReason}
              dataTestId={`pipeline-run-needs-input-${summary.id}`}
              ariaLabel={`${pauseReasonLabel}: open the paused run`}
              variant="ghost"
              className={ghostLeads ? GHOST_LEAD_CLASS : ''}
            />
          )}
          {canRetry && !rerunning && onRetry !== undefined && (
            <ExecutionActionButton
              label="Try again"
              loading={retrying}
              loadingLabel="Trying again…"
              loadingSpinnerOnly
              onClick={() => onRetry(summary.id)}
              disabled={mutationPending}
              dataTestId={`pipeline-run-retry-${summary.id}`}
              ariaLabel={`Try again for ${summary.pipeline_name}`}
              variant="ghost"
              className={ghostLeads && !canResume ? GHOST_LEAD_CLASS : ''}
            />
          )}
          {/* Start over runs from the More menu; while it works, its busy
              button stands where Try again was. */}
          {rerunning && (
            <ExecutionActionButton
              label="Start over"
              loading
              loadingLabel="Starting over…"
              onClick={() => undefined}
              dataTestId={`pipeline-run-rerunning-${summary.id}`}
              ariaLabel={`Start over for ${summary.pipeline_name}`}
              variant="ghost"
              className={ghostLeads && !canResume ? GHOST_LEAD_CLASS : ''}
            />
          )}
          {/* The menu portals, so its clicks and keys still bubble
              through React to the row and would open the run. */}
          <span
            className={`ml-auto inline-flex ${GHOST_TRAIL_CLASS}`}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <DetailMoreMenu
              name={summary.pipeline_name}
              items={moreItems}
              variant="ghost"
              placement="bottom-right"
              triggerTestId={`pipeline-run-more-${summary.id}`}
              menuTestId={`pipeline-run-more-menu-${summary.id}`}
            />
          </span>
        </Inline>
      )}
    </RunCard>
  );
}

export interface PipelineRunTreeRowProps {
  node: ExecutionTreeNode<PipelineRunSummary>;
  expandedIds: ReadonlySet<string>;
  onToggleExpand: (id: string) => void;
  statesById: Readonly<Record<string, PipelineRunExecutionState | undefined>>;
  cancellingId: string | null;
  resumingId: string | null;
  onOpenDetail: (
    rootId: string,
    viewStack: readonly PipelineRunBreadcrumbEntry[],
    jobId?: string,
  ) => void;
  /** See {@link ActiveRunRowProps.onCancel}. */
  onCancel?: (id: string) => void;
  /** See {@link ActiveRunRowProps.onResume}. */
  onResume?: (id: string, pauseResponses?: PipelineRunPauseResponse[]) => void;
  /**
   * The follow-up, plan, report, retry and start-over actions: see
   * {@link CompletedRunRowProps.onChatFollowUp}.
   */
  onChatFollowUp?: (id: string) => void;
  onReportChatFollowUp?: (id: string) => void;
  onViewReport?: (id: string) => void;
  onPipelineFollowUp?: (id: string) => void;
  onOpenPlan?: (id: string) => void;
  onRetry?: (id: string) => void;
  onRerun?: (id: string) => void;
  /** See {@link CompletedRunRowProps.onDebugFailure}. */
  onDebugFailure?: (id: string) => void;
  onToggleHidden?: (id: string, hidden: boolean) => void;
  chatFollowUpDisabled: boolean;
  retryingIds: ReadonlySet<string>;
  rerunningIds: ReadonlySet<string>;
  mutatingPendingIds?: ReadonlySet<string>;
  debuggingFailureId: string | null;
  summaryLookup: Readonly<Record<string, PipelineRunSummary>>;
  onOpenSource: (executionId: string) => void;
  parentChain: readonly PipelineRunBreadcrumbEntry[];
  renderAdvisorBadge?: PipelineRunRenderSlot;
  renderWatcherButton?: PipelineRunRenderSlot;
}

export function PipelineRunTreeRow({
  node,
  expandedIds,
  onToggleExpand,
  statesById,
  cancellingId,
  resumingId,
  onOpenDetail,
  onCancel,
  onResume,
  onChatFollowUp,
  onReportChatFollowUp,
  onViewReport,
  onPipelineFollowUp,
  onOpenPlan,
  onRetry,
  onRerun,
  onDebugFailure,
  onToggleHidden,
  chatFollowUpDisabled,
  retryingIds,
  rerunningIds,
  mutatingPendingIds,
  debuggingFailureId,
  summaryLookup,
  onOpenSource,
  parentChain,
  renderAdvisorBadge,
  renderWatcherButton,
}: PipelineRunTreeRowProps): JSX.Element {
  const { summary, children } = node;
  const isExpanded = expandedIds.has(summary.id);
  const isActive = isPipelineExecutionActiveStatus(summary.status);
  const isRoot = parentChain.length === 0;
  const viewStack =
    parentChain.length === 0
      ? []
      : [
          ...parentChain.slice(1),
          { executionId: summary.id, label: summary.pipeline_name },
        ];
  const rootId =
    parentChain.length === 0 ? summary.id : parentChain[0].executionId;
  const childParentChain = [
    ...parentChain,
    { executionId: summary.id, label: summary.pipeline_name },
  ];
  const childrenSection =
    children.length > 0 ? (
      <Disclosure
        label={`${children.length} sub-workflow${children.length !== 1 ? 's' : ''}`}
        open={isExpanded}
        onOpenChange={() => onToggleExpand(summary.id)}
      >
        <RunStepTimeline>
          {children.map((child) => (
            <PipelineRunTreeRow
              key={child.summary.id}
              node={child}
              expandedIds={expandedIds}
              onToggleExpand={onToggleExpand}
              statesById={statesById}
              cancellingId={cancellingId}
              resumingId={resumingId}
              onOpenDetail={onOpenDetail}
              onCancel={onCancel}
              onResume={onResume}
              onChatFollowUp={onChatFollowUp}
              onReportChatFollowUp={onReportChatFollowUp}
              onViewReport={onViewReport}
              onPipelineFollowUp={onPipelineFollowUp}
              onOpenPlan={onOpenPlan}
              onRetry={onRetry}
              onRerun={onRerun}
              onDebugFailure={onDebugFailure}
              onToggleHidden={onToggleHidden}
              chatFollowUpDisabled={chatFollowUpDisabled}
              retryingIds={retryingIds}
              rerunningIds={rerunningIds}
              mutatingPendingIds={mutatingPendingIds}
              debuggingFailureId={debuggingFailureId}
              summaryLookup={summaryLookup}
              onOpenSource={onOpenSource}
              parentChain={childParentChain}
              renderAdvisorBadge={renderAdvisorBadge}
              renderWatcherButton={renderWatcherButton}
            />
          ))}
        </RunStepTimeline>
      </Disclosure>
    ) : undefined;
  const openDetail = (): void => onOpenDetail(rootId, viewStack);
  const openJob = (jobId: string): void =>
    onOpenDetail(rootId, viewStack, jobId);
  return (
    <div>
      {isActive ? (
        <ActiveRunRow
          summary={summary}
          executionState={statesById[summary.id]}
          cancellingId={cancellingId}
          resumingId={resumingId}
          mutationPending={mutatingPendingIds?.has(summary.id) === true}
          onOpenDetail={openDetail}
          onCancel={onCancel}
          onResume={onResume}
          onJobClick={openJob}
          onOpenPlan={onOpenPlan}
          summaryLookup={summaryLookup}
          onOpenSource={onOpenSource}
          renderAdvisorBadge={renderAdvisorBadge}
          renderWatcherButton={renderWatcherButton}
          childrenSection={childrenSection}
          nested={!isRoot}
        />
      ) : (
        <CompletedRunRow
          summary={summary}
          executionState={statesById[summary.id]}
          onOpenDetail={openDetail}
          onChatFollowUp={onChatFollowUp}
          onReportChatFollowUp={onReportChatFollowUp}
          onViewReport={onViewReport}
          onPipelineFollowUp={onPipelineFollowUp}
          onOpenPlan={onOpenPlan}
          onRetry={onRetry}
          onRerun={onRerun}
          onDebugFailure={onDebugFailure}
          onResumePauseReason={openDetail}
          onToggleHidden={
            isRoot && onToggleHidden
              ? (): void => onToggleHidden(summary.id, !summary.hidden)
              : undefined
          }
          chatFollowUpDisabled={chatFollowUpDisabled}
          onJobClick={openJob}
          retrying={retryingIds.has(summary.id)}
          rerunning={rerunningIds.has(summary.id)}
          mutationPending={mutatingPendingIds?.has(summary.id) === true}
          debuggingFailureId={debuggingFailureId}
          summaryLookup={summaryLookup}
          onOpenSource={onOpenSource}
          renderWatcherButton={renderWatcherButton}
          childrenSection={childrenSection}
          nested={!isRoot}
        />
      )}
    </div>
  );
}
