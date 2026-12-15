import { getObservedCanonicalCodexHome } from '@canopy/execution-engine/node/codex-runtime';
import { resolveCodexHomeFromEnvironment } from '@canopy/execution-engine/node/codex-runtime/profile';
import { acquireCodexWorkerRuntime } from './codex-worker-runtime';

/**
 * Resolve the Codex state directory WITHOUT starting an app-server.
 *
 * `getCodexRuntimeService().getCanonicalState()` initializes the shared runtime
 * when no canonical state has been observed, which spawns a Codex app-server
 * and installs a permanent profile anchor. Callers that run on background or
 * startup paths must never do that, so this prefers the already-observed
 * canonical value and otherwise uses the runtime profile’s read-only environment
 * fallback, matching provider auth state.
 *
 * The fallback is deliberate rather than returning `null` on a cold process:
 * a caller that only reads or reclaims files still needs to do its job during
 * the (common) window before any app-server has started.
 */
export async function resolveCodexHomeWithoutSpawn(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  if (getObservedCanonicalCodexHome() !== null) {
    try {
      return (await acquireCodexWorkerRuntime().getCanonicalState()).codexHome;
    } catch {
      // A shutting-down runtime is equivalent to no available runtime here.
    }
  }
  return resolveCodexHomeFromEnvironment(env);
}
