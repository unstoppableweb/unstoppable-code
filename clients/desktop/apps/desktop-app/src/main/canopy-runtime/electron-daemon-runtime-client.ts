/**
 * Lane 7 cutover seam (CAN-9913). Each Lane 1-6 domain registers a factory
 * under its domain ID; createDesktopRuntime calls requireDaemonDomainRoute to
 * pick the daemon-backed adapter over the in-process fallback.
 *
 * Adding a domain to the seam is a two-line diff:
 *   1. The domain's cutover module calls registerDaemonDomainCutover once.
 *   2. desktop-runtime.ts imports that module (side-effect) and replaces its
 *      inline platform check with requireDaemonDomainRoute<T>(domainId) ?? fallback.
 */

/** Returns the daemon-backed adapter for a domain, or null to stay in-process. */
export type DomainCutoverFactory<T> = () => T | null;

const registry = new Map<string, DomainCutoverFactory<unknown>>();

/**
 * Register a domain's daemon route factory (CAN-9913). Called at module
 * initialization by each domain's cutover module. Returns the unregister.
 * Throws when the domain is already registered to surface accidental
 * double-imports early.
 *
 * The factory must check its own gate (platform map, feature flag, etc.) and
 * return null when in-process fallback should handle the call.
 */
export function registerDaemonDomainCutover<T>(
  domainId: string,
  factory: DomainCutoverFactory<T>,
): () => void {
  if (registry.has(domainId))
    throw new Error(`CAN-9913: daemon domain '${domainId}' already registered`);
  // DomainCutoverFactory<T> widens to DomainCutoverFactory<unknown>: return
  // type T | null extends unknown, so no cast is needed here.
  const stored: DomainCutoverFactory<unknown> = factory;
  registry.set(domainId, stored);
  return () => {
    if (registry.get(domainId) === stored) registry.delete(domainId);
  };
}

/**
 * Returns the daemon-backed handlers for a domain, or null when the in-process
 * adapter should be used instead. Null when no factory is registered or the
 * factory's own gate is off.
 *
 * The factory is called on every invocation — do not hold the returned adapter
 * across calls that may change gate state (e.g. between tests).
 */
export function getDaemonDomainRoute<T>(domainId: string): T | null {
  const result = registry.get(domainId)?.();
  if (result == null) return null;
  // Safe by construction: the entry was stored via registerDaemonDomainCutover<T>,
  // so the factory's return type is T | null for this domainId.
  return result as T;
}

/**
 * Like getDaemonDomainRoute but throws if the domain has no registered factory.
 * Use this at call sites where the cutover module must be imported as a side
 * effect — a missing import fails loudly at startup rather than silently
 * falling back to the in-process adapter on daemon platforms.
 *
 * Returns null (not throws) when the factory's own gate is off (e.g. Windows).
 */
export function requireDaemonDomainRoute<T>(domainId: string): T | null {
  if (!registry.has(domainId))
    throw new Error(
      `CAN-9913: daemon domain '${domainId}' not registered — ` +
        `ensure its cutover module is imported as a side effect`,
    );
  return getDaemonDomainRoute<T>(domainId);
}

/** Domain IDs for Lane 1-7 domains. Extend as lanes deliver daemon operations. */
export const DAEMON_DOMAIN_IDS = {
  /** Lane 1: Operation ledger (CAN-9905). Gate: DAEMON_OPERATION_LEDGER_PLATFORMS. */
  operations: 'core.operations',
  /** Lane 1 / Lane 7: Cloud account daemon provisioning (CAN-6997, CAN-9913). Gate: CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED. */
  cloudAccount: 'core.integration.cloudAccount',
  /** Lane 2: Chat state and transcripts (CAN-9908). */
  chat: 'core.chat',
  /** Lane 3: Agent execution and turns (CAN-9909). */
  agents: 'core.agents',
  /** Lane 4: Pipelines, automations, memory (CAN-9910). Gate: DAEMON_PIPELINE_PLATFORMS. */
  pipelines: 'core.pipelines',
  /** Lane 4: Pipeline execution reads (CAN-9910, CAN-7874). Gate: DAEMON_PIPELINE_READ_PLATFORMS. */
  pipelineReads: 'core.pipelines.reads',
  /** Lane 5: Catalog, plugins, marketplaces (CAN-9911). */
  catalog: 'core.catalog',
  /** Lane 6: Workspaces and worktrees (CAN-9912). */
  workspaces: 'core.workspaces',
  /** Lane 7: Code-graph builds and reads (CAN-9913). Gate: DAEMON_CODE_GRAPH_PLATFORMS. */
  codeGraph: 'code.graph',
  /** Lane 7: Terminal routing and window admission (CAN-9913). Gate: DAEMON_TERMINAL_PLATFORMS. */
  terminal: 'core.terminal',
  /** Lane 7: Integration credential writes forwarded to the daemon vault (CAN-9913). Gate: DAEMON_INTEGRATION_CREDENTIAL_PLATFORMS. */
  integrationCredential: 'core.integration.credential',
} as const;
