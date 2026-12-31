import {
  CLOUD_MODEL_ALTERNATIVES_MAX,
  type CloudModelChoice,
  type CloudModelHarness,
  type CloudModelOption,
  type CloudModelPreflightItem,
  type CloudModelPreflightReason,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_RUN_COMPOSITE_MODEL_ACTIONS,
  CLOUD_RUN_REPOSITORY_MODEL_INPUTS,
  cloudMatrixAxisValues,
  cloudModelAliasOf,
  matrixModelAxisOf,
} from './cloud-preflight';
import type {
  Job,
  Pipeline,
  PipelineJsonValue,
  PipelineMatrixCombination,
  Step,
} from './document';
import { expandStaticMatrix, normalizeMatrixStrategy } from './matrix';
import { STATIC_MODEL_REFERENCE_ALIASES } from './static-model-reference-aliases';

export const CLOUD_DEFAULT_STEP_MODEL = 'opus[1m]';

export const CLOUD_MODEL_ACTION_HARNESSES: Readonly<
  Record<string, readonly CloudModelHarness[]>
> = {
  'agent-prompt': ['claude', 'codex'],
  'agent-resume': ['claude', 'codex'],
  'agent-loop': ['claude'],
  'plan-with-review': ['claude'],
  'quality-gate': ['claude'],
  router: ['claude'],
  condenser: ['claude'],
  'parallel-agents': ['claude'],
  'git-commit-push': ['claude'],
  'github-create-pr': ['claude'],
};

export interface CloudModelContext {
  readonly catalog: readonly CloudModelOption[];
  readonly isBlocked: (modelId: string) => boolean;
}

const MESSAGES: Readonly<Record<CloudModelPreflightReason, string>> = {
  subscription_model:
    "Cloud runs can't use this model. It needs the subscription you signed in with on this computer.",
  local_harness: 'This step uses {harness}, which only runs on your computer.',
  local_model:
    "Ollama models run on your computer and can't be reached from the cloud.",
  blocked_model: "Your organization's model policy doesn't allow this model.",
  action_harness: 'In cloud runs, this step only runs Claude models.',
  run_time_model:
    "This job's matrix picks its models while the run runs, so cloud runs can't check them first. Choose the model these steps use in the cloud.",
};

const COLLECTION_HARNESS_MESSAGE =
  'In cloud runs, a step that loads a plugin collection only runs Claude models.';

const HARNESS_NAMES = {
  cursor: 'Cursor',
  copilot: 'Copilot',
  opencode: 'OpenCode',
} as const;

const PARITY_IDS: Readonly<Record<CloudModelPreflightReason, string>> = {
  subscription_model: 'R1',
  local_harness: 'R2',
  local_model: 'R3',
  blocked_model: 'CP-68',
  action_harness: 'CP-24',
  run_time_model: 'G4',
};

const BUILTIN_PREFIX = 'builtin/';

export function cloudModelItemKey(jobId: string, stepIndex: number): string {
  return `${jobId}#${stepIndex}`;
}

export function cloudModelMatrixItemKey(
  jobId: string,
  axis: string,
  valueIndex?: number,
): string {
  return valueIndex === undefined
    ? `${jobId}#matrix.${axis}`
    : `${jobId}#matrix.${axis}[${String(valueIndex)}]`;
}

interface StepModelAction {
  readonly action: string;
  readonly composite: boolean;
  readonly ownPermissionPreset: boolean;
  readonly input: string;
  readonly defaultModel: string;
}

