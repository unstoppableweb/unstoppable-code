import { parsePipelineAgentAliasRoute } from '@canopy/pipeline-interop/agent-alias-model';
import { modelPresetErrorMessage } from './modelPresetErrors';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import {
  getJobOrder,
  normalizeNeeds,
  parseLogFormatHint,
} from '@canopy/execution-engine/types/pipeline';
import {
  MAX_ITERATIONS_LIMIT,
  MAX_RETRIES_LIMIT,
  isExpressionTemplate,
  resolvePipelineModelAliasLenient,
} from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { normalizePipelineScopes } from '@canopy/execution-engine/pipelines/scope';
import { normalizePipelineRunTarget } from '@canopy/desktop-shared/pipelines/target';
import { normalizeMatrixStrategy } from '@canopy/execution-engine/pipelines/matrix';
import { resolveKnownModel } from '@canopy/desktop-shared/types';
import { AGENT_MODEL_PREFIX } from '@canopy/execution-engine/types/agent-models';
import {
  declaredPipelineAssetIds,
  findPipelineAssetReferences,
  validatePipelineAssetDeclarations,
} from '@canopy/pipeline-interop/assets';

const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const MODEL_ALIAS_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const MODEL_AWARE_STEP_USES = new Set([
  'builtin/agent-prompt',
  'builtin/agent-resume',
]);

function isValidMaxIterationsValue(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }

  if (typeof value === 'number') {
    return (
      Number.isSafeInteger(value) && value >= 0 && value <= MAX_ITERATIONS_LIMIT
    );
  }

  if (typeof value !== 'string') {
    return false;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }

  return isExpressionTemplate(trimmed);
}

export function isValidPipelineIdentifier(value: string): boolean {
  return IDENTIFIER_RE.test(value);
}

export function createJobId(existingJobIds: string[]): string {
  let counter: number = 1;
  const existing: Set<string> = new Set(existingJobIds);
  let candidate: string = `job_${counter}`;
  while (existing.has(candidate)) {
    counter += 1;
    candidate = `job_${counter}`;
  }
  return candidate;
}

export function createStepId(existingStepIds: string[]): string {
  let counter: number = 1;
  const existing: Set<string> = new Set(existingStepIds);
  let candidate: string = `step_${counter}`;
  while (existing.has(candidate)) {
    counter += 1;
    candidate = `step_${counter}`;
  }
  return candidate;
}

export function renameJobId(
  pipeline: Pipeline,
  oldJobId: string,
  newJobId: string,
): Pipeline {
  if (newJobId !== oldJobId && newJobId in pipeline.jobs) {
    return pipeline;
  }

  const newJobs: Record<string, Pipeline['jobs'][string]> = {};

  for (const key of Object.keys(pipeline.jobs)) {
    const targetKey: string = key === oldJobId ? newJobId : key;
    const job = pipeline.jobs[key];
    newJobs[targetKey] = job;
  }

  for (const key of Object.keys(newJobs)) {
    const job = newJobs[key];
    if (job.needs === undefined) continue;

    if (typeof job.needs === 'string') {
      if (job.needs === oldJobId) {
        newJobs[key] = { ...job, needs: newJobId };
      }
    } else if (Array.isArray(job.needs)) {
      const updated: string[] = job.needs.map((dep: string): string =>
        dep === oldJobId ? newJobId : dep,
      );
      newJobs[key] = { ...job, needs: updated };
    }
  }

  return { ...pipeline, jobs: newJobs };
}

export interface ValidationIssue {
  type: 'error' | 'warning';
  path: string;
  message: string;
}

export type PipelineEditorSelection =
  | { type: 'none' }
  | { type: 'job'; jobId: string }
  | { type: 'step'; jobId: string; stepIndex: number };

export function isPipelineSelectionValid(
  pipeline: Pipeline,
  selection: PipelineEditorSelection,
): boolean {
  if (selection.type === 'none') {
    return true;
  }

  const job = pipeline.jobs[selection.jobId];
  if (!job) {
    return false;
  }

  if (selection.type === 'job') {
    return true;
  }

  return selection.stepIndex >= 0 && selection.stepIndex < job.steps.length;
}

