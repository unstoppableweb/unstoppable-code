import { randomUUID } from 'node:crypto';
import type { AutomationSchedulerHost } from '@canopy/core-runtime/node/automation/module';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';

const AUTOMATION_OWNER_SCOPE = 'core:automation';
const ACTION = 'owner.automation.run.execute';
/** A due pass in Electron main can wait on its mutation queue. */
const EXECUTE_DEADLINE_MS = 120_000;

/**
 * CAN-9910 A1: Electron main, over the daemon's one owner channel, runs the
 * schedules the daemon's clock found due (`owner.automation.run.execute`,
 * scope `core:automation`). One channel means one subscriber: two attached
 * clients never both run a pass.
 */
export function createAutomationSchedulerHost(
  owner: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  >,
  deadlineMs = EXECUTE_DEADLINE_MS,
): AutomationSchedulerHost {
  return {
    presence() {
      if (!owner.ownerSubscribed()) return 'detached';
      return owner.broker.servesOwner(ACTION, 1) ? 'attached' : 'unserved';
    },
    onPresenceChange: (listener) => owner.onOwnerChange(() => listener()),
    async execute({ activityIds, revision }, signal) {
      // Revision 2 answers with its live runs and takes an empty list.
      if (activityIds.length === 0 && !owner.broker.servesOwner(ACTION, 2))
        return { status: 'not_ready', unconfirmed: [] };
      const settlement = await owner.broker
        .raiseOwner(
          {
            requestId: randomUUID(),
            executionId: AUTOMATION_OWNER_SCOPE,
            jobId: '_run',
            stepId: '_run',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
            request: { action: ACTION, activityIds, revision },
          },
          AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]),
        )
        .catch((error: unknown) => {
          throw owner.ownerSubscribed()
            ? error
            : new PipelineHostUnavailableError();
        });
      const result = settlement.result;
      if (
        result.status !== 'owner' ||
        result.value.kind !== 'automation.run.execute'
      )
        throw new Error(`Desktop owner failed request ${ACTION}.`);
      return {
        status: result.value.status,
        unconfirmed: result.value.unconfirmed,
        ...(result.value.live && { live: result.value.live }),
      };
    },
  };
}