function modelActionOf(step: Step): StepModelAction | null {
  const uses = step.uses;
  if (uses === undefined || !uses.startsWith(BUILTIN_PREFIX)) return null;
  const name = uses
    .slice(BUILTIN_PREFIX.length)
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
  if (
    Object.prototype.hasOwnProperty.call(CLOUD_MODEL_ACTION_HARNESSES, name)
  ) {
    const own = Object.prototype.hasOwnProperty.call(
      CLOUD_RUN_REPOSITORY_MODEL_INPUTS,
      name,
    )
      ? CLOUD_RUN_REPOSITORY_MODEL_INPUTS[name]
      : undefined;
    return {
      action: name,
      composite: false,
      ownPermissionPreset: true,
      input: own?.input ?? 'model',
      defaultModel: own?.runnerDefault ?? CLOUD_DEFAULT_STEP_MODEL,
    };
  }
  const inner = Object.prototype.hasOwnProperty.call(
    CLOUD_RUN_COMPOSITE_MODEL_ACTIONS,
    name,
  )
    ? CLOUD_RUN_COMPOSITE_MODEL_ACTIONS[name]
    : undefined;
  return inner === undefined
    ? null
    : {
        action: inner.action,
        composite: true,
        ownPermissionPreset: inner.forwardsPermissionPreset,
        input: 'model',
        defaultModel: CLOUD_DEFAULT_STEP_MODEL,
      };
}

type LocalHarness = keyof typeof HARNESS_NAMES;

function localHarnessOf(model: string): LocalHarness | 'ollama' | null {
  if (model === 'cursor-default' || model.startsWith('cursor:'))
    return 'cursor';
  if (model.startsWith('copilot:')) return 'copilot';
  if (model.startsWith('opencode:')) return 'opencode';
  if (model.startsWith('ollama-')) return 'ollama';
  return null;
}

function refusedOutright(pipeline: Pipeline, model: string): boolean {
  return model.includes('${{') || cloudModelAliasOf(pipeline, model) === null;
}

function loadedCollectionOf(
  step: Step,
  composite: boolean,
  alias: { readonly pluginCollectionId?: string } | undefined,
): string | undefined {
  const own = composite ? undefined : step.with?.plugin_collection_id;
  return own !== undefined ? String(own) : alias?.pluginCollectionId;
}

function harnessesFor(
  step: Step,
  runs: StepModelAction,
  loadsCollection: boolean,
): readonly CloudModelHarness[] {
  const harnesses = CLOUD_MODEL_ACTION_HARNESSES[runs.action] ?? [];
  const preset = runs.ownPermissionPreset
    ? step.with?.permission_preset
    : undefined;
  const maybeNone =
    preset !== undefined &&
    (String(preset).trim() === 'none' || String(preset).includes('${{'));
  return loadsCollection || maybeNone
    ? harnesses.filter((harness) => harness !== 'codex')
    : harnesses;
}

interface StepModel {
  readonly local: LocalHarness | 'ollama' | null;
  readonly cloud: CloudModelOption | undefined;
  readonly runs: readonly CloudModelHarness[];
}

function reasonFor(
  { local, cloud, runs }: StepModel,
  context: CloudModelContext,
): CloudModelPreflightReason | null {
  if (local === 'ollama') return 'local_model';
  if (local !== null) return 'local_harness';
  if (cloud === undefined) return 'subscription_model';
  if (context.isBlocked(cloud.modelId)) return 'blocked_model';
  return runs.includes(cloud.harness) ? null : 'action_harness';
}

function alternativesFor(
  { cloud, runs }: StepModel,
  context: CloudModelContext,
): CloudModelOption[] {
  const preferred = cloud?.harness;
  return context.catalog
    .filter(
      (option) =>
        runs.includes(option.harness) &&
        option.modelId !== cloud?.modelId &&
        !context.isBlocked(option.modelId),
    )
    .sort(
      (a, b) =>
        Number(b.harness === preferred) - Number(a.harness === preferred),
    );
}

interface ModelStepAt {
  readonly jobId: string;
  readonly stepIndex: number;
  readonly step: Step;
  readonly runs: StepModelAction;
  readonly written: string;
}

interface StepJudgement {
  readonly reason: CloudModelPreflightReason;
  readonly parityId: string;
  readonly message: string;
  readonly harness: CloudModelPreflightItem['harness'];
  readonly alternatives: CloudModelOption[];
}

