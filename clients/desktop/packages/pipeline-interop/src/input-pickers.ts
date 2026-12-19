import type { PipelineInputDef, PipelineInputPicker } from './document';

/**
 * The pickers a Run form draws today. `chat` and `bot` are accepted and
 * carried, but still show a text box (a Bot input has its own Bot picker
 * where a form knows it).
 */
export const RENDERED_INPUT_PICKERS = [
  'project',
  'task',
] as const satisfies readonly PipelineInputPicker[];

export type RenderedInputPicker = (typeof RENDERED_INPUT_PICKERS)[number];

function isRenderedInputPicker(value: unknown): value is RenderedInputPicker {
  return RENDERED_INPUT_PICKERS.some((picker) => picker === value);
}

/**
 * The picker a Run form draws for `def`, or `undefined`: a `string` input
 * with a rendered hint that the form shows at all. `hint-hide-ui-option`
 * hides an input unless it is required with no default, the same rule the
 * desktop and shared forms apply. A form still keeps a text box when it
 * can't list the choices (for a task, when it can't tell whose tasks).
 */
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

/** The project kind a creation step needs. */
export type PipelineInputProjectKind = 'code' | 'cowork';

/**
 * Whose tasks a task input names: the project or Bot the same step posts to,
 * either another input (`input`) or a fixed id (`id`).
 */
export type PipelineInputTaskPlace =
  | { readonly kind: 'project' | 'bot'; readonly input: string }
  | { readonly kind: 'project' | 'bot'; readonly id: string };

export interface InferredInputPicker {
  picker: PipelineInputPicker;
  /** Set when every creation step consuming a project input agrees on it. */
  projectKind?: PipelineInputProjectKind;
  /** Set when every step consuming a task input posts to the same place. */
  taskPlace?: PipelineInputTaskPlace;
}

/** A builtin step parameter that names a Canopy id, and the picker for it. */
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

/**
 * A whole `with` value that is one input reference, in dot or bracket form
 * (`inputs.x`, `inputs['x']`, `inputs["x"]`), as the executor resolves both.
 */
const INPUT_REFERENCE =
  /^\$\{\{\s*inputs(?:\.([A-Za-z0-9_-]+)|\[\s*(['"])([A-Za-z0-9_-]+)\2\s*\])\s*\}\}$/;

/**
 * Longer than any input reference. YAML aliases can repeat one long value
 * across many steps, so longer values are skipped unread.
 */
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

/**
 * Where `step` posts, as its `project_id` or `bot_id` names it: an input,
 * a fixed id, or `null` when it names neither or both, or takes the place
 * from an expression (an earlier step's output).
 */
function stepTaskPlace(
  step: Readonly<Record<string, unknown>>,
): PipelineInputTaskPlace | null {
  const places = (['project', 'bot'] as const).flatMap(
    (kind): (PipelineInputTaskPlace | null)[] => {
      const value: unknown = step[`${kind}_id`];
      if (typeof value !== 'string') return [];
      // Longer than any id or input reference: unread, like `referencedInput`
      // skips it, and the place stays unknown.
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

/**
 * The parameters of `step` that name a Canopy id, with their pickers. Only
 * these keys are read, so a step's work doesn't grow with its `with` map,
 * which YAML aliases can share across many steps.
 */
function stepPickerParams(
  uses: string,
): ReadonlyArray<readonly [string, PipelineInputPicker]> {
  const params = [...PICKER_BY_STEP_PARAM];
  // `builtin/create-worktree` also takes its project as `workspace_id`; on
  // other steps `workspace_id` is the step's own parameter.
  return uses === 'builtin/create-worktree'
    ? [...params, ['workspace_id', 'project']]
    : params;
}

/** Every builtin step with a `with` map; other YAML shapes are skipped. */
function builtinSteps(
  pipeline: unknown,
): { uses: string; with: Record<string, unknown> }[] {
  const jobs = isRecord(pipeline) ? pipeline.jobs : undefined;
  if (!isRecord(jobs)) return [];
  const steps: { uses: string; with: Record<string, unknown> }[] = [];
  for (const job of Object.values(jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    for (const step of job.steps) {
      const candidate: unknown = step;
      if (
        !isRecord(candidate) ||
        typeof candidate.uses !== 'string' ||
        !candidate.uses.startsWith('builtin/') ||
        !isRecord(candidate.with)
      ) {
        continue;
      }
      steps.push({ uses: candidate.uses, with: candidate.with });
    }
  }
  return steps;
}

/**
 * The picker each input names, read from the builtin steps that consume it:
 * an input passed whole as a step's `project_id`, `task_id`, `chat_id` or
 * `bot_id` (or `builtin/create-worktree`'s `workspace_id`). An input read
 * only in `run` scripts, inside a longer string, or as two different kinds
 * gets none. A task input also gets the place its steps post to, when they
 * all post to the same one.
 */
export function inferPipelineInputPickers(
  pipeline: unknown,
): Record<string, InferredInputPicker> {
  const pickers = new Map<string, Set<PipelineInputPicker>>();
  const projectKinds = new Map<string, Set<PipelineInputProjectKind>>();
  // `null` once two steps disagree, or one posts somewhere unknown.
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

/** Whether the author wrote a `hint-picker`, even one this version drops. */
function declaresPicker(def: unknown): boolean {
  return isRecord(def) && def['hint-picker'] !== undefined;
}

/**
 * `defs` with the inferred `hint-picker` added to each `string` input whose
 * author declared none. A declared hint always wins, even a value this
 * version doesn't know: pass the trigger's raw definitions as `declared` when
 * `defs` are normalized, since normalizing drops unknown values. A definition
 * that isn't an object is left as it is. Returns `defs` itself when nothing
 * changes.
 */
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
