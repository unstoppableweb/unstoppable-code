import {
  CLOUD_MODEL_CHILD_DEPTH_MAX,
  CLOUD_MODEL_PREFLIGHT_ITEMS_MAX,
  type CloudModelChoice,
  type CloudModelPreflightItem,
} from '@canopy/protocol/canopy-core';
import {
  applyCloudModelChoices,
  findCloudModelItems,
  type CloudModelChoicesOutcome,
  type CloudModelContext,
} from './cloud-model-preflight';
import type { Job, Pipeline, PipelineScalar, Step } from './document';
import { assignStepIds } from './normalize-pipeline';
import { parsePipelineText } from './parse-pipeline';

export const CLOUD_CHILD_ITEM_SEPARATOR = '/';

export const CLOUD_CHILD_WORKFLOW_DEPTH_MAX = CLOUD_MODEL_CHILD_DEPTH_MAX;

const BUILTIN_RUN_PIPELINE = /^builtin\/(?:\.\/)?run-pipeline$/;

export function isRunPipelineStep(step: Pick<Step, 'uses'>): boolean {
  return (
    typeof step.uses === 'string' && BUILTIN_RUN_PIPELINE.test(step.uses.trim())
  );
}

export interface CloudChildWorkflow {
  readonly name: string;
  readonly pipeline: Pipeline;
}

export type CloudChildWorkflowResolver = (
  step: Step,
) => CloudChildWorkflow | null;

export function cloudChildItemPrefix(jobId: string, stepIndex: number): string {
  return `${jobId}#${String(stepIndex)}${CLOUD_CHILD_ITEM_SEPARATOR}`;
}

export function findCloudRunModelItems(
  pipeline: Pipeline,
  context: CloudModelContext,
  resolve: CloudChildWorkflowResolver,
): CloudModelPreflightItem[] {
  return itemsWithChildren(pipeline, context, resolve, [], {
    children: CLOUD_CHILD_WORKFLOWS_READ_MAX,
    items: CLOUD_MODEL_PREFLIGHT_ITEMS_MAX,
  });
}

export const CLOUD_CHILD_WORKFLOWS_READ_MAX = 64;

export class CloudChildWorkflowsTooLarge extends Error {
  constructor() {
    super(
      'This workflow has too many agent steps or child workflows to check for a cloud run.',
    );
  }
}

interface ReadBudget {
  children: number;
  items: number;
}

function itemsWithChildren(
  pipeline: Pipeline,
  context: CloudModelContext,
  resolve: CloudChildWorkflowResolver,
  within: readonly CloudChildWorkflow[],
  budget: ReadBudget,
): CloudModelPreflightItem[] {
  const items = findCloudModelItems(pipeline, context);
  budget.items -= items.length;
  if (budget.items < 0) throw new CloudChildWorkflowsTooLarge();
  if (within.length >= CLOUD_CHILD_WORKFLOW_DEPTH_MAX) return items;
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    if (!Array.isArray(job.steps)) continue;
    for (const [stepIndex, step] of job.steps.entries()) {
      if (!isRunPipelineStep(step)) continue;
      budget.children -= 1;
      if (budget.children < 0) throw new CloudChildWorkflowsTooLarge();
      const child = resolve(step);
      if (
        child === null ||
        within.some((outer) => outer.pipeline === child.pipeline)
      )
        continue;
      const prefix = cloudChildItemPrefix(jobId, stepIndex);
      for (const item of itemsWithChildren(
        child.pipeline,
        context,
        resolve,
        [...within, child],
        budget,
      ))
        items.push({
          ...item,
          itemKey: `${prefix}${item.itemKey}`,
          workflows: [child.name, ...(item.workflows ?? [])],
        });
    }
  }
  return items;
}

function isChildKey(itemKey: string): boolean {
  return itemKey.includes(CLOUD_CHILD_ITEM_SEPARATOR);
}

export function childCloudModelChoices(
  choices: readonly CloudModelChoice[],
  jobId: string,
  stepIndex: number,
): CloudModelChoice[] {
  const prefix = cloudChildItemPrefix(jobId, stepIndex);
  return choices
    .filter((choice) => choice.itemKey.startsWith(prefix))
    .map((choice) => ({
      itemKey: choice.itemKey.slice(prefix.length),
      modelId: choice.modelId,
    }));
}

