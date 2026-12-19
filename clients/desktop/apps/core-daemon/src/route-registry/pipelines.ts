import { CORE_PIPELINE_DEFINITION_OPERATIONS } from '@canopy/core-runtime/node/pipeline/daemon';
import { CORE_PIPELINE_SHARED_OPERATIONS } from '@canopy/protocol/canopy-core';
import { CORE_PIPELINE_PROJECT_OPERATIONS } from '../pipeline-projects';
import type { DaemonRouteRegistryDomain } from './types';

export const PIPELINES_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...CORE_PIPELINE_SHARED_OPERATIONS,
    'core.pipeline.package.installs.list',
    'core.pipeline.package.readiness.get',
    'core.pipeline.package.dismissal.list',
    'core.pipeline.package.dismissal.set',
    'core.script.definition.upsert',
    'core.script.definition.delete',
    ...CORE_PIPELINE_DEFINITION_OPERATIONS,
    // CAN-9910 S1: project discovery and share links, peer-only.
    ...CORE_PIPELINE_PROJECT_OPERATIONS,
  ],
  leaseBoundPrefixes: ['core.pipeline.preferences.'],
  sameKeyFencedOperations: [
    'core.script.definition.upsert',
    'core.script.definition.delete',
    // CAN-9910 P1a: a model alias save fenced after dispatch may have
    // committed; its same-key retry joins or replays the first outcome.
    'core.pipeline.preferences.modelAliases.set',
    // CAN-9910: so may a plugin collection save, keyed the same way.
    'core.pipeline.preferences.pluginCollections.set',
  ],
};
