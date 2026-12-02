import { scheduleRunEvent } from '@canopy/desktop-shared/lib/schedule-run-event';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import {
  getTriggerInputDefs,
  getTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';

/**
 * The trigger whose inputs a schedule's runs resolve (CAN-5782): `workflow`
 * for a definition that declares `workflow` without `dispatch`, else
 * `dispatch`, as the scheduler chooses the run's event.
 */
export function scheduleInputTrigger(
  pipeline:
    | { readonly on?: Parameters<typeof getTriggerTypes>[0] }
    | null
    | undefined,
): 'dispatch' | 'workflow' {
  return scheduleRunEvent(getTriggerTypes(pipeline?.on)) === 'workflow'
    ? 'workflow'
    : 'dispatch';
}

/** A declared input default as the text a schedule stores. */
export function inputDefaultText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return JSON.stringify(value);
}

/** The inputs a step reads (`inputs.project_id` and the like). */
function inputsTheStepsRead(pipeline: Pipeline | null): ReadonlySet<string> {
  if (!pipeline) return new Set();
  const read = new Set<string>();
  for (const match of JSON.stringify(pipeline.jobs).matchAll(
    /inputs\.([A-Za-z0-9_-]+)/g,
  ))
    if (match[1]) read.add(match[1]);
  return read;
}

/**
 * The inputs a schedule must fill in, in declared order: those with no
 * default that the YAML marks `required: true`, or that a step reads and the
 * YAML doesn't mark `required: false`. A run resolves a missing input to its
 * default, and fails only on a required one, so the form says what the YAML
 * says (CAN-7401: an owned chat workflow declares its inputs optional).
 */
export function scheduleRequiredInputs(
  pipeline: Pipeline | null,
): ReadonlySet<string> {
  const definitions =
    getTriggerInputDefs(pipeline?.on, scheduleInputTrigger(pipeline)) ?? {};
  const read = inputsTheStepsRead(pipeline);
  const required = new Set<string>();
  for (const [key, definition] of Object.entries(definitions)) {
    if (inputDefaultText(definition.default) !== undefined) continue;
    if (
      definition.required === true ||
      (definition.required !== false && read.has(key))
    )
      required.add(key);
  }
  return required;
}
