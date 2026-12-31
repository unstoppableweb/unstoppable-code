import 'server-only';
import type { WebCoreSession } from '@/lib/web-core/connections';

const enabled = new WeakMap<WebCoreSession, Promise<boolean>>();

export function cloudPipelineRunsEnabled(
  session: WebCoreSession,
): Promise<boolean> {
  let answer = enabled.get(session);
  if (answer === undefined) {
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
