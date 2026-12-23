import { AGENT_ROUTE_REGISTRY } from './agent';
import { ANNOTATION_ROUTE_REGISTRY } from './annotation';
import { APP_ADVISOR_ROUTE_REGISTRY } from './app-advisor';
import { ARCHIVE_ROUTE_REGISTRY } from './archive';
import { AUTOMATION_ROUTE_REGISTRY } from './automation';
import { CATALOG_ROUTE_REGISTRY } from './catalog';
import { CHAT_ROUTE_REGISTRY } from './chat';
import { CLOUD_ACCOUNT_ROUTE_REGISTRY } from './cloud-account';
import { CONFIG_ROUTE_REGISTRY } from './config';
import { COST_ROUTE_REGISTRY } from './cost';
import { HOOKS_ROUTE_REGISTRY } from './hooks';
import { INTEGRATIONS_ROUTE_REGISTRY } from './integrations';
import { MEMORY_ROUTE_REGISTRY } from './memory';
import { MODELS_ROUTE_REGISTRY } from './models';
import { OBSERVABILITY_ROUTE_REGISTRY } from './observability';
import { PIPELINES_ROUTE_REGISTRY } from './pipelines';
import { PLAN_ROUTE_REGISTRY } from './plan';
import { REMOTE_CONTROL_ROUTE_REGISTRY } from './remote-control';
import { REVIEW_ROUTE_REGISTRY } from './review';
import { RUNTIME_ROUTE_REGISTRY } from './runtime';
import type { DaemonRouteRegistryDomain } from './types';
import { WORKSPACE_ROUTE_REGISTRY } from './workspace';

const DAEMON_ROUTE_REGISTRY_DOMAINS: readonly DaemonRouteRegistryDomain[] = [
  AGENT_ROUTE_REGISTRY,
  ANNOTATION_ROUTE_REGISTRY,
  APP_ADVISOR_ROUTE_REGISTRY,
  ARCHIVE_ROUTE_REGISTRY,
  AUTOMATION_ROUTE_REGISTRY,
  CATALOG_ROUTE_REGISTRY,
  CHAT_ROUTE_REGISTRY,
  CLOUD_ACCOUNT_ROUTE_REGISTRY,
  CONFIG_ROUTE_REGISTRY,
  COST_ROUTE_REGISTRY,
  HOOKS_ROUTE_REGISTRY,
  INTEGRATIONS_ROUTE_REGISTRY,
  MEMORY_ROUTE_REGISTRY,
  MODELS_ROUTE_REGISTRY,
  OBSERVABILITY_ROUTE_REGISTRY,
  PIPELINES_ROUTE_REGISTRY,
  PLAN_ROUTE_REGISTRY,
  REMOTE_CONTROL_ROUTE_REGISTRY,
  REVIEW_ROUTE_REGISTRY,
  RUNTIME_ROUTE_REGISTRY,
  WORKSPACE_ROUTE_REGISTRY,
];

/** All exact control-plane operation names bound to an active client lease. */
export const DAEMON_LEASE_BOUND_OPERATIONS: readonly string[] =
  DAEMON_ROUTE_REGISTRY_DOMAINS.flatMap(
    (domain) => domain.leaseBoundOperations ?? [],
  );

/** All control-plane operation name prefixes bound to an active client lease. */
export const DAEMON_LEASE_BOUND_PREFIXES: readonly string[] =
  DAEMON_ROUTE_REGISTRY_DOMAINS.flatMap(
    (domain) => domain.leaseBoundPrefixes ?? [],
  );

/** All exact control-plane operation names eligible for same-key fencing. */
export const DAEMON_SAME_KEY_FENCED_OPERATIONS: readonly string[] =
  DAEMON_ROUTE_REGISTRY_DOMAINS.flatMap(
    (domain) => domain.sameKeyFencedOperations ?? [],
  );

/** All control-plane operation name prefixes eligible for same-key fencing. */
export const DAEMON_SAME_KEY_FENCED_PREFIXES: readonly string[] =
  DAEMON_ROUTE_REGISTRY_DOMAINS.flatMap(
    (domain) => domain.sameKeyFencedPrefixes ?? [],
  );

const DAEMON_LEASE_BOUND_OPERATION_SET: ReadonlySet<string> = new Set(
  DAEMON_LEASE_BOUND_OPERATIONS,
);

const DAEMON_SAME_KEY_FENCED_OPERATION_SET: ReadonlySet<string> = new Set(
  DAEMON_SAME_KEY_FENCED_OPERATIONS,
);

/**
 * Whether a composed runtime operation is bound to an active client lease on
 * the daemon control plane (all worker-plane operations plus the registered
 * core-plane exact names and prefixes).
 */
export function isDaemonLeaseBoundOperation({
  plane,
  name,
}: {
  readonly plane: string;
  readonly name: string;
}): boolean {
  return (
    plane === 'worker' ||
    DAEMON_LEASE_BOUND_OPERATION_SET.has(name) ||
    DAEMON_LEASE_BOUND_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/**
 * Whether a composed runtime operation is eligible for same-idempotency-key
 * fencing on the daemon control plane.
 */
export function isDaemonSameKeyFencedOperation(name: string): boolean {
  return (
    DAEMON_SAME_KEY_FENCED_OPERATION_SET.has(name) ||
    DAEMON_SAME_KEY_FENCED_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}
