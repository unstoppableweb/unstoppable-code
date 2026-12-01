import { cloudTrashGate } from '@/lib/cloud/cloud-trash-gate';
import { parseCloudWorktreeUpdateRequest } from '@/lib/cloud/cloud-worktree-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { applyCloudWorktreeLifecycleAction } from '@/lib/cloud/cloud-worktree-lifecycle-actions';
import { cloudWorktreeLifecycleNeedsTrashGate } from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import { cloudWorktreeErrorResponse } from '@/lib/cloud/cloud-worktree-responses';
import {
  cloudWorktreeActionResponse,
  cloudWorktreeJson,
  cloudWorktreeNotFoundResponse,
  cloudWorktreeRouteErrorResponse,
  parseCloudWorktreeRemovalQuery,
  readCloudWorktreeBody,
} from '@/lib/cloud/cloud-worktree-route';
import {
  getCloudWorktreeCreation,
  updateCloudWorktree,
} from '@/lib/cloud/cloud-worktrees';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'worktrees/[worktreeId]';

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

/**
 * One owned worktree and its first chat's completion result:
 * `{ worktree, creation: { pending, chat } }`. Stored state only, so it
 * creates no session, advances no job and needs neither Cloud Git nor
 * the readiness switch; a client that reloads while a create was pending
 * finds the chat here once it exists.
 */
export const GET = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    if (!isUuid(worktreeId)) return cloudWorktreeNotFoundResponse();

    try {
      return cloudWorktreeJson(
        await getCloudWorktreeCreation(
          auth.user.id,
          canonicalizeUuid(worktreeId),
        ),
      );
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);

/**
 * Edit a worktree's metadata: `{ label?: string | null; hidden?: boolean;
 * baseBranch?: string }`. The label is a display name, not a git rename;
 * `baseBranch` is the comparison base the client diffs against, validated
 * with Core's branch rules and never a git operation.
 */
export const PATCH = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    if (!isUuid(worktreeId)) return cloudWorktreeNotFoundResponse();

    const body = await readCloudWorktreeBody(request);
    if (!body.ok) return body.response;
    const parsed = parseCloudWorktreeUpdateRequest(body.body);
    if (!parsed.ok) {
      return cloudWorktreeErrorResponse(new CloudWorktreeError(parsed.code));
    }

    try {
      const worktree = await updateCloudWorktree(
        auth.user.id,
        canonicalizeUuid(worktreeId),
        parsed.value,
      );
      return cloudWorktreeJson({ worktree });
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);

/**
 * Archive or delete a worktree (REG-3022 C6):
 * `?mode=archive|delete&expectedRevision=` is exactly the lifecycle route's
 * `{ state: 'archived' | 'deleted', expectedRevision }` (mode defaults to
 * archive). A READY worktree is archived through its archive job (202 with
 * `Retry-After` while it works) and must be archived before it is deleted
 * (`cloud-worktree-archive-first`); a delete needs the trash gate.
 */
export const DELETE = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    if (!isUuid(worktreeId)) return cloudWorktreeNotFoundResponse();

    const action = parseCloudWorktreeRemovalQuery(
      new URL(request.url).searchParams,
    );
    if (!action.ok) {
      return cloudWorktreeErrorResponse(new CloudWorktreeError(action.code));
    }
    if (cloudWorktreeLifecycleNeedsTrashGate(action.value)) {
      const gate = cloudTrashGate(auth.user);
      if (gate) return gate;
    }

    try {
      return cloudWorktreeActionResponse(
        await applyCloudWorktreeLifecycleAction(
          auth.user.id,
          canonicalizeUuid(worktreeId),
          action.value,
        ),
      );
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);
