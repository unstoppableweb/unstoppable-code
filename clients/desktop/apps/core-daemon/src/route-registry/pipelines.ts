import { CORE_PIPELINE_DEFINITION_OPERATIONS } from '@canopy/core-runtime/node/pipeline/daemon';
import {
  CORE_PIPELINE_SHARE_TARGET_OPERATIONS,
  CORE_PIPELINE_SHARED_OPERATIONS,
} from '@canopy/protocol/canopy-core';
import { CORE_PIPELINE_PROJECT_OPERATIONS } from '../pipeline-projects';
import type { DaemonRouteRegistryDomain } from './types';

/**
 * CAN-9910 (Audit #430): install ledger writes. One fenced after its commit
 * boundary may have landed; its same-key resend replays the daemon's outcome.
 */
const CORE_PIPELINE_PACKAGE_INSTALL_WRITE_OPERATIONS: readonly string[] = [
  'core.pipeline.packageInstalls.insertIfAbsent',
  'core.pipeline.packageInstalls.releasePackage',
  'core.pipeline.packageInstalls.remove',
  'core.pipeline.packageInstalls.repinLocalContent',
  'core.pipeline.packageInstalls.restore',
  'core.pipeline.packageInstalls.upsert',
];

export const PIPELINES_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...CORE_PIPELINE_SHARED_OPERATIONS,
    // CAN-9910: the share pickers' lists and cloud runs availability.
    ...CORE_PIPELINE_SHARE_TARGET_OPERATIONS,
    'core.pipeline.package.installs.list',
    'core.pipeline.package.readiness.get',
    'core.pipeline.package.readiness.review',
    'core.pipeline.package.dismissal.list',
    'core.pipeline.package.dismissal.set',
    ...CORE_PIPELINE_PACKAGE_INSTALL_WRITE_OPERATIONS,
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
    ...CORE_PIPELINE_PACKAGE_INSTALL_WRITE_OPERATIONS,
  ],
};
