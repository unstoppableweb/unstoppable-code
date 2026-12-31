import { AsyncLocalStorage } from 'node:async_hooks';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';

export interface ContainedProjectPipeline {
  info: PipelineInfo;
  canonicalPath: string;
}

type Discoveries = Map<string, Promise<ContainedProjectPipeline[]>>;

const discoveries = new AsyncLocalStorage<Discoveries>();

export function withSharedProjectDiscovery<T>(
  run: () => Promise<T>,
): Promise<T> {
  return discoveries.run(new Map(), run);
}

export function sharedProjectDiscovery(
  key: string,
  discover: () => Promise<ContainedProjectPipeline[]>,
): Promise<ContainedProjectPipeline[]> {
  const shared = discoveries.getStore();
  if (!shared) return discover();
  let discovery = shared.get(key);
  if (!discovery) {
    discovery = discover();
    shared.set(key, discovery);
  }
  return discovery;
}
