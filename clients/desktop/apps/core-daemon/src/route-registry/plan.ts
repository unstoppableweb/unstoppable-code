import { CORE_PLAN_FILE_OPERATIONS } from '@canopy/core-runtime/node/plans/plan-file-sync';
import type { DaemonRouteRegistryDomain } from './types';

const CORE_PLAN_TRACKED_WRITE_OPERATIONS: readonly string[] = [
  'core.plan.create',
  'core.plan.update',
  'core.plan.delete',
  'core.plan.import',
  'core.plan.diagram.generate',
  'core.plan.record.write',
  'core.plan.comments.save',
  'core.plan.comments.refresh',
  'core.plan.share',
  'core.plan.unshare',
  'core.plan.share.sync',
];

const CORE_PLAN_DETECTED_WRITE_OPERATIONS: readonly string[] = [
  'core.plan.detected.scan',
  'core.plan.detected.update',
  'core.plan.detected.clear',
];

export const PLAN_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.plan.detected.list',
    ...CORE_PLAN_DETECTED_WRITE_OPERATIONS,
    'core.plan.list',
    'core.plan.file.check',
    'core.plan.file.visibility',
    'core.plan.get',
    'core.plan.share.events',
    ...CORE_PLAN_TRACKED_WRITE_OPERATIONS,
    ...CORE_PLAN_FILE_OPERATIONS,
  ],
  sameKeyFencedOperations: [
    ...CORE_PLAN_DETECTED_WRITE_OPERATIONS,
    ...CORE_PLAN_TRACKED_WRITE_OPERATIONS,
  ],
};
