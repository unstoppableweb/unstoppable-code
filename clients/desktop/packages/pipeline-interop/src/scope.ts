import {
  PIPELINE_EXECUTION_SCOPES,
  type PipelineExecutionScope,
} from '@canopy/protocol/pipelines';

export const DEFAULT_PIPELINE_SCOPES: PipelineExecutionScope[] = ['directory'];

export const ALL_PIPELINE_EXECUTION_SCOPES: PipelineExecutionScope[] = [
  'global',
  'directory',
  'worktree',
];

function supportedScopesSuffix(): string {
  return `Supported values: ${PIPELINE_EXECUTION_SCOPES.join(', ')}`;
}

export function isPipelineExecutionScope(
  value: unknown,
): value is PipelineExecutionScope {
  if (typeof value !== 'string') {
    return false;
  }
  for (const scope of PIPELINE_EXECUTION_SCOPES) {
    if (value === scope) {
      return true;
    }
  }
  return false;
}

export interface NormalizePipelineScopeConfigOptions {
  defaultScopes: readonly PipelineExecutionScope[];
  location: string;
}

export function normalizePipelineScopeConfig(
  value: unknown,
  options: NormalizePipelineScopeConfigOptions,
): PipelineExecutionScope[] {
  const { defaultScopes, location } = options;

  if (value === undefined || value === null) {
    return [...defaultScopes];
  }

  if (typeof value === 'string') {
    if (!isPipelineExecutionScope(value)) {
      throw new Error(
        `${location} scope "${value}" is not supported. ${supportedScopesSuffix()}`,
      );
    }
    return [value];
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new Error(`${location} scope must contain at least one scope`);
    }

    const result: PipelineExecutionScope[] = [];
    for (const entry of value) {
      if (!isPipelineExecutionScope(entry)) {
        throw new Error(
          `${location} scope "${String(entry)}" is not supported. ${supportedScopesSuffix()}`,
        );
      }
      if (result.includes(entry)) {
        throw new Error(
          `${location} scope contains duplicate value "${entry}"`,
        );
      }
      result.push(entry);
    }
    return result;
  }

  throw new Error(`${location} scope must be a string or string array`);
}

export function normalizePipelineScopes(
  value: unknown,
  location: string,
): PipelineExecutionScope[] {
  return normalizePipelineScopeConfig(value, {
    defaultScopes: DEFAULT_PIPELINE_SCOPES,
    location,
  });
}

export function normalizeActionScopes(
  value: unknown,
  location: string,
): PipelineExecutionScope[] {
  return normalizePipelineScopeConfig(value, {
    defaultScopes: ALL_PIPELINE_EXECUTION_SCOPES,
    location,
  });
}

export function executionContextSatisfies(
  declaredScopes: readonly PipelineExecutionScope[],
  contextScope: PipelineExecutionScope,
): boolean {
  return (
    declaredScopes.includes(contextScope) ||
    (contextScope === 'worktree' && declaredScopes.includes('directory'))
  );
}

export function reachableExecutionContexts(
  declaredScopes: readonly PipelineExecutionScope[],
): PipelineExecutionScope[] {
  return PIPELINE_EXECUTION_SCOPES.filter((context) =>
    executionContextSatisfies(declaredScopes, context),
  );
}

export function scopesOverlap(
  left: readonly PipelineExecutionScope[],
  right: readonly PipelineExecutionScope[],
): boolean {
  const rightContexts = reachableExecutionContexts(right);
  return reachableExecutionContexts(left).some((context) =>
    rightContexts.includes(context),
  );
}
