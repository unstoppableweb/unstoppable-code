import type { PipelineInputDef, PipelineInputPicker } from './document';

export const RENDERED_INPUT_PICKERS = [
  'project',
  'task',
] as const satisfies readonly PipelineInputPicker[];

export type RenderedInputPicker = (typeof RENDERED_INPUT_PICKERS)[number];

function isRenderedInputPicker(value: unknown): value is RenderedInputPicker {
  return RENDERED_INPUT_PICKERS.some((picker) => picker === value);
}

export function renderedInputPicker(
  def: PipelineInputDef,
): RenderedInputPicker | undefined {
  const shown =
    def['hint-hide-ui-option'] !== true ||
    (def.required === true && def.default === undefined);
  const picker = def['hint-picker'];
  return shown &&
    (def.type ?? 'string') === 'string' &&
    isRenderedInputPicker(picker)
    ? picker
    : undefined;
}

export type PipelineInputProjectKind = 'code' | 'cowork';

export type PipelineInputTaskPlace =
  | { readonly kind: 'project' | 'bot'; readonly input: string }
  | { readonly kind: 'project' | 'bot'; readonly id: string };

export interface InferredInputPicker {
  picker: PipelineInputPicker;
  projectKind?: PipelineInputProjectKind;
  taskPlace?: PipelineInputTaskPlace;
}

const PICKER_BY_STEP_PARAM: ReadonlyMap<string, PipelineInputPicker> = new Map([
  ['project_id', 'project'],
  ['task_id', 'task'],
  ['chat_id', 'chat'],
  ['bot_id', 'bot'],
]);

const PROJECT_KIND_BY_STEP: ReadonlyMap<string, PipelineInputProjectKind> =
  new Map([
    ['builtin/create-worktree', 'code'],
    ['builtin/create-project-entry', 'cowork'],
  ]);

