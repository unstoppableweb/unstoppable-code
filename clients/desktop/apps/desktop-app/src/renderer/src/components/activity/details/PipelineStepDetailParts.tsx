import { Tooltip } from '@canopy/ui-shared/components';
import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import {
  formatTimingTimestamp,
  type PipelineTimingKind,
  type PipelineTimingSource,
  type PipelineTimingStatus,
} from '@/lib/pipelineTiming';
import type {
  NormalizedStep,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import { PipelineTimer } from '../PipelineTimer';
import {
  Stack,
  Disclosure,
  SegmentedControl,
  Surface,
} from '@canopy/ui-shared/components';

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return String(value);
  }
  return JSON.stringify(value);
}

export function KeyValueTable({
  values,
}: {
  values: Record<string, unknown> | undefined;
}): JSX.Element | null {
  const entries = Object.entries(values ?? {});
  if (entries.length === 0) {
    return null;
  }

  return (
    <Surface
      variant="sunken"
      corner="8"
      className="@container overflow-hidden"
      data-testid="pipeline-key-value-table"
    >
      {entries.map(([key, value]) => {
        const text = stringifyValue(value);
        return (
          <Surface
            key={key}
            variant="section"
            boundary="between-rows"
            padding="section-compact"
            data-testid="pipeline-key-value-row"
          >
            <div className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-0.5 text-s @xs:grid-cols-[minmax(120px,180px)_minmax(0,1fr)]">
              <Tooltip
                whenClipped
                replayBlock
                label={key}
                clamp={false}
                disabled={!key}
                className="min-w-0 max-w-full"
                allowShrink
              >
                <span
                  tabIndex={0}
                  className="block truncate font-mono text-2xs fg-secondary"
                >
                  {key}
                </span>
              </Tooltip>
              <div className="min-w-0 break-words font-mono text-2xs fg-primary/80">
                {text}
              </div>
            </div>
          </Surface>
        );
      })}
    </Surface>
  );
}

export function DetailSection({
  title,
  content,
  collapsible = false,
  defaultOpen = true,
  headerAction,
}: {
  title: ReactNode;
  content: JSX.Element | null;
  collapsible?: boolean;
  defaultOpen?: boolean;
  headerAction?: ReactNode;
}): JSX.Element | null {
  const [open, setOpen] = useState(defaultOpen);
  if (!content) {
    return null;
  }

  if (!collapsible) {
    return (
      <Stack gap="inline">
        <div className="flex items-center justify-between gap-2 text-xs font-medium fg-secondary">
          <span className="min-w-0">{title}</span>
          {headerAction ? (
            <span className="flex shrink-0 items-center">{headerAction}</span>
          ) : null}
        </div>
        {content}
      </Stack>
    );
  }

  return (
    <div className="relative">
      <Disclosure open={open} onOpenChange={setOpen} label={title}>
        {content}
      </Disclosure>
      {headerAction ? (
        <span className="absolute right-0 top-0 flex items-center text-xs font-medium fg-secondary">
          {headerAction}
        </span>
      ) : null}
    </div>
  );
}

type ShellCommandViewMode = 'resolved' | 'template';

