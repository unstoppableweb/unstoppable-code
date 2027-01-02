import {
  WORKFLOW_WEBHOOK_LIMITS,
  type WorkflowWebhookInputDef,
  type WorkflowWebhookInputFieldError,
  type WorkflowWebhookInputPolicy,
  type WorkflowWebhookInputValue,
  type WorkflowWebhookManifest,
  type WorkflowWebhookOutputMapping,
  type WorkflowWebhookRunError,
} from '@canopy/protocol/workflow-webhooks';
import type { PipelineInputDef } from './document';
import { isPipelineInputValue } from './json-values';

export function workflowWebhookInputDefFrom(
  definition: PipelineInputDef,
): WorkflowWebhookInputDef {
  return {
    type: definition.type ?? 'string',
    required: definition.required === true,
    hasDefault: definition.default !== undefined,
    ...(definition.description === undefined
      ? {}
      : { description: definition.description.slice(0, 1_000) }),
    ...(definition.options === undefined
      ? {}
      : { options: definition.options.slice(0, 500) }),
    ...(definition.min === undefined ? {} : { min: definition.min }),
    ...(definition.max === undefined ? {} : { max: definition.max }),
  };
}

export function workflowWebhookInputDefsFrom(
  definitions: Record<string, PipelineInputDef> | undefined,
): Record<string, WorkflowWebhookInputDef> {
  const result: Record<string, WorkflowWebhookInputDef> = {};
  for (const [name, definition] of Object.entries(definitions ?? {}))
    setOwnEntry(result, name, workflowWebhookInputDefFrom(definition));
  return result;
}

function fieldError(
  input: string,
  issue: WorkflowWebhookInputFieldError['issue'],
  message: string,
): WorkflowWebhookInputFieldError {
  return { input, issue, message };
}

function isModelAlias(name: string, value: string): boolean {
  return name === 'model' && value.startsWith('$');
}

export function workflowWebhookInputValueIssue(
  name: string,
  definition: WorkflowWebhookInputDef,
  value: unknown,
): WorkflowWebhookInputFieldError | null {
  switch (definition.type) {
    case 'string':
      return typeof value === 'string'
        ? null
        : fieldError(name, 'type', `"${name}" must be a string.`);
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value))
        return fieldError(name, 'type', `"${name}" must be a finite number.`);
      if (definition.min !== undefined && value < definition.min)
        return fieldError(
          name,
          'range',
          `"${name}" must be at least ${String(definition.min)}.`,
        );
      if (definition.max !== undefined && value > definition.max)
        return fieldError(
          name,
          'range',
          `"${name}" must be at most ${String(definition.max)}.`,
        );
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean'
        ? null
        : fieldError(name, 'type', `"${name}" must be true or false.`);
    case 'choice':
      if (typeof value !== 'string')
        return fieldError(name, 'type', `"${name}" must be a string.`);
      return (definition.options ?? []).includes(value) ||
        isModelAlias(name, value)
        ? null
        : fieldError(
            name,
            'choice',
            `"${name}" must be one of: ${(definition.options ?? []).join(', ')}.`,
          );
    case 'json':
      return isPipelineInputValue(value)
        ? null
        : fieldError(name, 'json', `"${name}" must be a JSON value.`);
    default:
      return fieldError(name, 'unknown', `"${name}" isn't a known input.`);
  }
}

export function ownEntry<T>(
  record: Readonly<Record<string, T>>,
  name: string,
): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, name)
    ? record[name]
    : undefined;
}

function hasOwnEntry(record: object, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, name);
}

