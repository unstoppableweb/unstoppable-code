import { Tooltip } from '@canopy/ui-shared/components';

import { useState, type JSX } from 'react';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import { formatTimingTimestamp } from '@/lib/pipelineTiming';
import { buildEventInputs } from '@/lib/pipelineDetailsView';
import { ChevronIcon, HookIcon } from '@canopy/ui-shared/icons';
import { PipelineTimer } from '../PipelineTimer';
import {
  Badge,
  Divider,
  Fact,
  FactList,
  Surface,
} from '@canopy/ui-shared/components';
import { pipelineStatusBadge } from '../utils';
import { KeyValueTable } from './PipelineStepDetailParts';
import { Button } from '@canopy/ui-shared/components';

function SummaryField({
  label,
  children,
}: {
  label: string;
  children: JSX.Element | string;
}): JSX.Element {
  const text = typeof children === 'string' ? children : undefined;
  return (
    <div
      className="min-w-0"
      data-testid={`pipeline-summary-field-${label.toLowerCase()}`}
    >
      <div className="truncate text-3xs font-medium fg-secondary">{label}</div>
      <Tooltip
        replayBlock
        label={text}
        clamp={false}
        disabled={!text}
        className="min-w-0 max-w-full"
        allowShrink
      >
        <span
          tabIndex={0}
          className={`mt-0.5 text-s fg-primary/80 ${
            text === undefined ? 'whitespace-nowrap' : 'truncate'
          }`}
          data-testid="pipeline-summary-field-value"
        >
          {children}
        </span>
      </Tooltip>
    </div>
  );
}

export function PipelineSummaryBar({
  state,
  completedSlot,
}: {
  state: ExecutionState;
  completedSlot?: JSX.Element;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const eventInputs = buildEventInputs(state);
  const eventInputEntries = Object.entries(eventInputs);
  const hookTrigger =
    state.trigger_source?.kind === 'hook' ? state.trigger_source : undefined;
  const planUpdated =
    state.plan_hash_before !== undefined &&
    state.plan_hash_after !== undefined &&
    state.plan_hash_before !== state.plan_hash_after;

  return (
    <Surface
      gap="item"
      variant="subtle"
      padding="default"
      className="@container"
      data-testid="pipeline-summary-bar"
    >
      <div
        className="grid grid-cols-1 gap-x-4 gap-y-3 @xs:grid-cols-2 @2xl:grid-cols-4"
        data-testid="pipeline-summary-fields"
      >
        <SummaryField label="Status">
          <span className="flex flex-wrap items-center gap-1.5">
            <Badge {...pipelineStatusBadge(state.status)}>{state.status}</Badge>
            {planUpdated && <Badge tone="special">Plan updated</Badge>}
          </span>
        </SummaryField>
        <SummaryField label="Duration">
          <PipelineTimer
            identity={`summary:${state.id}`}
            kind="execution"
            status={state.status}
            startedAt={state.started_at}
            completedAt={state.completed_at}
            pausedAt={state.paused_at}
            pausedMs={state.paused_ms}
          />
        </SummaryField>
        <SummaryField label="Started">
          {formatTimingTimestamp(state.started_at)}
        </SummaryField>
        <SummaryField label="Completed">
          {completedSlot ??
            (state.completed_at
              ? formatTimingTimestamp(state.completed_at)
              : '—')}
        </SummaryField>
      </div>

      <Button
        className="self-start"
        variant="ghost"
        size="compact"
        onClick={(): void => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        data-testid="pipeline-summary-more"
      >
        <ChevronIcon open={expanded} />
        More details
      </Button>

      {expanded && (
        <div className="">
          <Divider />
          <div className="pt-3">
            <FactList
              layout="stacked"
              size="s"
              rowGap="3"
              labelTone="secondary"
              dataTestId="pipeline-summary-details"
            >
              <Fact label="Trigger">{state.event_name ?? 'unknown'}</Fact>
              <Fact label="Working directory" mono>
                {state.cwd}
              </Fact>
              {hookTrigger && (
                <Fact label="Triggered by hook" fit="inline">
                  <HookIcon size="sm" className="fg-secondary/80" />
                  <span>
                    {hookTrigger.hook_label} ·{' '}
                    {formatTimingTimestamp(hookTrigger.triggered_at)}
                  </span>
                </Fact>
              )}
              {state.initiator?.kind === 'webhook' && (
                <Fact label="Started by" dataTestId="pipeline-summary-webhook">
                  {`Webhook · ${state.initiator.bindingName ?? state.initiator.bindingId}`}
                </Fact>
              )}
              {state.initiator?.kind === 'webhook' && (
                <Fact label="Webhook request ID" mono>
                  {state.initiator.runId}
                </Fact>
              )}
              {state.pipeline_snapshot.description && (
                <Fact label="Description">
                  {state.pipeline_snapshot.description}
                </Fact>
              )}
              <Fact label="Workflow ID" mono>
                {state.pipeline_id}
              </Fact>
              <Fact label="Execution ID" mono>
                {state.id}
              </Fact>
              {eventInputEntries.length > 0 && (
                <Fact label="Event inputs">
                  <KeyValueTable values={eventInputs} />
                </Fact>
              )}
            </FactList>
          </div>
        </div>
      )}
    </Surface>
  );
}