const INPUT_REFERENCE =
  /^\$\{\{\s*inputs(?:\.([A-Za-z0-9_-]+)|\[\s*(['"])([A-Za-z0-9_-]+)\2\s*\])\s*\}\}$/;

const MAX_REFERENCE_LENGTH = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function referencedInput(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_REFERENCE_LENGTH) {
    return null;
  }
  const match = INPUT_REFERENCE.exec(value.trim());
  return match?.[1] ?? match?.[3] ?? null;
}

function stepTaskPlace(
  step: Readonly<Record<string, unknown>>,
): PipelineInputTaskPlace | null {
  const places = (['project', 'bot'] as const).flatMap(
    (kind): (PipelineInputTaskPlace | null)[] => {
      const value: unknown = step[`${kind}_id`];
      if (typeof value !== 'string') return [];
      if (value.length > MAX_REFERENCE_LENGTH) return [null];
      if (value.trim() === '') return [];
      const input = referencedInput(value);
      if (input !== null) return [{ kind, input }];
      return value.includes('${{') ? [null] : [{ kind, id: value.trim() }];
    },
  );
  const [place, ...others] = places;
  return place === undefined || others.length > 0 ? null : place;
}

function samePlace(
  a: PipelineInputTaskPlace,
  b: PipelineInputTaskPlace,
): boolean {
  return (
    a.kind === b.kind &&
    ('input' in a ? a.input : `id:${a.id}`) ===
      ('input' in b ? b.input : `id:${b.id}`)
  );
}

function stepPickerParams(
  uses: string,
): ReadonlyArray<readonly [string, PipelineInputPicker]> {
  const params = [...PICKER_BY_STEP_PARAM];
  return uses === 'builtin/create-worktree'
    ? [...params, ['workspace_id', 'project']]
    : params;
}

function pipelineJobs(pipeline: unknown): Record<string, unknown>[] {
  const jobs = isRecord(pipeline) ? pipeline.jobs : undefined;
  return isRecord(jobs) ? Object.values(jobs).filter(isRecord) : [];
}

function pipelineSteps(pipeline: unknown): Record<string, unknown>[] {
  return pipelineJobs(pipeline).flatMap(({ steps }) => {
    const list: unknown[] = Array.isArray(steps) ? steps : [];
    return list.filter(isRecord);
  });
}

function builtinStep(
  step: Readonly<Record<string, unknown>>,
): { uses: string; with: Record<string, unknown> } | null {
  return typeof step.uses === 'string' &&
    step.uses.startsWith('builtin/') &&
    isRecord(step.with)
    ? { uses: step.uses, with: step.with }
    : null;
}

function builtinSteps(
  pipeline: unknown,
): { uses: string; with: Record<string, unknown> }[] {
  return pipelineSteps(pipeline).flatMap((step) => builtinStep(step) ?? []);
}

export function inferPipelineInputPickers(
  pipeline: unknown,
): Record<string, InferredInputPicker> {
  const pickers = new Map<string, Set<PipelineInputPicker>>();
  const projectKinds = new Map<string, Set<PipelineInputProjectKind>>();
  const taskPlaces = new Map<string, PipelineInputTaskPlace | null>();
  for (const step of builtinSteps(pipeline)) {
    for (const [param, picker] of stepPickerParams(step.uses)) {
      if (!Object.prototype.hasOwnProperty.call(step.with, param)) continue;
      const input = referencedInput(step.with[param]);
      if (input === null) continue;
      const seen = pickers.get(input) ?? new Set();
      seen.add(picker);
      pickers.set(input, seen);
      const created = PROJECT_KIND_BY_STEP.get(step.uses);
      if (picker === 'project' && created !== undefined) {
        const kinds = projectKinds.get(input) ?? new Set();
        kinds.add(created);
        projectKinds.set(input, kinds);
      }
      if (picker === 'task') {
        const place = stepTaskPlace(step.with);
        const seenPlace = taskPlaces.get(input);
        taskPlaces.set(
          input,
          place === null ||
            seenPlace === null ||
            (seenPlace !== undefined && !samePlace(seenPlace, place))
            ? null
            : place,
        );
      }
    }
  }
  const result: Record<string, InferredInputPicker> = {};
  for (const [input, seen] of pickers) {
    const [picker, ...others] = [...seen];
    if (picker === undefined || others.length > 0) continue;
    const [projectKind, ...otherKinds] = [...(projectKinds.get(input) ?? [])];
    const taskPlace = picker === 'task' ? taskPlaces.get(input) : undefined;
    result[input] =
      picker === 'project' &&
      projectKind !== undefined &&
      otherKinds.length === 0
        ? { picker, projectKind }
        : taskPlace !== undefined && taskPlace !== null
          ? { picker, taskPlace }
          : { picker };
  }
  return result;
}

const INPUT_MENTION =
  /\binputs\b(?:\s*(?:\.\s*([A-Za-z0-9_-]+)|\[\s*(['"])([A-Za-z0-9_-]+)\2\s*\]))?/g;

function mentionedInputs(value: unknown, names: readonly string[]): string[] {
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).flatMap((entry) =>
      mentionedInputs(entry, names),
    );
  }
  if (typeof value !== 'string' || !value.includes('${{')) return [];
  return [...value.matchAll(INPUT_MENTION)].flatMap(
    (match) => match[1] ?? match[3] ?? names,
  );
}

export type PipelineInputUse = PipelineInputPicker | 'unknown';

const RELAYED_REFERENCE = /\b(?:env|matrix|needs)\b/;

function readsRelayedValue(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.includes('${{') &&
    RELAYED_REFERENCE.test(value)
  );
}

function relayedValues(pipeline: unknown): unknown[] {
  return [
    isRecord(pipeline) ? pipeline.env : undefined,
    ...pipelineJobs(pipeline).flatMap((job) => [
      job.env,
      job.strategy,
      job.outputs,
    ]),
  ];
}

function stepIdFields(
  step: Readonly<Record<string, unknown>>,
): (readonly [unknown, PipelineInputUse])[] {
  const fields: (readonly [unknown, PipelineInputUse])[] = [];
  const { target } = step;
  if (isRecord(target)) {
    fields.push([target.workspace_id, 'project']);
    if (isRecord(target.worktree)) fields.push([target.worktree.id, 'unknown']);
  }
  const builtin = builtinStep(step);
  if (builtin === null) return fields;
  for (const [param, picker] of stepPickerParams(builtin.uses)) {
    if (Object.prototype.hasOwnProperty.call(builtin.with, param))
      fields.push([builtin.with[param], picker]);
  }
  if (builtin.uses === 'builtin/run-pipeline')
    fields.push([builtin.with.inputs, 'unknown']);
  return fields;
}

export function pipelineInputUses(
  pipeline: unknown,
  names: readonly string[],
): readonly (readonly [string, PipelineInputUse])[] {
  const uses = new Map<string, Set<PipelineInputUse>>();
  const add = (input: string, use: PipelineInputUse): void => {
    uses.set(input, (uses.get(input) ?? new Set()).add(use));
  };
  const fields = pipelineSteps(pipeline).flatMap(stepIdFields);
  for (const [value, use] of fields) {
    const input = referencedInput(value);
    if (input !== null) add(input, use);
    else for (const name of mentionedInputs(value, names)) add(name, 'unknown');
  }
  if (fields.some(([value]) => readsRelayedValue(value))) {
    for (const name of mentionedInputs(relayedValues(pipeline), names))
      add(name, 'unknown');
  }
  return [...uses].flatMap(([input, seen]) =>
    [...seen].map((use) => [input, use] as const),
  );
}

export function pipelineFixedIds(
  pipeline: unknown,
): readonly (readonly [string, PipelineInputPicker])[] {
  return pipelineSteps(pipeline)
    .flatMap(stepIdFields)
    .flatMap(([value, use]) =>
      use === 'unknown' ||
      typeof value !== 'string' ||
      value.trim() === '' ||
      value.includes('${{')
        ? []
        : [[value.trim(), use] as const],
    );
}

function declaresPicker(def: unknown): boolean {
  return isRecord(def) && def['hint-picker'] !== undefined;
}

export function withInferredInputPickers(
  defs: Record<string, PipelineInputDef>,
  pipeline: unknown,
  declared?: Readonly<Record<string, unknown>>,
): Record<string, PipelineInputDef> {
  const inferred = inferPipelineInputPickers(pipeline);
  let changed = false;
  const next: Record<string, PipelineInputDef> = {};
  for (const [name, def] of Object.entries(defs)) {
    const picker = inferred[name]?.picker;
    if (
      picker !== undefined &&
      isRecord(def) &&
      !declaresPicker(def) &&
      !declaresPicker(declared?.[name]) &&
      (def.type ?? 'string') === 'string'
    ) {
      next[name] = { ...def, 'hint-picker': picker };
      changed = true;
    } else {
      next[name] = def;
    }
  }
  return changed ? next : defs;
}