export function setOwnEntry<T>(
  record: Record<string, T>,
  name: string,
  value: T,
): void {
  Object.defineProperty(record, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateWorkflowWebhookRequestInputs(
  contract: {
    readonly exposedInputs: Readonly<Record<string, WorkflowWebhookInputDef>>;
    readonly fixedInputNames: readonly string[];
  },
  provided: unknown,
):
  | {
      readonly ok: true;
      readonly values: Readonly<Record<string, WorkflowWebhookInputValue>>;
    }
  | {
      readonly ok: false;
      readonly errors: readonly WorkflowWebhookInputFieldError[];
    } {
  if (provided !== undefined && !isPlainRecord(provided))
    return {
      ok: false,
      errors: [fieldError('inputs', 'type', '`inputs` must be an object.')],
    };
  const raw: Record<string, unknown> = isPlainRecord(provided)
    ? { ...provided }
    : {};
  const fixed = new Set(contract.fixedInputNames);
  const errors: WorkflowWebhookInputFieldError[] = [];
  const values: Record<string, WorkflowWebhookInputValue> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (fixed.has(name)) {
      errors.push(
        fieldError(name, 'fixed', `"${name}" is fixed by the binding.`),
      );
      continue;
    }
    const definition = ownEntry(contract.exposedInputs, name);
    if (definition === undefined) {
      errors.push(
        fieldError(
          name,
          'unknown',
          `"${name}" isn't an input this binding accepts.`,
        ),
      );
      continue;
    }
    const issue = workflowWebhookInputValueIssue(name, definition, value);
    if (issue !== null) {
      errors.push(issue);
      continue;
    }
    if (isPipelineInputValue(value)) setOwnEntry(values, name, value);
  }
  for (const [name, definition] of Object.entries(contract.exposedInputs)) {
    if (hasOwnEntry(raw, name)) continue;
    if (definition.required && !definition.hasDefault)
      errors.push(fieldError(name, 'required', `"${name}" is required.`));
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, values };
}

export function encodeWorkflowWebhookLaunchValue(
  value: WorkflowWebhookInputValue,
): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return JSON.stringify(value);
}

export function workflowWebhookLaunchInputs(
  declared: Readonly<Record<string, PipelineInputDef>>,
  policy: WorkflowWebhookInputPolicy,
  provided: unknown,
):
  | { readonly ok: true; readonly launch: Readonly<Record<string, string>> }
  | {
      readonly ok: false;
      readonly errors: readonly WorkflowWebhookInputFieldError[];
    } {
  const exposedInputs: Record<string, WorkflowWebhookInputDef> = {};
  for (const name of policy.exposed) {
    const definition = ownEntry(declared, name);
    if (definition !== undefined)
      setOwnEntry(exposedInputs, name, workflowWebhookInputDefFrom(definition));
  }
  const fixedInputNames = Object.keys(policy.fixed);
  const request = validateWorkflowWebhookRequestInputs(
    { exposedInputs, fixedInputNames },
    provided,
  );
  if (!request.ok) return request;
  const errors: WorkflowWebhookInputFieldError[] = [];
  const launch: Record<string, string> = {};
  for (const [name, value] of Object.entries(policy.fixed)) {
    const definition = ownEntry(declared, name);
    if (definition === undefined) {
      errors.push(
        fieldError(
          name,
          'unknown',
          `The fixed input "${name}" is no longer declared.`,
        ),
      );
      continue;
    }
    const issue = workflowWebhookInputValueIssue(
      name,
      workflowWebhookInputDefFrom(definition),
      value,
    );
    if (issue !== null) {
      errors.push(issue);
      continue;
    }
    setOwnEntry(launch, name, encodeWorkflowWebhookLaunchValue(value));
  }
  for (const [name, value] of Object.entries(request.values))
    setOwnEntry(launch, name, encodeWorkflowWebhookLaunchValue(value));
  for (const [name, definition] of Object.entries(declared)) {
    if (hasOwnEntry(launch, name)) continue;
    if (definition.required === true && definition.default === undefined)
      errors.push(fieldError(name, 'required', `"${name}" is required.`));
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, launch };
}

export function workflowWebhookInputPolicyErrors(
  declared: Readonly<Record<string, PipelineInputDef>>,
  policy: WorkflowWebhookInputPolicy,
): readonly WorkflowWebhookInputFieldError[] {
  const errors: WorkflowWebhookInputFieldError[] = [];
  for (const name of policy.exposed)
    if (ownEntry(declared, name) === undefined)
      errors.push(fieldError(name, 'unknown', `"${name}" isn't declared.`));
  for (const [name, value] of Object.entries(policy.fixed)) {
    const definition = ownEntry(declared, name);
    if (definition === undefined) {
      errors.push(fieldError(name, 'unknown', `"${name}" isn't declared.`));
      continue;
    }
    const issue = workflowWebhookInputValueIssue(
      name,
      workflowWebhookInputDefFrom(definition),
      value,
    );
    if (issue !== null) errors.push(issue);
  }
  return errors;
}

