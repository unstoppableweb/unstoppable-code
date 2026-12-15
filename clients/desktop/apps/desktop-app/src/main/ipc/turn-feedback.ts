import {
  IPC_CHANNELS,
  type TurnFeedbackClearRequest,
  type TurnFeedbackClearResponse,
  type TurnFeedbackDetailRequestIpc,
  type TurnFeedbackDetailResponse,
  type TurnFeedbackListRequest,
  type TurnFeedbackListResponseIpc,
  type TurnFeedbackRateRequestIpc,
  type TurnFeedbackRateResponse,
} from '@canopy/desktop-shared/types';
import {
  CoreFeedbackTurnDeleteParamsSchema,
  CoreFeedbackTurnListParamsSchema,
  CoreFeedbackTurnRateParamsSchema,
  CoreFeedbackTurnUpdateParamsSchema,
  FEEDBACK_GRANTS,
  type CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  type CORE_FEEDBACK_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core/core';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { registerIpcHandler } from './register';

/** The `core.feedback.*` slice of the desktop dispatcher. */
export type FeedbackDispatcher = Pick<
  CanopyDispatcher<
    typeof CORE_FEEDBACK_QUERY_DEFINITIONS,
    typeof CORE_FEEDBACK_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

/**
 * The feedback IPC caller: the desktop user with only the feedback grants,
 * which the IPC window caller's grants lack.
 */
export const FEEDBACK_IPC_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-ipc:feedback',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write],
};

/**
 * Turn-level thumbs up/down IPC (CAN-1521), projected over `core.feedback.*`
 * (CAN-4171 B3a). Every handler resolves and never rejects, following the
 * `orgMemoryFeedbackSubmit` precedent: a refused or malformed call comes back
 * as the "nothing happened" result, and unreachable-server cases as
 * `{ recorded: false, queued: true }`. Ids are bounded by the contract, not by
 * `validateId`: renderer message ids such as `msg-{n}-{epochMs}` don't match it.
 */
export function registerTurnFeedbackHandlers(
  dispatcher: FeedbackDispatcher,
): void {
  const options = { caller: FEEDBACK_IPC_CALLER };

  registerIpcHandler<[TurnFeedbackRateRequestIpc], TurnFeedbackRateResponse>(
    IPC_CHANNELS.turnFeedbackRate,
    async (_event, request) => {
      const params = CoreFeedbackTurnRateParamsSchema.safeParse(request);
      if (!params.success) return { recorded: false, queued: false };
      return dispatcher
        .instruction('core.feedback.turn.rate', params.data, options)
        .catch(() => ({ recorded: false, queued: false }));
    },
  );

  registerIpcHandler<
    [TurnFeedbackDetailRequestIpc],
    TurnFeedbackDetailResponse
  >(IPC_CHANNELS.turnFeedbackDetail, async (_event, request) => {
    const params = CoreFeedbackTurnUpdateParamsSchema.safeParse(request);
    if (!params.success) return { recorded: false, queued: false };
    return dispatcher
      .instruction('core.feedback.turn.update', params.data, options)
      .catch(() => ({ recorded: false, queued: false }));
  });

  registerIpcHandler<[TurnFeedbackClearRequest], TurnFeedbackClearResponse>(
    IPC_CHANNELS.turnFeedbackClear,
    async (_event, request) => {
      const params = CoreFeedbackTurnDeleteParamsSchema.safeParse(request);
      if (!params.success) return { cleared: false };
      return dispatcher
        .instruction('core.feedback.turn.delete', params.data, options)
        .catch(() => ({ cleared: false }));
    },
  );

  registerIpcHandler<[TurnFeedbackListRequest], TurnFeedbackListResponseIpc>(
    IPC_CHANNELS.turnFeedbackList,
    async (_event, request) => {
      const params = CoreFeedbackTurnListParamsSchema.safeParse(request);
      if (!params.success) return { feedback: [] };
      try {
        const { feedback } = await dispatcher.query(
          'core.feedback.turn.list',
          params.data,
          options,
        );
        // A queued rating has no hosted id yet; the IPC shape spells that ''.
        return {
          feedback: feedback.map((row) => ({
            ...row,
            feedbackId: row.feedbackId ?? '',
          })),
        };
      } catch {
        return { feedback: [] };
      }
    },
  );
}