function judgeStep(
  pipeline: Pipeline,
  at: ModelStepAt,
  written: string,
  context: CloudModelContext,
  byId: ReadonlyMap<string, CloudModelOption>,
): StepJudgement | null {
  const { step, runs } = at;
  if (refusedOutright(pipeline, written)) return null;
  if (
    runs.input !== 'model' &&
    cloudModelAliasOf(pipeline, written) !== undefined
  )
    return null;
  const alias = cloudModelAliasOf(pipeline, written) ?? undefined;
  const named = alias?.base ?? written;
  const model =
    ownValue(STATIC_MODEL_REFERENCE_ALIASES, named) ??
    (named === '' ? runs.defaultModel : named);
  const local = localHarnessOf(model);
  const loadsCollection =
    loadedCollectionOf(step, runs.composite, alias) !== undefined;
  const judged: StepModel = {
    local,
    cloud: local === null ? byId.get(cloudModelGatewayIdOf(model)) : undefined,
    runs: harnessesFor(step, runs, loadsCollection),
  };
  const reason = reasonFor(judged, context);
  if (reason === null) return null;
  return {
    reason,
    parityId:
      loadsCollection && reason === 'action_harness'
        ? 'CAN-6012'
        : PARITY_IDS[reason],
    message:
      loadsCollection &&
      reason === 'action_harness' &&
      (CLOUD_MODEL_ACTION_HARNESSES[runs.action] ?? []).includes('codex')
        ? COLLECTION_HARNESS_MESSAGE
        : MESSAGES[reason].replace(
            '{harness}',
            local !== null && local !== 'ollama' ? HARNESS_NAMES[local] : '',
          ),
    harness: local ?? judged.cloud?.harness,
    alternatives: alternativesFor(judged, context),
  };
}

function stepFields(at: ModelStepAt): {
  readonly jobId: string;
  readonly stepIndex: number;
  readonly stepName?: string;
  readonly uses: string;
} {
  const stepName = at.step.name ?? at.step.id;
  return {
    jobId: at.jobId,
    stepIndex: at.stepIndex,
    ...(stepName === undefined ? {} : { stepName }),
    uses: at.step.uses ?? '',
  };
}

function itemFor(
  pipeline: Pipeline,
  at: ModelStepAt,
  context: CloudModelContext,
  byId: ReadonlyMap<string, CloudModelOption>,
): CloudModelPreflightItem | null {
  const judged = judgeStep(pipeline, at, at.written, context, byId);
  if (judged === null) return null;
  return {
    itemKey: cloudModelItemKey(at.jobId, at.stepIndex),
    reason: judged.reason,
    parityId: judged.parityId,
    message: judged.message,
    ...stepFields(at),
    model: at.written,
    ...(judged.harness === undefined ? {} : { harness: judged.harness }),
    alternatives: judged.alternatives.slice(0, CLOUD_MODEL_ALTERNATIVES_MAX),
  };
}

function commonAlternatives(
  lists: readonly (readonly CloudModelOption[])[],
): CloudModelOption[] {
  const [first = [], ...rest] = lists;
  return first
    .filter((option) =>
      rest.every((list) =>
        list.some((other) => other.modelId === option.modelId),
      ),
    )
    .slice(0, CLOUD_MODEL_ALTERNATIVES_MAX);
}

function anyAlternatives(
  at: ModelStepAt,
  context: CloudModelContext,
): CloudModelOption[] {
  const loadsCollection =
    loadedCollectionOf(at.step, at.runs.composite, undefined) !== undefined;
  return alternativesFor(
    {
      local: null,
      cloud: undefined,
      runs: harnessesFor(at.step, at.runs, loadsCollection),
    },
    context,
  );
}

