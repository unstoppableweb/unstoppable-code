import {
  API_PIPELINE_TRIGGER_TYPES,
  PIPELINE_EXECUTION_SCOPES,
  type ApiPipelineTriggerType,
  type PipelineExecutionScope,
} from '@canopy/protocol/pipelines';
import type {
  RemoteControlPipelineDefinitionJob,
  RemoteControlPipelineDefinitionStep,
  RemoteControlPipelineDefinitionViewModel,
} from '@canopy/protocol/remote-control/shell';
import { load } from 'js-yaml';
import {
  MAX_PIPELINE_SIZE_BYTES,
  pipelineTooLargeMessage,
} from './pipeline-size-limits';

export interface ParsedPipelineMetadata {
  rawPipeline: string;
  name: string;
  description: string;
  icon: string;
  version: string;
  triggerTypes: ApiPipelineTriggerType[];
  scopes: PipelineExecutionScope[];
}

const MAX_PUBLIC_JOBS = 50;
const MAX_PUBLIC_STEPS_PER_JOB = 100;
const MAX_PUBLIC_TOTAL_STEPS = 500;
const MAX_PUBLIC_TEXT_LENGTH = 200;
const VALID_TRIGGER_TYPES = API_PIPELINE_TRIGGER_TYPES;

type PipelineObject = Record<string, unknown>;

export class PipelineParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelineParseError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptionalString(
  value: unknown,
  fieldName: string,
  maxLength: number,
): string {
  if (value == null) {
    return '';
  }

  if (typeof value !== 'string') {
    throw new PipelineParseError(`${fieldName} must be a string`);
  }

  if (value.length > maxLength) {
    throw new PipelineParseError(
      `${fieldName} must be at most ${maxLength} characters`,
    );
  }

  return value;
}

function parseTriggerString(value: string): ApiPipelineTriggerType {
  const triggerType = VALID_TRIGGER_TYPES.find((type) => type === value);
  if (triggerType) {
    return triggerType;
  }

  throw new PipelineParseError(`Unsupported trigger type: ${value}`);
}

function parseTriggerTypes(value: unknown): ApiPipelineTriggerType[] {
  if (typeof value === 'string') {
    return [parseTriggerString(value)];
  }

  if (!isRecord(value)) {
    throw new PipelineParseError(
      '`on` must be a supported trigger string or object',
    );
  }

  const keys = Object.keys(value);

  if (keys.length === 0) {
    throw new PipelineParseError('Workflow must declare at least one trigger');
  }

  const triggerTypes = keys.map(parseTriggerString);

  if (triggerTypes.length === 0) {
    throw new PipelineParseError('Workflow must declare at least one trigger');
  }

  return [...new Set(triggerTypes)];
}

function parseExecutionScope(value: string): PipelineExecutionScope {
  const scope = PIPELINE_EXECUTION_SCOPES.find(
    (candidate) => candidate === value,
  );

  if (scope) {
    return scope;
  }

  throw new PipelineParseError(`Unsupported execution scope: ${value}`);
}

export function parseExecutionScopes(value: unknown): PipelineExecutionScope[] {
  if (value === undefined || value === null) {
    return ['directory'];
  }

  if (typeof value === 'string') {
    return [parseExecutionScope(value)];
  }

  if (!Array.isArray(value) || value.length === 0) {
    throw new PipelineParseError('`scope` must be a string or non-empty array');
  }

  const scopes = value.map((entry) => {
    if (typeof entry !== 'string') {
      throw new PipelineParseError('`scope` entries must be strings');
    }
    return parseExecutionScope(entry);
  });
  if (new Set(scopes).size !== scopes.length) {
    throw new PipelineParseError('`scope` must not contain duplicate values');
  }

  return scopes;
}

