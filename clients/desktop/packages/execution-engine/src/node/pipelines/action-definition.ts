import * as yaml from 'js-yaml';
import type {
  ActionDefinition,
  ActionInputDef,
  ActionOutputDef,
  ActionRuns,
  HostActionNodeFallback,
  Step,
} from '@canopy/execution-engine/types/pipeline';
import { parseLogFormatHint } from '@canopy/execution-engine/types/pipeline';
import { normalizeActionScopes } from '@canopy/execution-engine/pipelines/scope';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStep(value: unknown): value is Step {
  return isRecord(value);
}

function isActionInputDef(value: unknown): value is ActionInputDef {
  return isRecord(value);
}

function isActionOutputDef(value: unknown): value is ActionOutputDef {
  return isRecord(value);
}

function isActionInputs(
  value: unknown,
): value is Record<string, ActionInputDef> {
  return isRecord(value) && Object.values(value).every(isActionInputDef);
}

function isActionOutputs(
  value: unknown,
): value is Record<string, ActionOutputDef> {
  return isRecord(value) && Object.values(value).every(isActionOutputDef);
}

function parseOptionalDescription(
  value: unknown,
  filePath: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Action "${filePath}" has an invalid description`);
  }
  return value;
}

function parseActionInputs(
  value: unknown,
  filePath: string,
): Record<string, ActionInputDef> | undefined {
  if (value === undefined) return undefined;
  if (!isActionInputs(value)) {
    throw new Error(`Action "${filePath}" has invalid inputs`);
  }
  return value;
}

function parseActionOutputs(
  value: unknown,
  filePath: string,
): Record<string, ActionOutputDef> | undefined {
  if (value === undefined) return undefined;
  if (!isActionOutputs(value)) {
    throw new Error(`Action "${filePath}" has invalid outputs`);
  }
  return value;
}

function parseCompositeSteps(steps: unknown, filePath: string): Step[] {
  if (!Array.isArray(steps)) {
    throw new Error(
      `Composite action "${filePath}" requires an array of runs.steps`,
    );
  }

  return steps.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      throw new Error(
        `Composite action "${filePath}" has an invalid step at index ${index}`,
      );
    }
    if (!isStep(step)) {
      throw new Error(
        `Composite action "${filePath}" has an invalid step at index ${index}`,
      );
    }
    return step;
  });
}

function parseActionRuns(
  runs: unknown,
  filePath: string,
  bundled: boolean,
): ActionRuns {
  if (!isRecord(runs)) {
    throw new Error(`Invalid action runs block in ${filePath}`);
  }

  const using = runs.using;
  switch (using) {
    case 'node':
    case 'python':
    case 'tsx': {
      const main = runs.main;
      if (typeof main !== 'string' || !main.trim()) {
        throw new Error(`Action "${filePath}" requires a non-empty runs.main`);
      }
      return { using, main };
    }
    case 'composite': {
      const steps = parseCompositeSteps(runs.steps, filePath);
      return { using, steps };
    }
    case 'pipeline':
      return { using };
    case 'host': {
      if (!bundled) {
        throw new Error(
          `Action "${filePath}" uses runs.using "host", which only bundled actions may use`,
        );
      }
      if (runs.fallback === undefined) {
        return { using };
      }
      return { using, fallback: parseHostFallback(runs.fallback, filePath) };
    }
    default:
      throw new Error(`Unsupported action runtime in ${filePath}`);
  }
}

function parseHostFallback(
  fallback: unknown,
  filePath: string,
): HostActionNodeFallback {
  if (!isRecord(fallback) || fallback.using !== 'node') {
    throw new Error(
      `Action "${filePath}" runs.fallback must declare using "node"`,
    );
  }
  const main = fallback.main;
  if (typeof main !== 'string' || !main.trim()) {
    throw new Error(
      `Action "${filePath}" requires a non-empty runs.fallback.main`,
    );
  }
  return { using: 'node', main };
}

export function parseActionDefinition(
  raw: string,
  filePath: string,
  options: { bundled: boolean },
): ActionDefinition {
  const parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  if (!isRecord(parsed)) {
    throw new Error(`Invalid action definition in ${filePath}`);
  }

  const name = parsed.name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`Action "${filePath}" is missing a valid name`);
  }
  const description = parseOptionalDescription(parsed.description, filePath);
  const inputs = parseActionInputs(parsed.inputs, filePath);
  const outputs = parseActionOutputs(parsed.outputs, filePath);

  return {
    name,
    ...(description !== undefined ? { description } : {}),
    scopes: normalizeActionScopes(parsed.scope, `Action "${filePath}"`),
    ...(parsed.log_format_hint !== undefined
      ? {
          log_format_hint: parseLogFormatHint(
            parsed.log_format_hint,
            `Action "${filePath}"`,
          ),
        }
      : {}),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
    runs: parseActionRuns(parsed.runs, filePath, options.bundled),
  };
}