function matrixItemsFor(
  pipeline: Pipeline,
  job: Pick<Job, 'strategy'>,
  axis: string,
  steps: readonly ModelStepAt[],
  context: CloudModelContext,
  byId: ReadonlyMap<string, CloudModelOption>,
): CloudModelPreflightItem[] {
  const [first] = steps;
  if (first === undefined) return [];
  const values = cloudMatrixAxisValues(first.jobId, job, axis);
  if (values === null) return [];
  if (values.kind === 'run_time') {
    const alternatives = commonAlternatives(
      steps.map((at) => anyAlternatives(at, context)),
    );
    return [
      {
        itemKey: cloudModelMatrixItemKey(first.jobId, axis),
        reason: 'run_time_model',
        parityId: PARITY_IDS.run_time_model,
        message: MESSAGES.run_time_model,
        ...stepFields(first),
        model: first.written,
        alternatives,
        matrix: { axis },
      },
    ];
  }
  const items: CloudModelPreflightItem[] = [];
  for (const [valueIndex, value] of values.values.entries()) {
    if (value === '' || value.length > 512) continue;
    const judged = steps.map((at) =>
      judgeStep(pipeline, at, value, context, byId),
    );
    const needs = judged.findIndex((judgement) => judgement !== null);
    const reasonOf = judged[needs];
    const at = steps[needs];
    if (reasonOf === null || reasonOf === undefined || at === undefined)
      continue;
    items.push({
      itemKey: cloudModelMatrixItemKey(first.jobId, axis, valueIndex),
      reason: reasonOf.reason,
      parityId: reasonOf.parityId,
      message: reasonOf.message,
      ...stepFields(at),
      model: value,
      ...(reasonOf.harness === undefined ? {} : { harness: reasonOf.harness }),
      alternatives: commonAlternatives(
        steps.map(
          (step, index) =>
            judged[index]?.alternatives ?? anyAlternatives(step, context),
        ),
      ),
      matrix: { axis, value },
    });
  }
  return items;
}

function modelStepsOf(jobId: string, job: Job): ModelStepAt[] {
  if (!Array.isArray(job.steps)) return [];
  const steps: ModelStepAt[] = [];
  for (const [stepIndex, step] of job.steps.entries()) {
    const runs = modelActionOf(step);
    if (runs === null) continue;
    const value = step.with?.[runs.input];
    const written = value === undefined ? '' : String(value).trim();
    steps.push({ jobId, stepIndex, step, runs, written });
  }
  return steps;
}

export function hasCloudModelSteps(pipeline: Pick<Pipeline, 'jobs'>): boolean {
  return Object.values(pipeline.jobs).some(
    (job) =>
      Array.isArray(job.steps) &&
      job.steps.some((step) => modelActionOf(step) !== null),
  );
}

export function findCloudModelItems(
  pipeline: Pipeline,
  context: CloudModelContext,
): CloudModelPreflightItem[] {
  const byId = new Map(context.catalog.map((model) => [model.modelId, model]));
  const items: CloudModelPreflightItem[] = [];
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const axes = new Map<string, ModelStepAt[]>();
    for (const at of modelStepsOf(jobId, job)) {
      const axis =
        job.strategy === undefined ? null : matrixModelAxisOf(at.written);
      if (axis === null) {
        const item = itemFor(pipeline, at, context, byId);
        if (item !== null) items.push(item);
        continue;
      }
      const named = axes.get(axis);
      if (named !== undefined) {
        named.push(at);
        continue;
      }
      axes.set(axis, [at]);
    }
    for (const [axis, group] of axes)
      items.push(...matrixItemsFor(pipeline, job, axis, group, context, byId));
  }
  return items;
}

export const CLOUD_NATIVE_MODEL_GATEWAY_IDS: Readonly<Record<string, string>> =
  {
    'claude-fable-5-2': 'anthropic/claude-fable-5.2',
    'claude-fable-5-1': 'anthropic/claude-fable-5.1',
    'opus[1m]': 'anthropic/claude-opus-5.6',
    'claude-opus-5-5': 'anthropic/claude-opus-5.5',
    sonnet: 'anthropic/claude-sonnet-5.6',
    'claude-sonnet-5-5': 'anthropic/claude-sonnet-5.5',
    haiku: 'anthropic/claude-haiku-5.5',
    'claude-fable-5': 'anthropic/claude-fable-5',
    'claude-opus-5': 'anthropic/claude-opus-5',
    'claude-sonnet-5': 'anthropic/claude-sonnet-5',
    'claude-opus-4-8': 'anthropic/claude-opus-4.8',
    'claude-opus-4-7': 'anthropic/claude-opus-4.7',
    'claude-opus-4-6': 'anthropic/claude-opus-4.6',
    'claude-haiku-4-5-20251001': 'anthropic/claude-haiku-4.5',
    'gpt-6.1-terra': 'openai/gpt-6.1-terra',
    'gpt-6-luna': 'openai/gpt-6-luna',
    'gpt-5.6-sol': 'openai/gpt-5.6-sol',
    'gpt-5.6-terra': 'openai/gpt-5.6-terra',
    'gpt-5.6-luna': 'openai/gpt-5.6-luna',
  };

