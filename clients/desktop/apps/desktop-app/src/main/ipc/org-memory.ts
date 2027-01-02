import {
  IPC_CHANNELS,
  type OrgMemoryFeedbackRequest,
  type OrgMemoryFeedbackResponse,
  type OrgMemoryFeedbackQuery,
  type OrgMemoryFeedbackQueryResponse,
} from '@canopy/desktop-shared/types';
import { normalizeOrganizationExternalId } from '@canopy/desktop-shared/lib/org-memory';
import { isUuid } from '@canopy/protocol/uuid';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import { randomUUID } from 'node:crypto';
import { getOrgMemoryFeedbackInDaemon } from '../lib/daemon-org-memory-feedback-route';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';
import { FEEDBACK_IPC_CALLER, type FeedbackDispatcher } from './turn-feedback';

export function registerOrgMemoryHandlers(
  dispatcher: FeedbackDispatcher,
): void {
  registerIpcHandler<[OrgMemoryFeedbackRequest], OrgMemoryFeedbackResponse>(
    IPC_CHANNELS.orgMemoryFeedbackSubmit,
    async (_event, request) => {
      const rating =
        request.rating === 'like' || request.rating === 'dislike'
          ? request.rating
          : undefined;
      const comment =
        typeof request.comment === 'string' && request.comment.trim().length > 0
          ? request.comment.trim()
          : undefined;
      const organizationExternalId = normalizeOrganizationExternalId(
        request.organizationExternalId,
      );
      if (
        organizationExternalId === null ||
        typeof request.searchId !== 'string' ||
        typeof request.factId !== 'string'
      ) {
        return { recorded: false };
      }
      const target = {
        kind: 'memory_fact',
        organizationExternalId,
        searchId: request.searchId,
        factId: request.factId,
      } as const;
      const params =
        rating !== undefined
          ? { ...target, rating, ...(comment === undefined ? {} : { comment }) }
          : comment !== undefined
            ? { ...target, comment }
            : null;
      if (params === null) return { recorded: false };
      validateId(request.searchId, 'searchId');
      validateId(request.factId, 'factId');
      return dispatcher
        .instruction('core.feedback.submit', params, {
          caller: FEEDBACK_IPC_CALLER,
          metadata: { idempotencyKey: randomUUID() },
        })
        .catch(() => ({ recorded: false }));
    },
  );
  registerIpcHandler<[OrgMemoryFeedbackQuery], OrgMemoryFeedbackQueryResponse>(
    IPC_CHANNELS.orgMemoryFeedbackGet,
    async (_event, request) => {
      const organizationExternalId = normalizeOrganizationExternalId(
        request?.organizationExternalId,
      );
      if (
        organizationExternalId === null ||
        typeof request?.searchId !== 'string' ||
        typeof request?.factId !== 'string'
      ) {
        return { feedback: null, canSubmit: false };
      }
      validateId(request.searchId, 'searchId');
      validateId(request.factId, 'factId');
      const searchId = normalizeUuid(request.searchId);
      const factId = normalizeUuid(request.factId);
      if (
        searchId === null ||
        factId === null ||
        !isUuid(organizationExternalId) ||
        !isUuid(searchId) ||
        !isUuid(factId)
      ) {
        return { feedback: null, canSubmit: false };
      }
      return getOrgMemoryFeedbackInDaemon({
        organizationExternalId,
        searchId,
        factId,
      });
    },
  );
}
