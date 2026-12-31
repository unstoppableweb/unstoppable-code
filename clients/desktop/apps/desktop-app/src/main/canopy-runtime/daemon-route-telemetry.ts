import {
  WORKER_PIPELINE_LAUNCH_LIMIT_NAMES,
  WORKER_PIPELINE_LAUNCH_LIMIT_SIZES,
  type WorkerPipelineLaunchLimit,
} from '@canopy/protocol/canopy-core';
import { createDesktopInstrumentationOperationKey } from '@canopy/desktop-instrumentation';
import {
  startDesktopOperation,
  succeedDesktopOperation,
} from '@canopy/desktop-instrumentation/node';

const SELECTION_REASONS = ['platform', 'caller', 'latched'] as const;
const FALLBACK_REASONS = [
  'unreachable',
  'host_unavailable',
  'owner_unavailable',
  'refused',
] as const;

export const DAEMON_ROUTE_REASONS = {
  git_reads: [
    'served',
    ...SELECTION_REASONS,
    ...FALLBACK_REASONS,
    'version_skew',
    'object_missing',
    'read_timed_out',
    'too_large',
  ],
  scripts: [
    'served',
    ...SELECTION_REASONS,
    ...FALLBACK_REASONS,
    'run_kind',
    'scope',
    'environment',
    'place',
  ],
  workflows: [
    'served',
    ...SELECTION_REASONS,
    ...FALLBACK_REASONS,
    'environment',
    'host_actions',
    'scope',
    'trigger',
    'nested',
    'package',
    'limits',
    'roots',
    'terminal_mode',
    'bot_mode',
    'model_step',
    'host_step',
    'child_pipeline',
    'tsx_runtime',
    'dynamic_action',
    'unresolved_action',
    'too_deep',
    'unknown_runtime',
    'model_provider',
    'model_action',
    'dynamic_model',
    'model_alias',
    'plugin_collections',
    'host_paths',
    'host_inputs',
  ],
  saved_workflows: [
    'served',
    ...SELECTION_REASONS,
    ...FALLBACK_REASONS,
    'version_skew',
    'live',
    'state_unreadable',
    'cancel_only',
    'held',
    'child_run',
    'no_owner',
    'shared_retry',
    'model_speed',
    'commit_preference',
    'launch_failed',
    'scope',
    'trigger',
    'terminal_mode',
    'bot_mode',
    'package',
    'model_step',
    'host_step',
    'child_pipeline',
    'tsx_runtime',
    'dynamic_action',
    'unresolved_action',
    'too_deep',
    'unknown_runtime',
    'model_provider',
    'model_action',
    'dynamic_model',
    'model_alias',
    'plugin_collections',
    'host_paths',
    'host_inputs',
  ],
  terminals: [
    'served',
    ...SELECTION_REASONS,
    ...FALLBACK_REASONS,
    'managed',
    'relative_cwd',
    'capacity',
    'root',
    'cwd',
    'managed_kind',
    'not_restorable',
    'legacy_id',
  ],
  memory_import_sources: [
    'served',
    ...SELECTION_REASONS,
    ...FALLBACK_REASONS,
    'codex_home_differs',
    'claude_config_dir',
    'home_differs',
    'sources_unavailable',
    'sources_changed',
  ],
  code_graph: [
    'served',
    ...SELECTION_REASONS,
    ...FALLBACK_REASONS,
    'workspace',
    'unavailable',
    'not_dispatched',
  ],
  pipeline_definitions: ['served', 'not_capable', 'not_capable_expired'],
  workflow_controls: [
    'served',
    'run_not_held',
    'child_run',
    'state_unreadable',
    'damaged_mark',
    'commit_preference',
    'shared_workflow_retry',
    'replay_location',
    'outside_checkout',
    'checkout_moved',
    'node_runtime',
    'child_pipeline',
    'model_step',
    'model_provider',
    'model_action',
    'dynamic_model',
    'model_alias',
    'plugin_collections',
    'strict_mcp',
    'commit_hooks',
    'launch_catalog',
    'nested_pull_request',
    'claude_recovery',
    'unchecked_action',
    'cancelled_in_app',
    'unexplained',
  ],
} as const;

