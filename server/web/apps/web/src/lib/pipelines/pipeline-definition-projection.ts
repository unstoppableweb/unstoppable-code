import {
  parsePipelineDefinitionViewModel,
  type PublicPipelineDefinition,
} from './pipeline-parser';

const MAX_CACHED_PROJECTIONS = 64;

const projections = new Map<string, PublicPipelineDefinition | null>();

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export function projectPipelineDefinition(
  rawPipeline: string,
  contentHash: string,
): PublicPipelineDefinition | null {
  const cached = projections.get(contentHash);
  if (cached !== undefined) {
    projections.delete(contentHash);
    projections.set(contentHash, cached);
    return cached;
  }

  let projection: PublicPipelineDefinition | null;
  try {
    projection = deepFreeze(parsePipelineDefinitionViewModel(rawPipeline));
  } catch {
    projection = null;
  }

  projections.set(contentHash, projection);
  if (projections.size > MAX_CACHED_PROJECTIONS) {
    const oldest = projections.keys().next();
    if (!oldest.done) projections.delete(oldest.value);
  }
  return projection;
}

export function clearPipelineDefinitionProjections(): void {
  projections.clear();
}