export function ShellCommandContent({
  step,
  stepResult,
}: {
  step: NormalizedStep;
  stepResult: StepResult | undefined;
}): JSX.Element | null {
  const templateRun = step.run;
  const resolvedRun = stepResult?.resolved_run;
  const hasResolvedRun = resolvedRun !== undefined && resolvedRun.length > 0;
  const hasDistinctResolvedRun = hasResolvedRun && resolvedRun !== templateRun;
  const [viewMode, setViewMode] = useState<ShellCommandViewMode>('resolved');

  useEffect((): void => {
    setViewMode(hasDistinctResolvedRun ? 'resolved' : 'template');
  }, [hasDistinctResolvedRun, resolvedRun, templateRun]);

  if (!templateRun) {
    return null;
  }

  const effectiveViewMode = hasDistinctResolvedRun ? viewMode : 'template';
  const command =
    effectiveViewMode === 'resolved' && hasDistinctResolvedRun
      ? resolvedRun
      : templateRun;

  return (
    <Surface variant="sunken" corner="8" className="overflow-hidden">
      <Surface
        variant="section"
        boundary="bottom"
        gap="inline"
        direction="row"
        padding="section-compact"
        className="flex-wrap items-center justify-between"
      >
        <div className="text-2xs font-medium fg-secondary">Shell</div>
        <div className="flex items-center gap-2">
          {hasDistinctResolvedRun && (
            <SegmentedControl
              label="Shell command source"
              width="content"
              value={effectiveViewMode}
              onChange={setViewMode}
              options={[
                { value: 'resolved', label: 'Interpolated' },
                { value: 'template', label: 'Template' },
              ]}
            />
          )}
          <div className="font-mono text-2xs fg-secondary">{step.shell}</div>
        </div>
      </Surface>
      <CodeBlock
        variant="log-tail"
        size="2xs"
        wrap="words"
        tone="soft"
        replay="block"
        className="max-h-80"
      >
        {command}
      </CodeBlock>
    </Surface>
  );
}

function TimingField({
  label,
  value,
  compact = false,
}: {
  label: string;
  value: string | JSX.Element;
  compact?: boolean;
}): JSX.Element {
  const text = typeof value === 'string' ? value : undefined;
  return (
    <div
      className="flex min-w-0 flex-col gap-1"
      data-testid="pipeline-timing-field"
    >
      <div
        className={`truncate fg-secondary ${compact ? 'text-3xs' : 'text-xs'}`}
      >
        {label}
      </div>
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
          className={`fg-primary/80 ${compact ? 'text-2xs' : 'text-s'} ${
            text === undefined ? 'whitespace-nowrap' : 'truncate'
          }`}
          data-testid="pipeline-timing-field-value"
        >
          {value}
        </span>
      </Tooltip>
    </div>
  );
}

export function TimingSummaryGrid({
  identity,
  kind,
  status,
  startedAt,
  completedAt,
  source = 'current',
  compact = false,
}: {
  identity: string;
  kind: PipelineTimingKind;
  status: PipelineTimingStatus;
  startedAt?: string;
  completedAt?: string;
  source?: PipelineTimingSource;
  compact?: boolean;
}): JSX.Element {
  return (
    <div className="@container min-w-0 flex-1">
      <div
        className={`grid grid-cols-1 gap-3 ${
          compact
            ? '@3xs:grid-cols-2 @sm:grid-cols-3'
            : '@xs:grid-cols-2 @lg:grid-cols-3'
        }`}
        data-testid="pipeline-timing-grid"
      >
        <TimingField
          label="Started"
          value={formatTimingTimestamp(startedAt)}
          compact={compact}
        />
        <TimingField
          label="Completed"
          value={formatTimingTimestamp(completedAt)}
          compact={compact}
        />
        <TimingField
          label="Duration"
          value={
            <PipelineTimer
              identity={`${identity}:duration`}
              kind={kind}
              status={status}
              startedAt={startedAt}
              completedAt={completedAt}
              source={source}
            />
          }
          compact={compact}
        />
      </div>
    </div>
  );
}

export function TimingSummaryCard({
  title,
  identity,
  kind,
  status,
  startedAt,
  completedAt,
  source = 'current',
}: {
  title: string;
  identity: string;
  kind: PipelineTimingKind;
  status: PipelineTimingStatus;
  startedAt?: string;
  completedAt?: string;
  source?: PipelineTimingSource;
}): JSX.Element {
  return (
    <Surface variant="subtle" gap="inline" padding="compact">
      <div className="text-2xs font-medium fg-secondary">{title}</div>
      <TimingSummaryGrid
        identity={identity}
        kind={kind}
        status={status}
        startedAt={startedAt}
        completedAt={completedAt}
        source={source}
      />
    </Surface>
  );
}
