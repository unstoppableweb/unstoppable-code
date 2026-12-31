import {
  getPipelinePluginDefaultRef,
  getPipelinePluginDefaultKey,
} from '@canopy/pipeline-interop/plugin-defaults';
export {
  getPipelinePluginDefaultRef,
  getPipelinePluginDefaultKey,
} from '@canopy/pipeline-interop/plugin-defaults';

import { buildShareablePluginDisplay } from '../plugin-refs';
import type {
  Pipeline,
  PipelinePluginDefault,
  PipelinePreferenceLocator,
} from '../types/pipeline';

export interface PipelineCapabilityRef {
  key: string;
  kind: 'skill' | 'plugin';
  required: boolean;
  collectionId: string;
  collectionName: string;
  defaultRef: PipelinePluginDefault;
}

export function collectPipelineCapabilityRefs(
  pipeline: Pick<Pipeline, 'plugin_collections'>,
): PipelineCapabilityRef[] {
  const byKey = new Map<string, PipelineCapabilityRef>();
  for (const collection of pipeline.plugin_collections ?? []) {
    for (const defaultRef of collection.defaults ?? []) {
      let key: string;
      try {
        key = getPipelinePluginDefaultKey(defaultRef);
      } catch {
        continue;
      }
      const existing = byKey.get(key);
      if (existing) {
        if (defaultRef.required === true && !existing.required) {
          existing.required = true;
          existing.collectionId = collection.id;
          existing.collectionName = collection.name;
        }
        continue;
      }
      byKey.set(key, {
        key,
        kind: defaultRef.type === 'skill' ? 'skill' : 'plugin',
        required: defaultRef.required === true,
        collectionId: collection.id,
        collectionName: collection.name,
        defaultRef,
      });
    }
  }
  return Array.from(byKey.values());
}

export function serializePipelinePreferenceLocator(
  locator: PipelinePreferenceLocator,
): string {
  if (locator.type === 'stored') {
    return `${locator.type}:${locator.source}:${locator.value}`;
  }
  return `${locator.type}:${locator.value}`;
}

export function buildPipelineDefaultDisplay(
  defaultRef: PipelinePluginDefault,
): { title: string; subtitle: string } {
  return buildShareablePluginDisplay(getPipelinePluginDefaultRef(defaultRef));
}
