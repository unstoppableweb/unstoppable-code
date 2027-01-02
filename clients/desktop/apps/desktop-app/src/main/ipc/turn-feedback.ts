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

export type FeedbackDispatcher = Pick<
  CanopyDispatcher<
    typeof CORE_FEEDBACK_QUERY_DEFINITIONS,
    typeof CORE_FEEDBACK_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

export const FEEDBACK_IPC_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-ipc:feedback',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write],
};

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
