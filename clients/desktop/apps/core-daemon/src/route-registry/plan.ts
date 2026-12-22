import type { DaemonRouteRegistryDomain } from './types';

/** The tracked-plans file's writes, all the daemon's (CAN-9910). */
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

/** The detected-plans file's writes, all the daemon's (CAN-9910, CAN-4494). */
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
  ],
  sameKeyFencedOperations: [
    // CAN-9910: a detected-plan write fenced after dispatch may have
    // committed; its same-key retry replays the daemon's outcome.
    ...CORE_PLAN_DETECTED_WRITE_OPERATIONS,
    // CAN-9910: so may a tracked-plans write; the daemon keys them too.
    ...CORE_PLAN_TRACKED_WRITE_OPERATIONS,
  ],
};
