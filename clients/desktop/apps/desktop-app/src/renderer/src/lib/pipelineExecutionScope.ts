import type {
  PipelineExecutionScope,
  PipelineInfo,
  PipelineScopeConfig,
} from '@canopy/execution-engine/types/pipeline';
import {
  DEFAULT_PIPELINE_SCOPES,
  executionContextSatisfies,
  isPipelineExecutionScope,
} from '@canopy/execution-engine/pipelines/scope';

export function pipelineSupportsExecutionScope(
  info: Pick<PipelineInfo, 'scopes'>,
  scope: PipelineExecutionScope,
): boolean {
  return executionContextSatisfies(
    info.scopes ?? DEFAULT_PIPELINE_SCOPES,
    scope,
  );
}

export function readPipelineInfoScopes(
  info: Pick<PipelineInfo, 'scopes'>,
): PipelineExecutionScope[] {
  return info.scopes ?? [...DEFAULT_PIPELINE_SCOPES];
}

export function readPipelineScopeSelection(
  scope: unknown,
): PipelineExecutionScope[] {
  if (scope === undefined || scope === null) {
    return [...DEFAULT_PIPELINE_SCOPES];
  }
  const raw = Array.isArray(scope) ? scope : [scope];
  const result: PipelineExecutionScope[] = [];
  for (const entry of raw) {
    if (isPipelineExecutionScope(entry) && !result.includes(entry)) {
      result.push(entry);
    }
  }
  return result.length > 0 ? result : [...DEFAULT_PIPELINE_SCOPES];
}

export function toPipelineScopeValue(
  scopes: readonly PipelineExecutionScope[],
): PipelineScopeConfig {
  const ordered: PipelineExecutionScope[] = (
    ['global', 'directory', 'worktree'] as const
  ).filter((scope) => scopes.includes(scope));
  if (ordered.length === 1) {
    return ordered[0];
  }
  return ordered;
}