export function workflowWebhookManifest(
  declared: Readonly<Record<string, PipelineInputDef>>,
  policy: WorkflowWebhookInputPolicy,
  outputs: WorkflowWebhookOutputMapping,
): WorkflowWebhookManifest {
  const exposedInputs: Record<string, WorkflowWebhookInputDef> = {};
  for (const name of policy.exposed) {
    const definition = ownEntry(declared, name);
    if (definition !== undefined)
      setOwnEntry(exposedInputs, name, workflowWebhookInputDefFrom(definition));
  }
  const outputView: WorkflowWebhookManifest['outputs'] = {};
  for (const [name, selector] of Object.entries(outputs))
    setOwnEntry(outputView, name, {
      decode: selector.decode,
      required: selector.required,
    });
  return {
    exposedInputs,
    fixedInputNames: Object.keys(policy.fixed),
    outputs: outputView,
  };
}

export interface WorkflowWebhookDeclaredOutput {
  readonly jobId: string;
  readonly output: string;
  readonly matrix: boolean;
}

export function workflowWebhookOutputMappingErrors(
  mapping: WorkflowWebhookOutputMapping,
  declared: readonly WorkflowWebhookDeclaredOutput[],
): readonly string[] {
  const errors: string[] = [];
  if (Object.keys(mapping).length > WORKFLOW_WEBHOOK_LIMITS.maxOutputs)
    errors.push(
      `Export at most ${String(WORKFLOW_WEBHOOK_LIMITS.maxOutputs)} results.`,
    );
  for (const [name, selector] of Object.entries(mapping)) {
    const match = declared.find(
      (output) =>
        output.jobId === selector.jobId && output.output === selector.output,
    );
    if (match === undefined)
      errors.push(
        `"${name}" selects ${selector.jobId}.${selector.output}, which the workflow doesn't declare.`,
      );
    else if (match.matrix)
      errors.push(
        `"${name}" selects an output of the matrix job ${selector.jobId}. Export it from a job that combines the variants.`,
      );
  }
  return errors;
}

export type WorkflowWebhookJobOutputs =
  | {
      readonly kind: 'single';
      readonly outputs: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'matrix' }
  | { readonly kind: 'missing' };

const encoder = new TextEncoder();

function byteLength(value: string): number {
  return encoder.encode(value).length;
}

function outputError(
  code: WorkflowWebhookRunError['code'],
  message: string,
): { readonly ok: false; readonly error: WorkflowWebhookRunError } {
  return {
    ok: false,
    error: {
      code,
      message: message.slice(0, WORKFLOW_WEBHOOK_LIMITS.errorMessageMax),
    },
  };
}

export function projectWorkflowWebhookOutputs(
  mapping: WorkflowWebhookOutputMapping,
  read: (jobId: string) => WorkflowWebhookJobOutputs,
  isUnsafe: (value: string) => boolean = () => false,
):
  | {
      readonly ok: true;
      readonly values: Readonly<Record<string, WorkflowWebhookInputValue>>;
    }
  | { readonly ok: false; readonly error: WorkflowWebhookRunError } {
  const entries: [string, WorkflowWebhookInputValue][] = [];
  for (const [name, selector] of Object.entries(mapping)) {
    const job = read(selector.jobId);
    if (job.kind === 'matrix')
      return outputError(
        'output_missing',
        `"${name}" selects a matrix job, which has no single value.`,
      );
    const raw =
      job.kind === 'single'
        ? ownEntry(job.outputs, selector.output)
        : undefined;
    if (raw === undefined) {
      if (selector.required)
        return outputError(
          'output_missing',
          `The workflow finished without the required result "${name}".`,
        );
      continue;
    }
    if (isUnsafe(raw))
      return outputError(
        'output_unsafe',
        `The result "${name}" looks like it contains a secret, so it wasn't exported.`,
      );
    if (selector.decode === 'string') {
      entries.push([name, raw]);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return outputError(
        'output_invalid_json',
        `The result "${name}" isn't valid JSON.`,
      );
    }
    if (!isPipelineInputValue(parsed))
      return outputError(
        'output_invalid_json',
        `The result "${name}" isn't a plain JSON value.`,
      );
    entries.push([name, parsed]);
  }
  const values: Record<string, WorkflowWebhookInputValue> =
    Object.fromEntries(entries);
  if (byteLength(JSON.stringify(values)) > WORKFLOW_WEBHOOK_LIMITS.resultBytes)
    return outputError(
      'output_too_large',
      `The results are larger than ${String(WORKFLOW_WEBHOOK_LIMITS.resultBytes / 1024)} KiB.`,
    );
  return { ok: true, values };
}
