import { scheduleRunEvent } from '@canopy/desktop-shared/lib/schedule-run-event';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import {
  getTriggerInputDefs,
  getTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';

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

export function inputDefaultText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return JSON.stringify(value);
}

function inputsTheStepsRead(pipeline: Pipeline | null): ReadonlySet<string> {
  if (!pipeline) return new Set();
  const read = new Set<string>();
  for (const match of JSON.stringify(pipeline.jobs).matchAll(
    /inputs\.([A-Za-z0-9_-]+)/g,
  ))
    if (match[1]) read.add(match[1]);
  return read;
}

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
