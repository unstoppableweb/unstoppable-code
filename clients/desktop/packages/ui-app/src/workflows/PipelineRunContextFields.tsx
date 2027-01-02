import { useId, type JSX } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import {
  ChoiceList,
  ChoiceField,
  Notice,
  NoticeButton,
  SegmentedControl,
  Select,
  type SelectOption,
  FieldError,
} from '@canopy/ui-shared/components';
import { NO_PROJECT_LABEL } from './workflow-run-model';

export type PipelineRunLocation = 'global' | 'current-task';

export const PIPELINE_RUN_CONTEXT_COPY = {
  runIn: 'Run in',
  noProject: NO_PROJECT_LABEL,
  currentTask: 'Current task',
  currentTaskUnavailable: 'Open a compatible task to run this pipeline there.',
  owner: 'Owner',
  ownerHelper: "This run appears in the owner's Runs list.",
  ownersLoading: 'Loading owners…',
  ownersFailed: "Couldn't load owners.",
  retry: 'Try again',
  ownerStale: 'Choose an available owner.',
  ownerPlaceholder: 'Choose an owner',
  runOn: 'Run on',
  thisComputer: 'This computer',
  thisComputerDetail: "Runs with this computer's tools and settings.",
  cloud: 'Cloud',
  cloudDetail: 'Runs in the cloud, even while this computer is off.',
  cloudSourceUnavailable:
    "Only shared, curated and a task's project workflows can run in the cloud for now.",
  cloudDestinationUnavailable: `Cloud runs need ${NO_PROJECT_LABEL} or a task's Git worktree. Choose ${NO_PROJECT_LABEL}, or run on this computer.`,
} as const;

export type PipelineRunOn = 'local' | 'cloud';

export interface PipelineRunOnField {
  readonly capabilities: Pick<CanopyCapabilities, 'pipelineCloudRuns'>;
  readonly value: PipelineRunOn;
  readonly onChange: (value: PipelineRunOn) => void;
  readonly cloudUnavailableReason?: string;
  readonly cloudBlockedReason?: string;
}

export type PipelineRunOwnerField =
  | { readonly kind: 'fixed'; readonly label: string }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly onRetry: () => void }
  | {
      readonly kind: 'choose';
      readonly options: readonly SelectOption[];
      readonly value: string | null;
      readonly onChange: (value: string) => void;
      readonly stale: boolean;
    };

export interface PipelineRunLocationField {
  readonly value: PipelineRunLocation;
  readonly onChange: (value: PipelineRunLocation) => void;
  readonly currentTaskUnavailable: boolean;
}

export interface PipelineRunContextFieldsProps {
  readonly location?: PipelineRunLocationField;
  readonly runOn?: PipelineRunOnField;
  readonly owner?: PipelineRunOwnerField;
  readonly disabled?: boolean;
}

