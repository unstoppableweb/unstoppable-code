import { cloudTrashGate, parseRemovalMode } from '@/lib/cloud/cloud-trash-gate';
import { setChatLifecycle } from '@/lib/cloud/cloud-lifecycle-service';
import { CloudLifecycleConflictError } from '@/lib/cloud/cloud-errors';
import { AUTH_GATE_ERRORS } from '@/lib/account-api-contracts';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudGuestModelSelectionError,
  CloudNotFoundError,
  CloudInvalidModelError,
  MAX_CHAT_TITLE_LENGTH,
  archiveChat,
  closeChatTab,
  getChatSummary,
  renameChat,
  setChatModel,
  setChatModelSelectionMode,
} from '@/lib/cloud/cloud-service';
import { getCloudWorktreeSummary } from '@/lib/cloud/cloud-worktrees';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * Return the canonical summary for one owned, live cloud chat. A repository
 * project's chat also carries its worktree's summary (`worktree`, REG-3022),
 * which the client applies without listing the project; a Cowork chat's
 * answer is unchanged.
 */
export const GET = cloudRoute(
  'chats/[chatId]',
  async (request: Request, context: RouteContext) => {
    // Past the cookie cache: a chat's recovery read after the server ended
    // the session is refused (CAN-7895).
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
      disableCookieCache: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;

    try {
      const chat = await getChatSummary(auth.user.id, chatId);
      const worktree =
        typeof chat.worktreeId === 'string'
          ? await getCloudWorktreeSummary(auth.user.id, chat.worktreeId)
          : undefined;
      return Response.json({
        chat,
        ...(worktree === undefined ? {} : { worktree }),
      });
    } catch (error) {
      if (error instanceof CloudLifecycleConflictError)
        return jsonError(409, error.message);
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);

/**
 * Update local cloud-chat settings without starting a turn.
 *
 * `title: null` (or an empty string) clears the custom title. A
 * `modelDefinitionId` persists the picker selection after ownership, catalog,
 * and policy checks; `null` clears a stale override. Each request changes
 * exactly one field.
 */
export const PATCH = cloudRoute(
  'chats/[chatId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;

    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    const hasTitle = Object.prototype.hasOwnProperty.call(parsed.body, 'title');
    const hasModel = Object.prototype.hasOwnProperty.call(
      parsed.body,
      'modelDefinitionId',
    );
    const hasSelectionMode = Object.prototype.hasOwnProperty.call(
      parsed.body,
      'modelSelectionMode',
    );
    if (Number(hasTitle) + Number(hasModel) + Number(hasSelectionMode) !== 1) {
      return jsonError(400, 'invalid chat patch');
    }

    try {
      let chat: Awaited<ReturnType<typeof renameChat>>;
      if (hasSelectionMode) {
        if (parsed.body.modelSelectionMode !== 'AUTO') {
          return jsonError(400, 'invalid modelSelectionMode');
        }
        if (!(await isModelRoutingEnabledForBrowserUser(auth.user))) {
          return jsonError(409, 'Model routing is unavailable');
        }
        chat = await setChatModelSelectionMode(auth.user.id, chatId, 'auto');
      } else if (hasModel) {
        const rawModel = parsed.body.modelDefinitionId;
        if (
          rawModel !== null &&
          (typeof rawModel !== 'string' || rawModel.trim().length === 0)
        ) {
          return jsonError(400, 'modelDefinitionId is required');
        }
        chat = await setChatModel(
          auth.user,
          chatId,
          rawModel === null ? null : rawModel.trim(),
        );
      } else {
        const rawTitle = parsed.body.title;
        if (rawTitle !== null && typeof rawTitle !== 'string') {
          return jsonError(400, 'title must be a string or null');
        }
        const trimmed = typeof rawTitle === 'string' ? rawTitle.trim() : '';
        if (trimmed.length > MAX_CHAT_TITLE_LENGTH) {
          return jsonError(400, 'title too long');
        }
        chat = await renameChat(
          auth.user.id,
          chatId,
          trimmed.length === 0 ? null : trimmed,
        );
      }
      return Response.json({ chat });
    } catch (error) {
      if (error instanceof CloudLifecycleConflictError)
        return jsonError(409, error.message);
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      if (error instanceof CloudInvalidModelError) {
        return jsonError(400, error.message);
      }
      // The `auth.user.isAnonymous` gate above is the fast path; the service is
      // the authority, so its refusal maps to the same unauthorized answer.
      if (error instanceof CloudGuestModelSelectionError) {
        return jsonError(401, AUTH_GATE_ERRORS.unauthorized);
      }
      if (error instanceof ModelPolicyDeniedError) {
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: 403 },
        );
      }
      throw error;
    }
  },
);

/**
 * Archive a cloud chat — the sidebar's Archive action on a task or tab row.
 *
 * A soft archive, never a hard delete: the chat is paid-for history and Core
 * keeps its session and transcript. Archiving a task chat takes its tabs with
 * it (see `archiveChat`).
 */
export const DELETE = cloudRoute(
  'chats/[chatId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;

    try {
      const scope = new URL(request.url).searchParams.get('scope');
      if (scope !== null && scope !== 'tab')
        return jsonError(400, 'invalid archive scope');
      const mode = parseRemovalMode(
        new URL(request.url).searchParams.get('mode'),
      );
      if (mode === null || (scope === 'tab' && mode === 'delete'))
        return jsonError(400, 'invalid removal mode');
      if (mode === 'delete') {
        const gate = await cloudTrashGate(auth.user);
        if (gate) return gate;
        await setChatLifecycle(auth.user.id, chatId, 'deleted');
      } else if (scope === 'tab') await closeChatTab(auth.user.id, chatId);
      else await archiveChat(auth.user.id, chatId);
      return Response.json({ archived: true, mode });
    } catch (error) {
      if (error instanceof CloudLifecycleConflictError)
        return jsonError(409, error.message);
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);
