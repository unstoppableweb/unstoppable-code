import { CORE_PIPELINE_DEFINITION_OPERATIONS } from '@canopy/core-runtime/node/pipeline/daemon';
import {
  CORE_PIPELINE_SHARE_TARGET_OPERATIONS,
  CORE_PIPELINE_SHARED_OPERATIONS,
} from '@canopy/protocol/canopy-core';
import { CORE_PIPELINE_PROJECT_OPERATIONS } from '../pipeline-projects';
import type { DaemonRouteRegistryDomain } from './types';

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
    ...CORE_PIPELINE_PROJECT_OPERATIONS,
  ],
  leaseBoundPrefixes: ['core.pipeline.preferences.'],
  sameKeyFencedOperations: [
    'core.script.definition.upsert',
    'core.script.definition.delete',
    'core.pipeline.preferences.modelAliases.set',
    'core.pipeline.preferences.pluginCollections.set',
    ...CORE_PIPELINE_PACKAGE_INSTALL_WRITE_OPERATIONS,
  ],
};
