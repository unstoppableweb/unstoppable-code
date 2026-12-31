import type {
  Pipeline,
  PipelineInputDef,
  PipelineInputValue,
  PipelineTriggerType,
} from '@canopy/execution-engine/types/pipeline';
import {
  getTriggerInputDefs,
  getTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';
import { scheduleRunEvent } from '@canopy/desktop-shared/lib/schedule-run-event';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { isPipelineInputValue } from '@canopy/execution-engine/pipelines/json-values';
import type { NormalizedPipeline } from '@canopy/execution-engine/pipelines/types';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { withInferredInputPickers } from '@canopy/execution-engine/pipelines/input-pickers';
import { getDefaultShellForRenderer } from './default-shell';

export interface TriggerInputResolution {
  inputDefs: Record<string, PipelineInputDef>;
  error: string | null;
}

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

export function shouldShowPipelineInputInUi(def: PipelineInputDef): boolean {
  if (def['hint-hide-ui-option'] !== true) {
    return true;
  }

  return def.required === true && def.default === undefined;
}

export function getVisibleTriggerInputDefs(
  defs: Record<string, PipelineInputDef>,
): Record<string, PipelineInputDef> {
  return Object.fromEntries(
    Object.entries(defs).filter(([, def]) => shouldShowPipelineInputInUi(def)),
  );
}

export function resolveTriggerInputDefs(
  pipeline: NormalizedPipeline,
  triggerType: PipelineTriggerType,
  rawTrigger?: Parameters<typeof getTriggerInputDefs>[0],
): Record<string, PipelineInputDef> {
  const fromNormalized = pipeline.trigger_inputs?.[triggerType];
  if (fromNormalized && Object.keys(fromNormalized).length > 0) {
    return fromNormalized;
  }

  const fromRaw =
    rawTrigger != null
      ? getTriggerInputDefs(rawTrigger, triggerType)
      : undefined;
  return fromRaw ?? {};
}

export function resolvePipelineTriggerInputs(
  pipeline: Pipeline | null,
  triggerType: PipelineTriggerType,
): TriggerInputResolution {
  if (!pipeline) {
    return {
      inputDefs: {},
      error: null,
    };
  }

  try {
    const normalized = normalizePipeline(pipeline, {
      defaultShell: getDefaultShellForRenderer(),
    });
    return {
      inputDefs: withInferredInputPickers(
        resolveTriggerInputDefs(normalized, triggerType, pipeline.on),
        pipeline,
        getTriggerInputDefs(pipeline.on, triggerType),
      ),
      error: null,
    };
  } catch (error: unknown) {
    return {
      inputDefs: {},
      error:
        error instanceof Error
          ? error.message
          : 'Failed to load workflow trigger inputs',
    };
  }
}

export const JSON_INPUT_HELPER_TEXT = 'Enter a JSON array, object, or value.';
export const JSON_INPUT_ERROR_TEXT = 'Enter valid JSON.';

export function formatPipelineInputDefault(
  value: PipelineInputValue | undefined,
): string {
  if (value === undefined) {
    return '';
  }
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

export function formatJsonInputDefault(value: unknown): string {
  if (value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  return JSON.stringify(value, null, 2);
}

export function parseJsonInputValue(
  text: string,
): PipelineInputValue | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isPipelineInputValue(parsed) ? parsed : undefined;
}

export function isValidJsonInputValue(text: string): boolean {
  return parseJsonInputValue(text) !== undefined;
}

export function initializeInputValues(
  defs: Record<string, PipelineInputDef>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, def] of Object.entries(defs)) {
    if (def.default === undefined) {
      values[name] = '';
      continue;
    }
    values[name] =
      def.type === 'json'
        ? formatJsonInputDefault(def.default)
        : formatPipelineInputDefault(def.default);
  }
  return values;
}

const NO_BOT_INPUTS: ReadonlySet<string> = new Set();

export function seedInitialInputValues(
  defs: Record<string, PipelineInputDef>,
  initialInputs: Record<string, string> | undefined,
  botInputs: ReadonlySet<string> = NO_BOT_INPUTS,
): Record<string, string> {
  const values = initializeInputValues(defs);
  if (initialInputs) {
    for (const [name, value] of Object.entries(initialInputs)) {
      if (Object.prototype.hasOwnProperty.call(defs, name)) {
        values[name] = value;
      }
    }
  }
  for (const name of botInputs) {
    if (
      Object.prototype.hasOwnProperty.call(defs, name) &&
      (values[name]?.trim() ?? '') === ''
    ) {
      values[name] = APP_ADVISOR_BOT_ID;
    }
  }
  return values;
}

export function validateInputs(
  defs: Record<string, PipelineInputDef>,
  values: Record<string, string>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const [name, def] of Object.entries(defs)) {
    const value = values[name]?.trim() ?? '';
    const inputType = def.type ?? 'string';

    if (def.required && value === '') {
      errors[name] = 'This field is required';
      continue;
    }

    if (value === '') {
      continue;
    }

    if (inputType === 'number') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) {
        errors[name] = 'Must be a valid number';
        continue;
      }
      if (def.min !== undefined && parsed < def.min) {
        errors[name] = `Must be at least ${String(def.min)}`;
        continue;
      }
      if (def.max !== undefined && parsed > def.max) {
        errors[name] = `Must be at most ${String(def.max)}`;
        continue;
      }
    }

    if (inputType === 'choice' && def.options && !def.options.includes(value)) {
      errors[name] = `Must be one of: ${def.options.join(', ')}`;
      continue;
    }

    if (inputType === 'json' && !isValidJsonInputValue(value)) {
      errors[name] = JSON_INPUT_ERROR_TEXT;
    }
  }
  return errors;
}

export function buildSubmitPayload(
  defs: Record<string, PipelineInputDef>,
  values: Record<string, string>,
): Record<string, string> {
  const payload: Record<string, string> = {};
  for (const [name] of Object.entries(defs)) {
    const value = values[name]?.trim() ?? '';
    if (value !== '') {
      payload[name] = value;
    }
  }
  return payload;
}
