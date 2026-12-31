import type { CoreFeedbackHandlers } from '@canopy/core-runtime/feedback';
import {
  createDaemonFeedbackRouteHandlers,
  type DaemonFeedbackRouteDeps,
} from './daemon-feedback-route';

/*
 * Serves `core.feedback.*` (CAN-4171 / CAN-9905) on the desktop dispatcher by
 * forwarding every call to core-daemon through `daemon-feedback-route`.
 * Core-daemon is the sole handler and sole writer of `turn_feedback_outbox`;
 * Electron main keeps no in-process fallback or local outbox writer.
 */

export function createCoreFeedbackAdapter(
  deps?: DaemonFeedbackRouteDeps,
): Pick<CoreFeedbackHandlers, 'queries' | 'instructions'> {
  const routed = createDaemonFeedbackRouteHandlers(deps);
  // Each operation is named here, where the backend-surface census finds it.
  return {
    queries: {
      'core.feedback.turn.list': (params, context) =>
        routed.queries['core.feedback.turn.list'](params, context),
    },
    instructions: {
      'core.feedback.turn.rate': (params, context) =>
        routed.instructions['core.feedback.turn.rate'](params, context),
      'core.feedback.turn.update': (params, context) =>
        routed.instructions['core.feedback.turn.update'](params, context),
      'core.feedback.turn.delete': (params, context) =>
        routed.instructions['core.feedback.turn.delete'](params, context),
      'core.feedback.submit': (params, context) =>
        routed.instructions['core.feedback.submit'](params, context),
    },
  };
}
