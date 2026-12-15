/**
 * How a run resolves its workflow inputs: the declared definitions for the
 * event it starts from, and the provided values checked and typed against
 * them. The desktop executor and the shared Bot install gate (CAN-9550) both
 * call these, so a shared routine is held to the executor's own rules. The
 * executor re-exports them.
 */
import type {
  PipelineInputDef,
  PipelineInputValue,
  PipelineTriggerType,
  NormalizedPipeline,
} from './document';
import { isPipelineInputValue } from './json-values';
import { resolvePipelineModelAlias } from './normalize-pipeline';

/** One provided value checked and typed against its definition. */
export function parsePipelineInputValue(
  name: string,
  definition: PipelineInputDef,
  rawValue: string,
): PipelineInputValue {
  switch (definition.type ?? 'string') {
    case 'string':
      return rawValue;
    case 'number': {
      const trimmed = rawValue.trim();
      const parsed = Number(trimmed);
      if (!trimmed || !Number.isFinite(parsed)) {
        throw new Error(`Workflow input "${name}" must be a finite number`);
      }
      if (definition.min !== undefined && parsed < definition.min) {
        throw new Error(
          `Workflow input "${name}" must be greater than or equal to ${String(definition.min)}`,
        );
      }
      if (definition.max !== undefined && parsed > definition.max) {
        throw new Error(
          `Workflow input "${name}" must be less than or equal to ${String(definition.max)}`,
        );
      }
      return parsed;
    }
    case 'boolean': {
      const normalized = rawValue.trim().toLowerCase();
      if (normalized === 'true') {
        return true;
      }
      if (normalized === 'false') {
        return false;
      }
      throw new Error(`Workflow input "${name}" must be "true" or "false"`);
    }
    case 'choice': {
      // Choice options on the `model` input are normalized to concrete model
      // ids by `normalizePipeline`, so a provided alias (`$cheap`) must go
      // through the same resolution before comparison — and the resolved id
      // is what flows downstream so validation and execution agree.
      const candidate =
        name === 'model' ? resolvePipelineModelAlias(rawValue) : rawValue;
      if (definition.options?.includes(candidate)) {
        return candidate;
      }
      throw new Error(
        `Workflow input "${name}" must be one of: ${(definition.options ?? []).join(', ')}`,
      );
    }
    case 'json':
      try {
        const parsed: unknown = JSON.parse(rawValue);
        if (!isPipelineInputValue(parsed)) {
          throw new Error('not JSON-safe');
        }
        return parsed;
      } catch {
        throw new Error(`Workflow input "${name}" must be valid JSON`);
      }
  }
}

export function getNormalizedTriggerInputDefs(
  normalizedPipeline: NormalizedPipeline,
  eventName: PipelineTriggerType,
): Record<string, PipelineInputDef> | undefined {
  if (eventName === 'dispatch') {
    return (
      normalizedPipeline.trigger_inputs?.dispatch ?? normalizedPipeline.inputs
    );
  }

  if (normalizedPipeline.trigger_inputs) {
    return normalizedPipeline.trigger_inputs[eventName];
  }

  return undefined;
}

export function resolvePipelineInputs(
  definitions: Record<string, PipelineInputDef> | undefined,
  provided: Record<string, string> | undefined,
): Record<string, PipelineInputValue> {
  const declaredInputs = definitions ?? {};
  const rawInputs = provided ?? {};
  const resolved: Record<string, PipelineInputValue> = {};
  const errors: string[] = [];

  for (const inputName of Object.keys(rawInputs)) {
    if (!(inputName in declaredInputs)) {
      errors.push(`Workflow input "${inputName}" is not declared`);
    }
  }

  for (const [inputName, definition] of Object.entries(declaredInputs)) {
    const rawValue = rawInputs[inputName];
    if (rawValue !== undefined) {
      try {
        resolved[inputName] = parsePipelineInputValue(
          inputName,
          definition,
          rawValue,
        );
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
      continue;
    }

    if (definition.default !== undefined) {
      resolved[inputName] = definition.default;
      continue;
    }

    if (definition.required) {
      errors.push(`Workflow input "${inputName}" is required`);
    }
  }

  if (errors.length > 0) {
    throw new Error(
      [
        'Workflow input validation failed:',
        ...errors.map((error) => `- ${error}`),
      ].join('\n'),
    );
  }

  return resolved;
}
