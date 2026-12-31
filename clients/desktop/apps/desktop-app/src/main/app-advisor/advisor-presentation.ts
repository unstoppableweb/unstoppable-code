import { logMainProcessWarn } from '../lib/main-process-logging';
import type { AppAdvisorToolRuntimeSurfaces } from './runtime';

export type AppAdvisorPresentationReason =
  | 'user_send'
  | 'watcher_turn'
  | 'queued_send';

export function requestAppAdvisorPresentation(
  surfaces:
    | Pick<AppAdvisorToolRuntimeSurfaces, 'ensureAppAdvisorWindow'>
    | undefined,
  reason: AppAdvisorPresentationReason,
): void {
  if (!surfaces) return;
  void Promise.resolve()
    .then(() => surfaces.ensureAppAdvisorWindow())
    .catch((error: unknown) => {
      logMainProcessWarn('Opening the App Advisor window for a turn failed', {
        reason,
        error,
      });
    });
}