export type DaemonRouteFamily = keyof typeof DAEMON_ROUTE_REASONS;
export type DaemonRouteHost = 'daemon' | 'in_process';
export type DaemonRouteReason<F extends DaemonRouteFamily> =
  (typeof DAEMON_ROUTE_REASONS)[F][number];

const OPERATION = 'canopy.daemon_route';

const REASONS_BY_FAMILY: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(DAEMON_ROUTE_REASONS).map(([family, reasons]) => [
    family,
    new Set<string>(reasons),
  ]),
);

export const DAEMON_ROUTE_OTHER = 'other';

const LIMIT_NAMES: ReadonlySet<string> = new Set(
  WORKER_PIPELINE_LAUNCH_LIMIT_NAMES,
);
const LIMIT_SIZES: ReadonlySet<string> = new Set(
  WORKER_PIPELINE_LAUNCH_LIMIT_SIZES,
);

export function daemonRouteLabels(
  family: string,
  reason: string,
  limit?: { readonly name: string; readonly size: string },
): {
  readonly route_family: string;
  readonly route_host: DaemonRouteHost;
  readonly route_reason: string;
  readonly route_limit_name?: string;
  readonly route_limit_size?: string;
} {
  const reasons = REASONS_BY_FAMILY.get(family);
  const known = reasons?.has(reason) === true;
  return {
    route_family: reasons === undefined ? DAEMON_ROUTE_OTHER : family,
    route_host: known && reason === 'served' ? 'daemon' : 'in_process',
    route_reason: known ? reason : DAEMON_ROUTE_OTHER,
    ...(limit && {
      route_limit_name: LIMIT_NAMES.has(limit.name)
        ? limit.name
        : DAEMON_ROUTE_OTHER,
      route_limit_size: LIMIT_SIZES.has(limit.size)
        ? limit.size
        : DAEMON_ROUTE_OTHER,
    }),
  };
}

export function recordDaemonRoute<F extends DaemonRouteFamily>(
  family: F,
  reason: DaemonRouteReason<F>,
  limit?: WorkerPipelineLaunchLimit,
): void {
  setImmediate(() => {
    try {
      const context = daemonRouteLabels(family, reason, limit);
      const operationKey = createDesktopInstrumentationOperationKey(
        `${OPERATION}:${context.route_family}:${context.route_reason}:${Date.now()}`,
      );
      startDesktopOperation(OPERATION, { operationKey, context });
      succeedDesktopOperation(OPERATION, { operationKey, context });
    } catch {}
  });
}

const limitsOfErrors = new WeakMap<object, WorkerPipelineLaunchLimit>();

export function withWorkflowLimit(
  error: Error,
  limit: WorkerPipelineLaunchLimit | undefined,
): Error {
  if (limit) limitsOfErrors.set(error, limit);
  return error;
}

export function workflowLimitOf(
  error: unknown,
): WorkerPipelineLaunchLimit | undefined {
  return typeof error === 'object' && error !== null
    ? limitsOfErrors.get(error)
    : undefined;
}

export type DaemonRouteNote<F extends DaemonRouteFamily> = (
  reason: DaemonRouteReason<F>,
  limit?: WorkerPipelineLaunchLimit,
) => void;

export async function recordDaemonRouteDecision<F extends DaemonRouteFamily, T>(
  family: F,
  decide: (note: DaemonRouteNote<F>) => Promise<T>,
): Promise<T> {
  let recorded = false;
  const note: DaemonRouteNote<F> = (reason, limit) => {
    if (recorded) return;
    recorded = true;
    recordDaemonRoute(family, reason, limit);
  };
  try {
    return await decide(note);
  } finally {
    if (!recorded) recordDaemonRoute(family, 'refused');
  }
}
