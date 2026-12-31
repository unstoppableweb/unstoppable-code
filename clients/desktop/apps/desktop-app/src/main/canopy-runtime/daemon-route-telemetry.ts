import { createDesktopInstrumentationOperationKey } from '@canopy/desktop-instrumentation';
import {
  startDesktopOperation,
  succeedDesktopOperation,
} from '@canopy/desktop-instrumentation/node';

/**
 * Field evidence for the Phase 4 daemon routes (CAN-5093): one
 * `daemon:route_select` event per route decision, carrying only the route
 * family, where the work ran, and a fixed reason code. Never a path, id,
 * name, command or content.
 */

const SELECTION_REASONS = ['platform', 'caller', 'latched'] as const;
const FALLBACK_REASONS = [
  'unreachable',
  'host_unavailable',
  'owner_unavailable',
  'refused',
] as const;

export const DAEMON_ROUTE_REASONS = {
  // Eligible local window branch lists, health checks and changed files
  // (CAN-4729). Changed files only: `version_skew`, an older daemon build
  // refused the diff revision; `object_missing`, the daemon would not fetch an
  // object, `read_timed_out`, a daemon read hit its Git host's request
  // deadline, and `too_large`, the answer passed the daemon's 48 MiB cap, so
  // main listed in process once.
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
    // A Remote Control start stays in process (CAN-8398 residual, CAN-9910 P1).
    'remote_control',
    // DaemonPipelineIneligibleReason, which the route passes as typed.
    'initiation',
    'scope',
    'trigger',
    'portal',
    'nested',
    'package',
    'limits',
    'roots',
    'terminal_mode',
    // A run Bots started with no owner to answer its steps (CAN-10162 R5).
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
    'remote_bridge',
    'not_restorable',
    'legacy_id',
  ],
  // Electron main's manual memory import list (CAN-9123): `codex_home_differs`
  // and `claude_config_dir`, the daemon would resolve another folder than
  // main; `sources_unavailable`, the daemon couldn't prove main's list;
  // `sources_changed`, an import refused a list the daemon answered, so the
  // list stays in process for the session; `home_differs`, a Windows home
  // main reads (HOME) is not proven to be the daemon's (USERPROFILE), CAN-9905.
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
  // CAN-7524: an older daemon after an update serves no definitions, so a
  // call waits for the one that replaces it, and never runs in process.
  pipeline_definitions: ['served', 'not_capable', 'not_capable_expired'],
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

/** The label every value outside the fixed lists becomes. */
export const DAEMON_ROUTE_OTHER = 'other';

/**
 * The labels one decision sends. Each value is one of the fixed codes above,
 * or `other` when the caller passed anything else, so no path, id, name or
 * free text can reach a label. `served` alone means the daemon.
 */
export function daemonRouteLabels(
  family: string,
  reason: string,
): {
  readonly route_family: string;
  readonly route_host: DaemonRouteHost;
  readonly route_reason: string;
} {
  const reasons = REASONS_BY_FAMILY.get(family);
  const known = reasons?.has(reason) === true;
  return {
    route_family: reasons === undefined ? DAEMON_ROUTE_OTHER : family,
    route_host: known && reason === 'served' ? 'daemon' : 'in_process',
    route_reason: known ? reason : DAEMON_ROUTE_OTHER,
  };
}

/**
 * Records where one routed request ran, after the current task so it never
 * delays or changes the route.
 */
export function recordDaemonRoute<F extends DaemonRouteFamily>(
  family: F,
  reason: DaemonRouteReason<F>,
): void {
  setImmediate(() => {
    try {
      const context = daemonRouteLabels(family, reason);
      const operationKey = createDesktopInstrumentationOperationKey(
        `${OPERATION}:${context.route_family}:${context.route_reason}:${Date.now()}`,
      );
      startDesktopOperation(OPERATION, { operationKey, context });
      succeedDesktopOperation(OPERATION, { operationKey, context });
    } catch {
      // Telemetry never affects a route.
    }
  });
}

/** Notes one route decision's reason; only the first note is sent. */
export type DaemonRouteNote<F extends DaemonRouteFamily> = (
  reason: DaemonRouteReason<F>,
) => void;

/**
 * Runs one routed request and records its decision exactly once: the first
 * reason `decide` notes, or `refused` when it settles or throws without one
 * (a reached daemon refused it, or it failed before any outcome). The
 * request's own result or error passes through unchanged.
 */
export async function recordDaemonRouteDecision<F extends DaemonRouteFamily, T>(
  family: F,
  decide: (note: DaemonRouteNote<F>) => Promise<T>,
): Promise<T> {
  let recorded = false;
  const note: DaemonRouteNote<F> = (reason) => {
    if (recorded) return;
    recorded = true;
    recordDaemonRoute(family, reason);
  };
  try {
    return await decide(note);
  } finally {
    if (!recorded) recordDaemonRoute(family, 'refused');
  }
}
