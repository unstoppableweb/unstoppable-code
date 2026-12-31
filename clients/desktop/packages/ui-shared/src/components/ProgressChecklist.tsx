import { Badge, type BadgeTone } from '../primitives/Badge';
import { Stack } from '../primitives/Stack';
import type { JSX, ReactNode } from 'react';
import { StatusGlyph } from '../primitives/StatusGlyph';
import type { StatusGlyphState } from '../lib/status-glyph';
import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';

export type ProgressStepStatus = 'completed' | 'active' | 'pending' | 'error';

export interface ProgressChecklistStep {
  key: string;
  label: string;
  status: ProgressStepStatus;
  title?: string;
  privateLabel?: boolean;
  detail?: ReactNode;
  substeps?: ProgressChecklistStep[];
  testId?: string;
  dataAttributes?: Readonly<Record<`data-${string}`, string>>;
}

export type ProgressChecklistBadgeTone = 'progress' | 'success' | 'error';

export interface ProgressChecklistBadge {
  label: string;
  tone: ProgressChecklistBadgeTone;
}

export interface ProgressChecklistProps {
  steps: ProgressChecklistStep[];
  error?: string;
  badge?: ProgressChecklistBadge;
  className?: string;
  size?: 'compact' | 'comfortable';
}

const STEP_STATES: Readonly<Record<ProgressStepStatus, StatusGlyphState>> = {
  error: 'failed',
  completed: 'done',
  active: 'running',
  pending: 'queued',
};

function stepLabelClass(status: ProgressStepStatus): string {
  if (status === 'error') return OPERATIONAL_STATUS_COLORS.failed.foreground;
  if (status === 'active') return 'fg-primary/80';
  if (status === 'pending') return 'fg-secondary/50';
  return 'fg-secondary';
}

const BADGE_TONES: Readonly<Record<ProgressChecklistBadgeTone, BadgeTone>> = {
  progress: 'info',
  success: 'success',
  error: 'danger',
};

function ChecklistSteps({
  steps,
  size,
}: {
  steps: ProgressChecklistStep[];
  size: 'compact' | 'comfortable';
}): JSX.Element {
  const comfortable = size === 'comfortable';
  return (
    <div
      role="list"
      className={comfortable ? 'flex flex-col gap-2.5' : 'flex flex-col gap-1'}
    >
      {steps.map((step) => (
        <Stack
          gap="tight"
          key={step.key}
          role="listitem"
          {...step.dataAttributes}
          data-testid={step.testId}
          data-step-status={step.status}
        >
          <div
            className={`flex gap-2 ${comfortable ? 'items-start text-s' : 'items-center text-xs'}`}
          >
            <span
              className={
                comfortable
                  ? 'flex h-5 flex-shrink-0 items-center'
                  : '-mt-1 flex-shrink-0'
              }
            >
              <span
                key={step.status}
                className={
                  step.status === 'completed'
                    ? 'inline-flex animate-scale-in motion-reduce:animate-none'
                    : 'inline-flex'
                }
              >
                <StatusGlyph state={STEP_STATES[step.status]} size={12} />
              </span>
            </span>
            <span
              className={`${stepLabelClass(step.status)}${step.privateLabel ? ` ${REPLAY_BLOCK_CLASS}` : ''}`}
              title={step.title}
            >
              {step.label}
            </span>
          </div>
          {(step.detail || (step.substeps && step.substeps.length > 0)) && (
            <div className="flex flex-col gap-1 pl-4">
              <div className="min-w-0 empty:hidden">{step.detail}</div>
              {step.substeps && step.substeps.length > 0 && (
                <ChecklistSteps steps={step.substeps} size={size} />
              )}
            </div>
          )}
        </Stack>
      ))}
    </div>
  );
}

export function ProgressChecklist({
  steps,
  error,
  badge,
  className,
  size = 'compact',
}: ProgressChecklistProps): JSX.Element {
  return (
    <Stack gap="inline" className={className}>
      {badge && (
        <div className="flex items-center gap-2">
          <Badge tone={BADGE_TONES[badge.tone]}>{badge.label}</Badge>
        </div>
      )}
      <Stack gap="tight">
        <ChecklistSteps steps={steps} size={size} />
        {error && (
          <div className={`${REPLAY_BLOCK_CLASS} max-h-32 overflow-auto`}>
            <p
              className={`whitespace-pre-wrap break-words text-2xs ${OPERATIONAL_STATUS_COLORS.failed.foregroundMuted}`}
            >
              {error}
            </p>
          </div>
        )}
      </Stack>
    </Stack>
  );
}