export const CLOUD_NATIVE_MODEL_HARNESSES: Readonly<
  Record<string, CloudModelHarness>
> = {
  'claude-fable-5-2': 'claude',
  'claude-fable-5-1': 'claude',
  'opus[1m]': 'claude',
  sonnet: 'claude',
  'claude-opus-5-5': 'claude',
  'claude-sonnet-5-5': 'claude',
  haiku: 'claude',
  'claude-fable-5': 'claude',
  'claude-opus-5': 'claude',
  'claude-sonnet-5': 'claude',
  'claude-opus-4-8': 'claude',
  'claude-opus-4-7': 'claude',
  'claude-opus-4-6': 'claude',
  'claude-haiku-4-5-20251001': 'claude',
  'gpt-6.1-terra': 'codex',
  'gpt-6-luna': 'codex',
  'gpt-5.6-sol': 'codex',
  'gpt-5.6-terra': 'codex',
  'gpt-5.6-luna': 'codex',
};

export const CLOUD_NATIVE_MODEL_ALIASES: Readonly<Record<string, string>> = {
  fable: 'claude-fable-5-2',
  'fable[1m]': 'claude-fable-5-2',
  opus: 'opus[1m]',
  'claude-opus-5-6': 'opus[1m]',
  'sonnet[1m]': 'sonnet',
  'claude-sonnet-5-6': 'sonnet',
  'claude-sonnet-4-5': 'sonnet',
  'claude-sonnet-4-5-20250514': 'sonnet',
  'claude-sonnet-4-5-20250929': 'sonnet',
  'claude-sonnet-4-6': 'sonnet',
  'claude-haiku-5-5': 'haiku',
  'claude-haiku-4-5': 'claude-haiku-4-5-20251001',
  'gpt-5.4': 'gpt-6-sol',
  'gpt-5.4-mini': 'gpt-6-luna',
  'gpt-5.5': 'gpt-6.1-sol',
};

function ownValue(
  table: Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  return Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : undefined;
}

export function cloudModelGatewayIdOf(model: string): string {
  const resolved = ownValue(CLOUD_NATIVE_MODEL_ALIASES, model) ?? model;
  return ownValue(CLOUD_NATIVE_MODEL_GATEWAY_IDS, resolved) ?? resolved;
}

export type CloudModelChoicesOutcome =
  | {
      readonly ok: true;
      readonly pipeline: Pipeline;
      readonly applied: readonly (CloudModelChoice & {
        readonly from: string;
      })[];
    }
  | {
      readonly ok: false;
      readonly unconfirmed: readonly string[];
      readonly unknown: readonly string[];
    };

