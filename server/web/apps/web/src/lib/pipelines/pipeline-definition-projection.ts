import {
  parsePipelineDefinitionViewModel,
  type PublicPipelineDefinition,
} from './pipeline-parser';

/** Projections are small: at most 50 jobs, 500 steps, and 200-character text. */
const MAX_CACHED_PROJECTIONS = 64;

const projections = new Map<string, PublicPipelineDefinition | null>();

/**
 * Every caller shares the cached projection, so freeze it: a consumer that
 * mutated it would otherwise change what later views render.
 */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * Projects a pipeline for the read-only detail pages, memoized per content
 * hash. Parsing up to 10 MiB of YAML takes hundreds of milliseconds and the
 * public page is anonymous, so repeat views reuse the bounded projection
 * instead of parsing again. Invalid content projects to null, which the page
 * renders as its legacy-content fallback.
 */
export function projectPipelineDefinition(
  rawPipeline: string,
  contentHash: string,
): PublicPipelineDefinition | null {
  const cached = projections.get(contentHash);
  if (cached !== undefined) {
    // Refresh recency: the Map's insertion order is the eviction order.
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

/** Test seam: forget every cached projection. */
export function clearPipelineDefinitionProjections(): void {
  projections.clear();
}