function getAssetValidation(pipeline: Pipeline): ValidationIssue[] {
  const issues: ValidationIssue[] = validatePipelineAssetDeclarations(
    pipeline,
  ).map((issue) => ({ type: 'error', ...issue }));
  const declared = declaredPipelineAssetIds(pipeline.assets);
  const declaresAssets = pipeline.assets !== undefined;
  for (const id of findPipelineAssetReferences(pipeline)) {
    if (declared.has(id)) continue;
    issues.push(
      declaresAssets
        ? {
            type: 'error',
            path: 'assets',
            message: `Expression reads asset "${id}", which this pipeline does not declare`,
          }
        : {
            type: 'warning',
            path: 'assets',
            message: `Expression reads asset "${id}", which resolves only when a parent pipeline that declares it runs this one`,
          },
    );
  }
  return issues;
}

export function getDraftValidation(pipeline: Pipeline): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  try {
    normalizePipelineScopes(pipeline.scope, 'Workflow');
  } catch (err: unknown) {
    issues.push({
      type: 'error',
      path: 'scope',
      message:
        err instanceof Error ? err.message : 'Invalid workflow execution scope',
    });
  }

  const modelAliases = pipeline.model_aliases ?? [];
  const aliasIds: Set<string> = new Set();
  const seenAliasIds: Set<string> = new Set();
  for (let i = 0; i < modelAliases.length; i++) {
    const alias = modelAliases[i];
    const aliasPath = `model_aliases[${i}]`;
    const id = (alias.id ?? '').trim();

    if (id === '') {
      issues.push({
        type: 'error',
        path: aliasPath,
        message: 'Model alias ID is required',
      });
    } else if (!MODEL_ALIAS_ID_RE.test(id)) {
      issues.push({
        type: 'error',
        path: aliasPath,
        message: `Invalid model alias ID "${id}" — start with a letter or number and use only letters, numbers, underscores, or hyphens`,
      });
    } else if (seenAliasIds.has(id)) {
      issues.push({
        type: 'error',
        path: aliasPath,
        message: `Duplicate model alias ID "${id}"`,
      });
    }
    if (id !== '') {
      seenAliasIds.add(id);
      aliasIds.add(id);
    }

    const defaults = alias.defaults;
    if (defaults) {
      if ('agent_id' in defaults) {
        const parsed = parsePipelineAgentAliasRoute(defaults);
        if (!parsed.ok) {
          issues.push({
            type: 'error',
            path: aliasPath,
            message: modelPresetErrorMessage(parsed.error),
          });
        }
        if (!defaults.agent_id || defaults.agent_id.trim() === '') {
          issues.push({
            type: 'error',
            path: aliasPath,
            message: `Choose a default model preset for alias "${id || `#${i + 1}`}".`,
          });
        }
      } else if (!defaults.base || defaults.base.trim() === '') {
        issues.push({
          type: 'error',
          path: aliasPath,
          message: `Model alias "${id || `#${i + 1}`}" inline default must set a base model`,
        });
      }
    }
  }

  issues.push(...getAssetValidation(pipeline));

  if (!pipeline.jobs) return issues;
  const jobIds: string[] = Object.keys(pipeline.jobs);
  const jobIdSet: Set<string> = new Set(jobIds);

  for (const jobId of jobIds) {
    const jobPath: string = `jobs.${jobId}`;
    const job = pipeline.jobs[jobId];
    if (Object.prototype.hasOwnProperty.call(job, 'foreach')) {
      issues.push({
        type: 'error',
        path: jobPath,
        message: `Job "${jobId}" uses removed field "foreach". Replace it with "strategy.matrix"`,
      });
    }
    if (Object.prototype.hasOwnProperty.call(job, 'max_parallel')) {
      issues.push({
        type: 'error',
        path: jobPath,
        message: `Job "${jobId}" defines legacy top-level "max_parallel". Move it to "strategy.max_parallel"`,
      });
    }
    try {
      normalizeMatrixStrategy(jobId, job.strategy);
    } catch (error) {
      issues.push({
        type: 'error',
        path: `${jobPath}.strategy`,
        message:
          error instanceof Error ? error.message : 'Invalid matrix strategy',
      });
    }

    if (!isValidPipelineIdentifier(jobId)) {
      issues.push({
        type: 'error',
        path: jobPath,
        message: `Invalid job ID "${jobId}" — must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
      });
    }

    const needs: string[] = normalizeNeeds(job.needs);
    for (const dep of needs) {
      if (!jobIdSet.has(dep)) {
        issues.push({
          type: 'error',
          path: jobPath,
          message: `Unknown dependency "${dep}" — no such job exists`,
        });
      }
    }

    if (
      job.max_retries !== undefined &&
      (!Number.isSafeInteger(job.max_retries) ||
        job.max_retries < 0 ||
        job.max_retries > MAX_RETRIES_LIMIT)
    ) {
      issues.push({
        type: 'error',
        path: jobPath,
        message: `Invalid max_retries "${String(job.max_retries)}" — must be 0-${MAX_RETRIES_LIMIT}`,
      });
    }

    if (!isValidMaxIterationsValue(job.max_iterations)) {
      issues.push({
        type: 'error',
        path: jobPath,
        message: `Invalid max_iterations "${String(job.max_iterations)}" — must be 0-${MAX_ITERATIONS_LIMIT} or an expression`,
      });
    }

    const stepIdsInJob: Set<string> = new Set();

    for (let i = 0; i < job.steps.length; i++) {
      const step = job.steps[i];
      const stepPath: string = `${jobPath}.steps[${i}]`;

      if (step.id !== undefined && !isValidPipelineIdentifier(step.id)) {
        issues.push({
          type: 'error',
          path: stepPath,
          message: `Invalid step ID "${step.id}" — must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
        });
      }

      if (step.id !== undefined) {
        if (stepIdsInJob.has(step.id)) {
          issues.push({
            type: 'error',
            path: stepPath,
            message: `Duplicate step ID "${step.id}" within job "${jobId}"`,
          });
        }
        stepIdsInJob.add(step.id);
      }

      if (step.run !== undefined && step.uses !== undefined) {
        issues.push({
          type: 'error',
          path: stepPath,
          message: 'Step cannot have both "run" and "uses"',
        });
      }

      if (step.run === undefined && step.uses === undefined) {
        issues.push({
          type: 'warning',
          path: stepPath,
          message: 'Step has neither "run" nor "uses"',
        });
      }

      try {
        const logFormatHint = parseLogFormatHint(
          step.log_format_hint,
          `Step "${step.id ?? `steps[${String(i)}]`}" in job "${jobId}"`,
        );
        if (step.run !== undefined && logFormatHint !== undefined) {
          issues.push({
            type: 'error',
            path: stepPath,
            message: 'Step cannot define "log_format_hint" when using "run"',
          });
        }
      } catch (error) {
        issues.push({
          type: 'error',
          path: stepPath,
          message:
            error instanceof Error
              ? error.message
              : 'Invalid log_format_hint value',
        });
      }

      if (
        step.working_directory !== undefined &&
        step.working_directory.startsWith('/')
      ) {
        issues.push({
          type: 'warning',
          path: stepPath,
          message: 'Absolute working_directory paths are not recommended',
        });
      }

      if (step.uses !== undefined && MODEL_AWARE_STEP_USES.has(step.uses)) {
        const modelValue = step.with?.model;
        const trimmedModel =
          typeof modelValue === 'string' ? modelValue.trim() : '';
        if (trimmedModel !== '' && !isExpressionTemplate(trimmedModel)) {
          const recognized =
            aliasIds.has(trimmedModel) ||
            (trimmedModel.startsWith('$') &&
              resolvePipelineModelAliasLenient(trimmedModel) !==
                trimmedModel) ||
            resolveKnownModel(trimmedModel) !== undefined ||
            trimmedModel.startsWith(AGENT_MODEL_PREFIX);
          if (!recognized) {
            issues.push({
              type: 'warning',
              path: stepPath,
              message: `Step model "${trimmedModel}" matches no defined model alias or known model — did you mean a deleted alias?`,
            });
          }
        }
      }

      if (step.target !== undefined) {
        try {
          normalizePipelineRunTarget(
            step.target,
            `Step "${step.id ?? `steps[${String(i)}]`}" in job "${jobId}"`,
          );
        } catch (error) {
          issues.push({
            type: 'error',
            path: stepPath,
            message:
              error instanceof Error
                ? error.message
                : 'Invalid run-pipeline target',
          });
        }
      }
    }
  }

  try {
    getJobOrder(pipeline);
  } catch (err: unknown) {
    const message: string =
      err instanceof Error ? err.message : 'Unknown cycle detection error';
    issues.push({
      type: 'error',
      path: 'jobs',
      message,
    });
  }

  return issues;
}

export interface SafeJobOrderResult {
  order: string[];
  error?: string;
}

export function getSafeJobOrder(pipeline: Pipeline): SafeJobOrderResult {
  if (!pipeline.jobs) return { order: [] };
  try {
    const order: string[] = getJobOrder(pipeline);
    return { order };
  } catch (err: unknown) {
    const error: string =
      err instanceof Error ? err.message : 'Unknown error computing job order';
    const order: string[] = Object.keys(pipeline.jobs);
    return { order, error };
  }
}