export function applyCloudRunModelChoices(
  pipeline: Pipeline,
  items: readonly CloudModelPreflightItem[],
  choices: readonly CloudModelChoice[],
): CloudModelChoicesOutcome {
  const own = applyCloudModelChoices(
    pipeline,
    items.filter((item) => !isChildKey(item.itemKey)),
    choices.filter((choice) => !isChildKey(choice.itemKey)),
  );
  const children = applyCloudModelChoices(
    pipeline,
    items.filter((item) => isChildKey(item.itemKey)),
    choices.filter((choice) => isChildKey(choice.itemKey)),
    { checkOnly: true },
  );
  if (!own.ok || !children.ok)
    return {
      ok: false,
      unconfirmed: [
        ...(own.ok ? [] : own.unconfirmed),
        ...(children.ok ? [] : children.unconfirmed),
      ],
      unknown: [
        ...(own.ok ? [] : own.unknown),
        ...(children.ok ? [] : children.unknown),
      ],
    };
  return {
    ok: true,
    pipeline: own.pipeline,
    applied: [...own.applied, ...children.applied],
  };
}

export function applyChildCloudModelChoices(
  pipeline: Pipeline,
  context: CloudModelContext,
  choices: readonly CloudModelChoice[],
): CloudModelChoicesOutcome {
  const items = findCloudModelItems(pipeline, context);
  const keys = new Set(items.map((item) => item.itemKey));
  return applyCloudModelChoices(
    pipeline,
    items,
    choices.filter(
      (choice) => !isChildKey(choice.itemKey) && keys.has(choice.itemKey),
    ),
  );
}

export function runPipelineStepIndexes(
  pipeline: Pick<Pipeline, 'jobs'>,
): [jobId: string, stepId: string, stepIndex: number][] {
  const indexes: [string, string, number][] = [];
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    if (!Array.isArray(job.steps)) continue;
    let ids: readonly { readonly id: string }[];
    try {
      ids = assignStepIds(job.steps, jobId);
    } catch {
      continue;
    }
    for (const [stepIndex, step] of job.steps.entries()) {
      const id = ids[stepIndex]?.id;
      if (isRunPipelineStep(step) && id !== undefined)
        indexes.push([jobId, id, stepIndex]);
    }
  }
  return indexes;
}

const PROJECTED_INPUTS = [
  'model',
  'commit_model',
  'pr_model',
  'permission_preset',
  'plugin_collection_id',
  'pipeline',
  'pipeline_yaml',
] as const;

export function cloudModelWorkflowProjection(pipeline: Pipeline): Pipeline {
  const jobs: Record<string, Job> = {};
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const steps = Array.isArray(job.steps)
      ? job.steps.map((step): Step => {
          const kept: Record<string, PipelineScalar> = {};
          for (const input of PROJECTED_INPUTS) {
            const value = step.with?.[input];
            if (value !== undefined) kept[input] = value;
          }
          const named =
            typeof step.uses === 'string' &&
            step.uses.startsWith('builtin/') &&
            !step.uses.includes('{{');
          return {
            ...(step.id === undefined ? {} : { id: step.id }),
            ...(named ? { uses: step.uses } : {}),
            ...(step.target === undefined ? {} : { target: step.target }),
            ...(named && Object.keys(kept).length > 0 ? { with: kept } : {}),
          };
        })
      : [];
    jobs[jobId] = {
      ...(job.strategy === undefined ? {} : { strategy: job.strategy }),
      steps,
    };
  }
  return {
    name: pipeline.name,
    on: 'dispatch',
    jobs,
    ...(pipeline.model_aliases === undefined
      ? {}
      : { model_aliases: pipeline.model_aliases }),
  };
}

export interface BundledCloudWorkflow {
  readonly id: string;
  readonly filename: string;
  readonly pipeline: Pipeline;
}

export function bundledChildWorkflow(
  bundled: readonly BundledCloudWorkflow[],
  reference: string,
): BundledCloudWorkflow | null {
  const ref = reference.trim();
  const named = /\.ya?ml$/.test(ref) ? [ref] : [`${ref}.yaml`, `${ref}.yml`];
  return bundled.find((workflow) => named.includes(workflow.filename)) ?? null;
}

export function cloudChildWorkflowResolver(
  bundled: readonly BundledCloudWorkflow[],
): CloudChildWorkflowResolver {
  return (step) => {
    const reference = step.with?.pipeline;
    const inline = step.with?.pipeline_yaml;
    if (typeof reference === 'string' && reference.trim() !== '') {
      if (reference.includes('${{')) return null;
      const found = bundledChildWorkflow(bundled, reference);
      return found === null
        ? null
        : { name: found.pipeline.name, pipeline: found.pipeline };
    }
    if (typeof inline !== 'string' || inline.trim().startsWith('${{'))
      return null;
    try {
      const pipeline = parsePipelineText(inline);
      return { name: pipeline.name, pipeline };
    } catch {
      return null;
    }
  };
}