export function applyCloudModelChoices(
  pipeline: Pipeline,
  items: readonly CloudModelPreflightItem[],
  choices: readonly CloudModelChoice[],
  options: {
    readonly checkOnly?: boolean;
  } = {},
): CloudModelChoicesOutcome {
  const chosen = new Map<string, string[]>();
  for (const choice of choices)
    chosen.set(choice.itemKey, [
      ...(chosen.get(choice.itemKey) ?? []),
      choice.modelId,
    ]);
  const keys = new Set(items.map((item) => item.itemKey));
  const unknown = [...chosen.keys()].filter((key) => !keys.has(key));
  const unconfirmed = items
    .filter((item) => {
      const picked = chosen.get(item.itemKey);
      return (
        picked === undefined ||
        picked.length !== 1 ||
        !item.alternatives.some((option) => option.modelId === picked[0])
      );
    })
    .map((item) => item.itemKey);
  if (unconfirmed.length > 0 || unknown.length > 0)
    return { ok: false, unconfirmed, unknown };
  if (items.length === 0) return { ok: true, pipeline, applied: [] };
  if (options.checkOnly === true)
    return {
      ok: true,
      pipeline,
      applied: items.map((item) => ({
        itemKey: item.itemKey,
        modelId: chosen.get(item.itemKey)?.[0] ?? '',
        from: item.model,
      })),
    };

  const jobs: Pipeline['jobs'] = { ...pipeline.jobs };
  const aliases = [...(pipeline.model_aliases ?? [])];
  const applied: (CloudModelChoice & { from: string })[] = [];
  for (const item of items) {
    const modelId = chosen.get(item.itemKey)?.[0];
    const job = jobs[item.jobId];
    if (modelId === undefined || job === undefined)
      return { ok: false, unconfirmed: [item.itemKey], unknown: [] };
    const alias = pipeline.model_aliases?.find(
      (candidate) => candidate.id.trim() === item.model.trim(),
    );
    let model = modelId;
    if (
      alias?.defaults !== undefined &&
      !('agent_id' in alias.defaults) &&
      cloudModelAliasOf(pipeline, alias.id)
    ) {
      model = uniqueAliasId(alias.id.trim(), aliases);
      aliases.push({
        ...alias,
        id: model,
        defaults: { ...alias.defaults, base: modelId },
      });
    }
    if (item.matrix !== undefined) {
      const replaced = withMatrixModel(item.jobId, job, item.matrix, model);
      if (replaced === null)
        return { ok: false, unconfirmed: [item.itemKey], unknown: [] };
      jobs[item.jobId] = replaced;
      applied.push({ itemKey: item.itemKey, modelId, from: item.model });
      continue;
    }
    const step = job.steps[item.stepIndex];
    if (step === undefined)
      return { ok: false, unconfirmed: [item.itemKey], unknown: [] };
    const steps = [...job.steps];
    steps[item.stepIndex] = {
      ...step,
      with: { ...step.with, [modelInputOf(step)]: model },
    };
    jobs[item.jobId] = { ...job, steps };
    applied.push({ itemKey: item.itemKey, modelId, from: item.model });
  }
  return {
    ok: true,
    pipeline: {
      ...pipeline,
      jobs,
      ...(aliases.length > 0 && { model_aliases: aliases }),
    },
    applied,
  };
}

function matrixValueText(value: PipelineJsonValue): string | null {
  if (typeof value === 'object' && value !== null) return null;
  return value === null ? '' : String(value).trim();
}

function withMatrixModel(
  jobId: string,
  job: Job,
  matrix: NonNullable<CloudModelPreflightItem['matrix']>,
  modelId: string,
): Job | null {
  const { axis, value } = matrix;
  if (value === undefined) {
    let replaced = 0;
    const steps = job.steps.map((step) => {
      const runs = modelActionOf(step);
      const written = runs === null ? undefined : step.with?.[runs.input];
      if (
        runs === null ||
        written === undefined ||
        matrixModelAxisOf(String(written)) !== axis
      )
        return step;
      replaced += 1;
      return { ...step, with: { ...step.with, [runs.input]: modelId } };
    });
    return replaced === 0 ? null : { ...job, steps };
  }
  let variants: PipelineMatrixCombination[];
  try {
    const strategy = normalizeMatrixStrategy(jobId, job.strategy);
    if (strategy === undefined || strategy.dynamic) return null;
    variants = expandStaticMatrix(jobId, strategy);
  } catch {
    return null;
  }
  let replaced = 0;
  const include = variants.map((variant) => {
    if (matrixValueText(variant[axis] ?? '') !== value) return variant;
    replaced += 1;
    return { ...variant, [axis]: modelId };
  });
  if (replaced === 0 || job.strategy === undefined) return null;
  return { ...job, strategy: { ...job.strategy, matrix: { include } } };
}

function modelInputOf(step: Step): string {
  return modelActionOf(step)?.input ?? 'model';
}

function uniqueAliasId(
  base: string,
  aliases: readonly { readonly id: string }[],
): string {
  for (let n = 1; ; n += 1) {
    const id = `${base}-cloud-${String(n)}`;
    if (!aliases.some((alias) => alias.id.trim() === id)) return id;
  }
}
