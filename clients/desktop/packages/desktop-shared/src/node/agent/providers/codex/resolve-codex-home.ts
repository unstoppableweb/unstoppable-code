import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { getObservedCanonicalCodexHome } from '@canopy/execution-engine/node/codex-runtime';
import { acquireCodexWorkerRuntime } from './codex-worker-runtime';

export async function resolveCodexHomeWithoutSpawn(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  if (getObservedCanonicalCodexHome() !== null) {
    try {
      return (await acquireCodexWorkerRuntime().getCanonicalState()).codexHome;
    } catch {}
  }
  const codexHome = resolveCodexHomeFromEnvironment({ environment: env });
  if (codexHome === null)
    throw new Error('The environment does not name one usable Codex home.');
  return codexHome;
}
