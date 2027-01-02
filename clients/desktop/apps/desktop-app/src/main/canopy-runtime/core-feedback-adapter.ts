import type { CoreFeedbackHandlers } from '@canopy/core-runtime/feedback';
import { createDaemonFeedbackRouteHandlers } from './daemon-feedback-route';

export function createCoreFeedbackAdapter(): Pick<
  CoreFeedbackHandlers,
  'queries' | 'instructions'
> {
  const routed = createDaemonFeedbackRouteHandlers();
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
