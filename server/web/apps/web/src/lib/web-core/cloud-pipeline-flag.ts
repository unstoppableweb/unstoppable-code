// ---------------------------------------------------------------------------
// The cloud pipelines rollout flag (CAN-6085), evaluated once per web core
// session. The cloud run operations (`cloud-pipeline-runs.ts`), the cloud
// model operations and the run service (`cloud-run-service.ts`) all serve
// behind it; it lives apart so none of them imports another for it.
// ---------------------------------------------------------------------------

import 'server-only';
import type { WebCoreSession } from '@/lib/web-core/connections';

/** One flag evaluation per request session, shared by every run operation. */
const enabled = new WeakMap<WebCoreSession, Promise<boolean>>();

/**
 * The rollout flag, for the run owner: the session's signed-in user. The run
 * service (`cloud-run-service.ts`) checks it too, so a start or replay that
 * reaches the service without a gated operation is refused the same way.
 */
export function cloudPipelineRunsEnabled(
  session: WebCoreSession,
): Promise<boolean> {
  let answer = enabled.get(session);
  if (answer === undefined) {
    // Loaded lazily: the flag client is server-only. Fails closed, so a
    // failure never rejects the manifest's availability pass. Without the
    // Agentic Core connection (CAN-7958) runs are unavailable whatever the
    // flag says, so the manifest lists them as `capability_unavailable`.
    answer = import('@/lib/agentic-core/config')
      .then(async ({ isAgenticCoreConfigured }) => {
        if (!isAgenticCoreConfigured()) return false;
        const { isCloudPipelinesEnabledFor } =
          await import('@/lib/feature-flags/cloud-pipelines');
        return isCloudPipelinesEnabledFor(session.user);
      })
      .catch(() => false);
    enabled.set(session, answer);
  }
  return answer;
}