export function PipelineRunContextFields({
  location,
  runOn: runOnField,
  owner,
  disabled = false,
}: PipelineRunContextFieldsProps): JSX.Element | null {
  const ownerLabelId = useId();
  const ownerHelperId = useId();
  const runOn =
    runOnField?.capabilities.pipelineCloudRuns === true ? runOnField : null;
  if (!location && !runOn && !owner) return null;
  return (
    <div
      className="flex flex-col gap-4"
      data-testid="pipeline-run-context-fields"
    >
      {location ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-s font-medium fg-primary">
            {PIPELINE_RUN_CONTEXT_COPY.runIn}
          </span>
          <SegmentedControl<PipelineRunLocation>
            label={PIPELINE_RUN_CONTEXT_COPY.runIn}
            value={location.value}
            onChange={location.onChange}
            disabled={disabled}
            width="fill"
            dataTestId="pipeline-run-location"
            options={[
              {
                value: 'global',
                label: PIPELINE_RUN_CONTEXT_COPY.noProject,
                dataTestId: 'pipeline-run-location-global',
              },
              {
                value: 'current-task',
                label: PIPELINE_RUN_CONTEXT_COPY.currentTask,
                dataTestId: 'pipeline-run-location-current-task',
                unavailable: location.currentTaskUnavailable,
                ...(location.currentTaskUnavailable
                  ? {
                      tooltip: PIPELINE_RUN_CONTEXT_COPY.currentTaskUnavailable,
                    }
                  : {}),
              },
            ]}
          />
          {location.currentTaskUnavailable ? (
            <p className="text-xs fg-tertiary">
              {PIPELINE_RUN_CONTEXT_COPY.currentTaskUnavailable}
            </p>
          ) : null}
        </div>
      ) : null}
      {runOn ? <RunOnControl runOn={runOn} disabled={disabled} /> : null}
      {owner ? (
        <div className="flex flex-col gap-1.5">
          <span id={ownerLabelId} className="text-s font-medium fg-primary">
            {PIPELINE_RUN_CONTEXT_COPY.owner}
          </span>
          <OwnerControl
            owner={owner}
            disabled={disabled}
            labelId={ownerLabelId}
            helperId={ownerHelperId}
          />
          <p id={ownerHelperId} className="text-xs fg-tertiary">
            {PIPELINE_RUN_CONTEXT_COPY.ownerHelper}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function RunOnControl({
  runOn,
  disabled,
}: {
  runOn: PipelineRunOnField;
  disabled: boolean;
}): JSX.Element {
  const labelId = useId();
  const unavailable = runOn.cloudUnavailableReason;
  const value: PipelineRunOn =
    unavailable === undefined ? runOn.value : 'local';
  const blocked = value === 'cloud' ? runOn.cloudBlockedReason : undefined;
  const choose = (next: PipelineRunOn): void => {
    if (next !== value) runOn.onChange(next);
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span id={labelId} className="text-s font-medium fg-primary">
        {PIPELINE_RUN_CONTEXT_COPY.runOn}
      </span>
      <ChoiceList
        kind="radio"
        aria-label={PIPELINE_RUN_CONTEXT_COPY.runOn}
        data-testid="pipeline-run-on"
      >
        <ChoiceField
          layout="row"
          kind="radio"
          checked={value === 'local'}
          disabled={disabled}
          onChange={(): void => choose('local')}
          data-testid="pipeline-run-on-local"
          label={
            <>
              <span className="block">
                {PIPELINE_RUN_CONTEXT_COPY.thisComputer}
              </span>
              <span className="block text-xs fg-secondary">
                {PIPELINE_RUN_CONTEXT_COPY.thisComputerDetail}
              </span>
            </>
          }
        />
        <ChoiceField
          layout="row"
          kind="radio"
          checked={value === 'cloud'}
          disabled={disabled || unavailable !== undefined}
          onChange={(): void => choose('cloud')}
          data-testid="pipeline-run-on-cloud"
          label={
            <>
              <span className="block">{PIPELINE_RUN_CONTEXT_COPY.cloud}</span>
              <span className="block text-xs fg-secondary">
                {unavailable ?? PIPELINE_RUN_CONTEXT_COPY.cloudDetail}
              </span>
            </>
          }
        />
      </ChoiceList>
      {blocked !== undefined ? (
        <FieldError
          id="pipeline-run-on-blocked"
          announce
          data-testid="pipeline-run-on-blocked"
        >
          {blocked}
        </FieldError>
      ) : null}
    </div>
  );
}

function OwnerControl({
  owner,
  disabled,
  labelId,
  helperId,
}: {
  owner: PipelineRunOwnerField;
  disabled: boolean;
  labelId: string;
  helperId: string;
}): JSX.Element {
  switch (owner.kind) {
    case 'fixed':
      return (
        <p
          role="group"
          aria-labelledby={labelId}
          aria-describedby={helperId}
          className="truncate text-s fg-secondary"
          data-testid="pipeline-run-owner-fixed"
        >
          {owner.label}
        </p>
      );
    case 'loading':
      return (
        <p
          role="status"
          className="text-s fg-tertiary"
          data-testid="pipeline-run-owner-loading"
        >
          {PIPELINE_RUN_CONTEXT_COPY.ownersLoading}
        </p>
      );
    case 'error':
      return (
        <Notice
          errorSource="pipeline-run-owner-error"
          intent="destructive"
          data-testid="pipeline-run-owner-error"
          actions={
            <NoticeButton type="button" onClick={owner.onRetry}>
              {PIPELINE_RUN_CONTEXT_COPY.retry}
            </NoticeButton>
          }
        >
          {PIPELINE_RUN_CONTEXT_COPY.ownersFailed}
        </Notice>
      );
    case 'choose':
      return (
        <>
          <Select
            options={owner.options}
            value={owner.value}
            onValueChange={owner.onChange}
            placeholder={PIPELINE_RUN_CONTEXT_COPY.ownerPlaceholder}
            disabled={disabled}
            required
            aria-labelledby={labelId}
            data-testid="pipeline-run-owner-select"
          />
          {owner.stale ? (
            <FieldError
              id="pipeline-run-owner-stale"
              announce
              data-testid="pipeline-run-owner-stale"
            >
              {PIPELINE_RUN_CONTEXT_COPY.ownerStale}
            </FieldError>
          ) : null}
        </>
      );
  }
}
