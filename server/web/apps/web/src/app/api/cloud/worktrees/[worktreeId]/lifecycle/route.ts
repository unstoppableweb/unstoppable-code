import { cloudTrashGate } from '@/lib/cloud/cloud-trash-gate';
import { applyCloudWorktreeLifecycleAction } from '@/lib/cloud/cloud-worktree-lifecycle-actions';
import {
  cloudWorktreeLifecycleActionWakes,
  cloudWorktreeLifecycleNeedsTrashGate,
  parseCloudWorktreeLifecycleAction,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { cloudWorktreeErrorResponse } from '@/lib/cloud/cloud-worktree-responses';
import {
  cloudWorktreeActionResponse,
  cloudWorktreeNotFoundResponse,
  cloudWorktreeRouteErrorResponse,
  cloudWorktreeWakeProofRefusal,
  hasCloudSessionWakeProof,
  readCloudWorktreeBody,
} from '@/lib/cloud/cloud-worktree-route';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'worktrees/[worktreeId]/lifecycle';

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

/**
 * Move a repository worktree's lifecycle (REG-3022 C6), one action per
 * request (`cloud-worktree-lifecycle-contracts.ts`):
 * `{ state, expectedRevision, wake?, cancelProvisioning? }` restores,
 * archives (a READY worktree through its archive job), deletes, purges, or
 * cancels an unfinished setup into retention; `{ choice,
 * expectedArchiveAttempt }` answers a blocked archive. `{ continueArchive: true,
 * expectedArchiveAttempt, expectedRevision }` continues only that running archive. 202 with
 * `Retry-After: 2` while a job still works, 200 otherwise, with
 * `{ worktree, pending }`. `deleted` and `purged` need the trash gate; a wake
 * needs the same-origin wake proof. Works with the Cloud Git gate off.
 */
export const POST = cloudRoute(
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
    const action = parseCloudWorktreeLifecycleAction(body.body);
    if (!action.ok) {
      return cloudWorktreeErrorResponse(new CloudWorktreeError(action.code));
    }
    if (cloudWorktreeLifecycleNeedsTrashGate(action.value)) {
      const gate = cloudTrashGate(auth.user);
      if (gate) return gate;
    }
    if (
      cloudWorktreeLifecycleActionWakes(action.value) &&
      !hasCloudSessionWakeProof(request)
    ) {
      return cloudWorktreeWakeProofRefusal();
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
