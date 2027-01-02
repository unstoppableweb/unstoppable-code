import {
  WorkerPipelineSurvivalAssessmentSchema,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import { isRecord } from '../../type-guards';
import type { PipelineHostStepResult } from '../execution/host-requests';
import type { PipelineHostLaunch } from './protocol';
import type {
  PipelineOwnerRunAuthority,
  PipelineOwnerRunIdentity,
} from './supervisor';

export interface PipelineHostStepDelivery {
  readonly sentToApp: boolean;
}

export interface PipelineRunHostSteps {
  beforeApp?(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<void>;
  answer(
    request: WorkerPipelineHostRequest,
    delivery: PipelineHostStepDelivery,
    signal: AbortSignal,
  ): Promise<PipelineHostStepResult | undefined>;
}

export interface PipelineRunHostStepNeeds {
  readonly reviews: boolean;
  readonly groups: boolean;
}

export type BindPipelineRunHostSteps = (
  needs: PipelineRunHostStepNeeds,
  signal: AbortSignal,
) => Promise<PipelineRunHostSteps | undefined>;

const PUBLISH_REVIEW_SURVIVAL_ASSUMPTION =
  'GitHub reviews are published with the account this service held when the run started, under the step’s own key. If that account changes or can’t be confirmed, the run pauses.';

const MOVE_TO_GROUP_SURVIVAL_ASSUMPTION =
  'Tasks are moved between sidebar groups for the account and owner the run started with, checked again at the step. If they change, or an earlier move can’t be confirmed, the run pauses.';

const PUBLISH_REVIEW_STEP = 'builtin/github-publish-review';
const MOVE_TO_GROUP_STEP = 'builtin/move-to-group';

export function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function hostStepInputs(
  step: unknown,
  uses: string,
): Record<string, unknown> | undefined {
  return isRecord(step) &&
    step.uses === uses &&
    isRecord(step.with) &&
    hasOnlyKeys(step, [
      'id',
      'name',
      'if',
      'uses',
      'with',
      'continue_on_error',
      'timeout_minutes',
      'log_format_hint',
    ])
    ? step.with
    : undefined;
}

function isPublishReviewStep(step: unknown): boolean {
  return hostStepInputs(step, PUBLISH_REVIEW_STEP) !== undefined;
}

function isMoveToGroupStep(step: unknown): boolean {
  const inputs = hostStepInputs(step, MOVE_TO_GROUP_STEP);
  return (
    inputs !== undefined &&
    hasOnlyKeys(inputs, ['project_id', 'task_id', 'group', 'group_id', 'color'])
  );
}

export function isRunHostStep(step: unknown): boolean {
  return isPublishReviewStep(step) || isMoveToGroupStep(step);
}

function isShellStep(step: unknown): boolean {
  return (
    isRecord(step) &&
    typeof step.run === 'string' &&
    hasOnlyKeys(step, [
      'id',
      'name',
      'if',
      'run',
      'shell',
      'env',
      'working_directory',
      'continue_on_error',
      'timeout_minutes',
      'log_format_hint',
    ])
  );
}

function jobStepsOf(pipeline: Readonly<Record<string, unknown>>): unknown[] {
  return isRecord(pipeline.jobs)
    ? Object.values(pipeline.jobs).flatMap((job): unknown[] =>
        isRecord(job) && Array.isArray(job.steps) ? job.steps : [],
      )
    : [];
}

export function runHostStepNeeds(
  pipeline: Readonly<Record<string, unknown>>,
): PipelineRunHostStepNeeds | undefined {
  const steps = jobStepsOf(pipeline);
  const reviews = steps.some(isPublishReviewStep);
  const groups = steps.some(isMoveToGroupStep);
  return reviews || groups ? { reviews, groups } : undefined;
}

export function runHostStepAssumptions({
  reviews,
  groups,
}: PipelineRunHostStepNeeds): string[] {
  return [
    ...(reviews ? [PUBLISH_REVIEW_SURVIVAL_ASSUMPTION] : []),
    ...(groups ? [MOVE_TO_GROUP_SURVIVAL_ASSUMPTION] : []),
  ];
}

function onlyShellAndRunHostSteps({ launch }: PipelineHostLaunch): boolean {
  const { pipeline } = launch;
  return (
    launch.providerBinaries === undefined &&
    launch.modelCatalog === undefined &&
    launch.parent === undefined &&
    launch.event === undefined &&
    launch.botModeOrigins === undefined &&
    launch.childPipelineAuthorizations === undefined &&
    launch.isolatedJobs === undefined &&
    launch.precommitHooks === undefined &&
    launch.repositoryActions === undefined &&
    launch.pipelinePackage === undefined &&
    hasOnlyKeys(pipeline, [
      'name',
      'description',
      'icon',
      'version',
      'readonly',
      'scope',
      'on',
      'env',
      'defaults',
      'jobs',
      'interrupted_runs',
    ]) &&
    isRecord(pipeline.jobs) &&
    Object.values(pipeline.jobs).every(
      (job) =>
        isRecord(job) &&
        hasOnlyKeys(job, [
          'name',
          'needs',
          'if',
          'env',
          'defaults',
          'outputs',
          'timeout_minutes',
          'max_retries',
          'max_iterations',
          'continue_on_error',
          'steps',
        ]) &&
        Array.isArray(job.steps) &&
        job.steps.every((step) => isShellStep(step) || isRunHostStep(step)),
    )
  );
}

export function runHostStepsOf(
  identity: PipelineOwnerRunIdentity,
  hostSteps: PipelineRunHostSteps,
  closed: () => boolean,
): PipelineRunHostSteps {
  const serves = (request: WorkerPipelineHostRequest): boolean =>
    !closed() &&
    request.executionId === identity.executionId &&
    request.owner === identity.owner &&
    request.childExecutionId === null;
  return {
    beforeApp: async (request, signal) => {
      if (serves(request)) await hostSteps.beforeApp?.(request, signal);
    },
    answer: (request, delivery, signal) =>
      serves(request)
        ? hostSteps.answer(request, delivery, signal)
        : Promise.resolve(undefined),
  };
}

export async function prepareHostStepSurvival(
  identity: PipelineOwnerRunIdentity,
  start: PipelineHostLaunch,
  bind: BindPipelineRunHostSteps | undefined,
  signal: AbortSignal,
): Promise<PipelineOwnerRunAuthority | undefined> {
  const needs = runHostStepNeeds(start.launch.pipeline);
  if (!bind || !needs || !onlyShellAndRunHostSteps(start)) return undefined;
  const hostSteps = await bind(needs, signal).catch(() => undefined);
  if (!hostSteps || signal.aborted) return undefined;
  let closed = false;
  return {
    survivalAssessment: WorkerPipelineSurvivalAssessmentSchema.parse({
      version: 1,
      identity,
      assessedAt: new Date().toISOString(),
      disposition: 'continues',
      routes: [],
      credentialFamilies: [],
      coveredOwnerKinds: [],
      startLeaseRefs: [],
      blockers: [],
      ledgerAfterQuit: 'unavailable',
      assumptions: runHostStepAssumptions(needs),
      epochs: [],
    }),
    hostSteps: runHostStepsOf(identity, hostSteps, () => closed),
    answer: () => Promise.resolve(undefined),
    dispose: (): void => {
      closed = true;
    },
  };
}
