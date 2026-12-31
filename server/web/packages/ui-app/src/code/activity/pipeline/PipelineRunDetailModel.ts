'use client';

import {
  statusBadgeClassName,
  type StatusBadgeTone,
} from '@canopy/ui-shared/lib';
import type { WorkerPipelineSurvivalAssessment } from '@canopy/protocol/canopy-core';
import type {
  PipelineStepBillingOwnerKind,
  PipelineStepBillingRoute,
} from './PipelineStepBillingLine';

export interface PipelineRunDetailStep {
  readonly step_id: string;
  readonly name: string;
  readonly status: string;
  readonly output_tail?: string;
  readonly child?: PipelineRunDetailChild;
  readonly billing_route?: PipelineStepBillingRoute;
}

export interface PipelineRunDetailChild {
  readonly execution_id: string;
  readonly name: string;
  readonly status: string | null;
}

export interface PipelineRunDetailVariant {
  readonly job_id: string;
  readonly name: string;
  readonly status: string;
  readonly steps: readonly PipelineRunDetailStep[];
}

export interface PipelineRunDetailJob {
  readonly job_id: string;
  readonly name: string;
  readonly status: string;
  readonly steps: readonly PipelineRunDetailStep[];
  readonly variants?: readonly PipelineRunDetailVariant[];
}

export interface PipelineRunDetailPauseField {
  readonly key: string;
  readonly label: string;
  readonly type: 'string' | 'number' | 'boolean' | 'choice';
  readonly description?: string;
  readonly required?: boolean;
  readonly default?: string | number | boolean;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly multiline?: boolean;
}

export interface PipelineRunDetailPauseCheckpoint {
  readonly id: string;
  readonly kind: 'input' | 'action';
  readonly job_id: string;
  readonly logical_job_id: string;
  readonly step_id: string;
  readonly request_unavailable_reason?: 'too_large';
  readonly request?: {
    readonly title?: string;
    readonly message?: string;
    readonly fields: readonly PipelineRunDetailPauseField[];
  };
}

export interface PipelineRunDetailView {
  readonly survival?: WorkerPipelineSurvivalAssessment;
  readonly paused_at?: string;
  readonly owner_kind?: PipelineStepBillingOwnerKind;
  readonly id: string;
  readonly pipeline_name: string;
  readonly jobs: readonly PipelineRunDetailJob[];
  readonly pending_pauses?: readonly PipelineRunDetailPauseCheckpoint[];
}

export interface PipelineRunDetailStepEntry {
  readonly job_id: string;
  readonly step: PipelineRunDetailStep;
}

export interface PipelineRunDetailVariantGroup {
  readonly job_id: string;
  readonly name: string;
  readonly status: string;
  readonly steps: readonly PipelineRunDetailStepEntry[];
}

export interface PipelineRunDetailJobGroup {
  readonly job_id: string;
  readonly name: string;
  readonly status: string;
  readonly steps: readonly PipelineRunDetailStepEntry[];
  readonly variants: readonly PipelineRunDetailVariantGroup[];
}

export function pipelineRunStepKey(jobId: string, stepId: string): string {
  return `${jobId}:${stepId}`;
}

export function buildPipelineRunDetailJobs(
  jobs: readonly PipelineRunDetailJob[],
): readonly PipelineRunDetailJobGroup[] {
  return jobs.map((job) => ({
    job_id: job.job_id,
    name: job.name,
    status: job.status,
    steps: job.steps.map((step) => ({ job_id: job.job_id, step })),
    variants: (job.variants ?? []).map((variant) => ({
      job_id: variant.job_id,
      name: variant.name,
      status: variant.status,
      steps: variant.steps.map((step) => ({ job_id: variant.job_id, step })),
    })),
  }));
}

export function flattenPipelineRunDetailSteps(
  groups: readonly PipelineRunDetailJobGroup[],
): readonly PipelineRunDetailStepEntry[] {
  return groups.flatMap((group) => [
    ...group.steps,
    ...group.variants.flatMap((variant) => variant.steps),
  ]);
}

export function pipelineRunDetailStatusTone(status: string): {
  readonly tone: StatusBadgeTone;
  readonly muted: boolean;
} {
  switch (status) {
    case 'running':
    case 'restarting':
      return { tone: 'active', muted: false };
    case 'success':
    case 'completed':
      return { tone: 'success', muted: false };
    case 'failure':
    case 'failed':
    case 'timed_out':
      return { tone: 'failed', muted: false };
    case 'paused':
      return { tone: 'paused', muted: false };
    case 'cancelled':
      return { tone: 'paused', muted: true };
    case 'skipped':
    case 'pending':
    case 'queued':
    case 'waiting_for_capacity':
      return { tone: 'neutral', muted: true };
    default:
      return { tone: 'neutral', muted: false };
  }
}

export function pipelineRunDetailStatusClassName(status: string): string {
  const { tone, muted } = pipelineRunDetailStatusTone(status);
  return statusBadgeClassName(tone, { muted });
}
