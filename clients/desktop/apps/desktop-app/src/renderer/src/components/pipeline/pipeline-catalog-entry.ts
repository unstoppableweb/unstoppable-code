import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';

export type PipelineCatalogEntry = PipelineInfo;

export function curatedPipelineId(key: string): string {
  return `curated:${key}`;
}
