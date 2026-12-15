import {
  AUTOMATION_GRANTS,
  type CoreAutomationRunListParams,
  type CoreAutomationRunListResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  AutomationRunArchiveCursorError,
  readAutomationRunArchivePage,
} from './run-archive';

export interface CoreAutomationRunListHost {
  readonly dataRoot: string;
}

export function createCoreAutomationRunListHandlers(
  host: CoreAutomationRunListHost,
): {
  'core.automation.run.list': (
    params: CoreAutomationRunListParams,
    context: CanopyHandlerContext,
  ) => Promise<CoreAutomationRunListResult>;
} {
  return {
    'core.automation.run.list': async (params, context) => {
      if (!context.caller.grants.includes(AUTOMATION_GRANTS.read)) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: 'Automation run history requires automation read grant.',
          retry: { kind: 'never' },
        });
      }
      try {
        return await readAutomationRunArchivePage(host.dataRoot, {
          activityId: params.activityId,
          ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.statuses !== undefined
            ? { statuses: params.statuses }
            : {}),
          ...(params.triggers !== undefined
            ? { triggers: params.triggers }
            : {}),
        });
      } catch (error) {
        if (error instanceof AutomationRunArchiveCursorError) {
          throw new CanopyOperationError({
            kind: error.kind === 'expired' ? 'conflict' : 'invalid_argument',
            code:
              error.kind === 'expired'
                ? 'core.automation.cursorExpired'
                : 'core.automation.invalidCursor',
            message: error.message,
            retry: { kind: 'never' },
          });
        }
        throw error;
      }
    },
  };
}