function unwrapPipelineDocument(parsed: unknown): PipelineObject {
  if (!isRecord(parsed)) {
    throw new PipelineParseError('Workflow document must be an object');
  }

  if ('pipeline' in parsed) {
    const wrappedPipeline = parsed.pipeline;

    if (!isRecord(wrappedPipeline)) {
      throw new PipelineParseError('`pipeline` must be an object');
    }

    return wrappedPipeline;
  }

  return parsed;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// YAML allows tab, line feed, and carriage return, and no other C0 control
// character. js-yaml still accepts them inside comments. JSON escapes each as
// six bytes, which `MAX_PIPELINE_REQUEST_BODY_BYTES` relies on never happening.
const DISALLOWED_CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

/**
 * Rejects content a client may not write: C0 control characters other than
 * tab, line feed, and carriage return. Applied to request content on create
 * and on changed updates only, so content already stored (a legacy pipeline,
 * or a public share's pin) stays readable, savable, and manageable.
 */
export function assertPipelineContentWritable(rawPipeline: string): void {
  const match = DISALLOWED_CONTROL_CHARACTER.exec(rawPipeline);
  if (!match) return;
  const line = rawPipeline.slice(0, match.index).split('\n').length;
  throw new PipelineParseError(
    `Line ${String(line)} has a control character YAML doesn't allow. Remove it and try again.`,
  );
}

function loadPipelineDocument(rawPipeline: string): PipelineObject {
  if (!rawPipeline.trim()) {
    throw new PipelineParseError('Workflow content cannot be empty');
  }

  const sizeBytes = Buffer.byteLength(rawPipeline, 'utf8');
  if (sizeBytes > MAX_PIPELINE_SIZE_BYTES) {
    throw new PipelineParseError(pipelineTooLargeMessage(sizeBytes));
  }

  let parsed: unknown;

  try {
    parsed = load(rawPipeline);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to parse workflow';

    throw new PipelineParseError(message);
  }

  return unwrapPipelineDocument(parsed);
}

export function parsePipelineMetadata(
  rawPipeline: string,
): ParsedPipelineMetadata {
  return pipelineMetadataFromDocument(
    rawPipeline,
    loadPipelineDocument(rawPipeline),
  );
}

function pipelineMetadataFromDocument(
  rawPipeline: string,
  pipeline: PipelineObject,
): ParsedPipelineMetadata {
  const name = pipeline.name;

  if (typeof name !== 'string' || !name.trim()) {
    throw new PipelineParseError('Workflow name is required');
  }

  if (name.length > 256) {
    throw new PipelineParseError(
      'Workflow name must be at most 256 characters',
    );
  }

  return {
    rawPipeline,
    name: name.trim(),
    description: parseOptionalString(
      pipeline.description,
      'description',
      65_535,
    ),
    icon: parseOptionalString(pipeline.icon, 'icon', 128),
    version: parseOptionalString(pipeline.version, 'version', 64),
    triggerTypes: parseTriggerTypes(pipeline.on),
    scopes: parseExecutionScopes(pipeline.scope),
  };
}

const TRIGGER_LABELS: Record<ApiPipelineTriggerType, string> = {
  dispatch: 'Manual',
  plan_ready: 'Plan ready',
  task_ready: 'Task ready',
  workflow: 'Workflow',
};

export interface PublicPipelineDefinition {
  definition: RemoteControlPipelineDefinitionViewModel;
  truncated: boolean;
}

/**
 * Projection of a pinned pipeline snapshot into the shared PipelineReadDetail
 * view model. Bounds mirror the public step-list limits so an anonymous page
 * never materializes an unbounded definition from author-controlled YAML;
 * validation failures throw {@link PipelineParseError} for the caller.
 */
export function parsePipelineDefinitionViewModel(
  rawPipeline: string,
): PublicPipelineDefinition {
  // One YAML load serves both the metadata and the projection.
  const pipeline = loadPipelineDocument(rawPipeline);
  const metadata = pipelineMetadataFromDocument(rawPipeline, pipeline);
  let truncated = false;
  const limitText = (value: unknown): string | null => {
    const text = nonEmptyString(value);
    if (!text || text.length <= MAX_PUBLIC_TEXT_LENGTH) return text;
    truncated = true;
    return `${text.slice(0, MAX_PUBLIC_TEXT_LENGTH - 1)}…`;
  };

  const jobs: RemoteControlPipelineDefinitionJob[] = [];
  if (isRecord(pipeline.jobs)) {
    const jobIds = Object.keys(pipeline.jobs);
    if (jobIds.length > MAX_PUBLIC_JOBS) truncated = true;
    let totalSteps = 0;
    for (const jobId of jobIds.slice(0, MAX_PUBLIC_JOBS)) {
      if (totalSteps >= MAX_PUBLIC_TOTAL_STEPS) {
        truncated = true;
        break;
      }
      const value = pipeline.jobs[jobId];
      if (!isRecord(value)) continue;
      const stepsSource = Array.isArray(value.steps) ? value.steps : [];
      const stepLimit = Math.min(
        MAX_PUBLIC_STEPS_PER_JOB,
        MAX_PUBLIC_TOTAL_STEPS - totalSteps,
      );
      if (stepsSource.length > stepLimit) truncated = true;
      // Bound the job key before it feeds fallback step ids: a raw oversized
      // key would otherwise be copied into every generated id.
      const boundedJobId = limitText(jobId) ?? 'job';
      const steps: RemoteControlPipelineDefinitionStep[] = [];
      stepsSource.slice(0, stepLimit).forEach((step, index) => {
        if (!isRecord(step)) return;
        const uses = limitText(step.uses);
        const runFirstLine = nonEmptyString(step.run)?.split(/\r?\n/, 1)[0];
        steps.push({
          id: limitText(step.id) ?? `${boundedJobId}-step-${String(index + 1)}`,
          name:
            limitText(step.name) ??
            limitText(step.id) ??
            `Step ${String(index + 1)}`,
          kind: uses ? 'action' : runFirstLine ? 'script' : 'incomplete',
          usesSummary: uses ?? limitText(runFirstLine) ?? 'Not configured',
        });
      });
      totalSteps += steps.length;
      const needsSource =
        typeof value.needs === 'string'
          ? [value.needs]
          : Array.isArray(value.needs)
            ? value.needs
            : [];
      if (needsSource.length > MAX_PUBLIC_JOBS) truncated = true;
      const dependencies: string[] = [];
      for (const entry of needsSource.slice(0, MAX_PUBLIC_JOBS)) {
        const bounded = limitText(entry);
        if (bounded) dependencies.push(bounded);
      }
      jobs.push({
        id: boundedJobId,
        name: limitText(value.name) ?? boundedJobId,
        dependencies,
        steps,
      });
    }
  }

  const boundedDescription = limitText(metadata.description);
  const definition: RemoteControlPipelineDefinitionViewModel = {
    name: limitText(metadata.name) ?? metadata.name,
    ...(boundedDescription ? { description: boundedDescription } : {}),
    ...(metadata.version ? { version: metadata.version } : {}),
    ...(metadata.icon ? { icon: metadata.icon } : {}),
    triggerSummary: metadata.triggerTypes
      .map((trigger) => TRIGGER_LABELS[trigger])
      .join(', '),
    scopes: metadata.scopes,
    jobs,
    canonicalYaml: rawPipeline,
  };
  return { definition, truncated };
}
