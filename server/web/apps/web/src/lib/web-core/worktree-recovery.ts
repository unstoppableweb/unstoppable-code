// Cloud worktree recovery and provisioning retries over the web core
// (CAN-6110). Each operation calls the service its `/api/cloud` route calls
// (`POST worktrees/[id]/recover`, `.../retry`, `workspaces/[id]/repository/
// retry`), parses and gates as the route does, and answers what it answers:
// the route's 200 body, its 202 body with `retryAfterMs`, and its refusals
// with the route's status as the kind and its error code in `details`.

import 'server-only';
import { z, type ZodType } from 'zod';
import {
  CORE_CLOUD_RECOVERY_INSTRUCTION_DEFINITIONS,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS,
  CloudWorktreeError,
} from '@/lib/cloud/cloud-worktree-errors';
import {
  cloudWorktreeRecoverActionWakes,
  parseCloudWorktreeRecoverAction,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  WebCoreError,
} from '@/lib/web-core/operations';
import { requireWakeProof } from '@/lib/web-core/wake-proof';

const DEFS = CORE_CLOUD_RECOVERY_INSTRUCTION_DEFINITIONS;
export const WORKTREE_RETRY_AFTER_MS =
  CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS * 1000;

/**
 * The routes' services and error mappings, loaded on use as `archive.ts`
 * loads its services: they bring auth and persistence, which the manifest's
 * other importers never load.
 */
export async function routes() {
  const [
    repositories,
    repositoryRoute,
    actions,
    responses,
    worktreeRoute,
    worktrees,
    apiRoute,
    connectionRoute,
    chat,
    idempotency,
  ] = await Promise.all([
    import('@/lib/cloud/cloud-repositories'),
    import('@/lib/cloud/cloud-repository-route'),
    import('@/lib/cloud/cloud-worktree-lifecycle-actions'),
    import('@/lib/cloud/cloud-worktree-responses'),
    import('@/lib/cloud/cloud-worktree-route'),
    import('@/lib/cloud/cloud-worktrees'),
    import('@/lib/observability/api-route'),
    import('@/lib/github/cloud-connection-route'),
    import('@/lib/web-core/chat'),
    import('@/lib/web-core/idempotency'),
  ]);
  return {
    ...repositories,
    ...repositoryRoute,
    ...actions,
    ...responses,
    ...worktreeRoute,
    ...worktrees,
    ...apiRoute,
    ...connectionRoute,
    ...chat,
    ...idempotency,
  };
}

/** JSON as the route sends it: an absent optional field drops out. */
export function json(value: unknown): CanopyJsonValue {
  return JSON.parse(JSON.stringify(value ?? null));
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

/**
 * A route's refusal as a typed one: its status as the kind and its retry, as
 * `fromResponse` reads them, and its error code (nested or top-level), its
 * recovery, its reset date and its allowlisted details in `details`, so a
 * client can tell the route's codes apart.
 */
export async function refusal(
  response: Response,
  keyed: boolean,
): Promise<WebCoreError> {
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  const { payload } = await (await routes()).fromResponse(response, keyed);
  const error = field(body, 'error');
  const cloudCode = field(error, 'code') ?? field(body, 'code');
  const recovery = field(error, 'recovery');
  // The own-key cap's reset date, which the client shows (CAN-6924).
  const resetsAt = field(error, 'resetsAt');
  const cloudDetails = json(field(error, 'details'));
  if (typeof cloudCode !== 'string') return new WebCoreError(payload);
  return new WebCoreError({
    ...payload,
    details: {
      ...(typeof cloudDetails === 'object' &&
      cloudDetails !== null &&
      !Array.isArray(cloudDetails)
        ? cloudDetails
        : {}),
      ...(typeof recovery === 'string' ? { recovery } : {}),
      ...(typeof resetsAt === 'string' ? { resetsAt } : {}),
      reason: 'cloud_refused',
      cloudCode,
    },
  });
}

/**
 * A worktree service failure as its route answers it: the route's own mapping,
 * then its `cloudRoute` wrapper's (a locked model, Core's status); anything
 * neither maps propagates.
 */
export const worktreeFailure =
  (keyed: boolean, endpoint: string) =>
  async (error: unknown): Promise<never> => {
    if (error instanceof WebCoreError) throw error;
    const { cloudWorktreeRouteErrorResponse, cloudRouteFailureResponse } =
      await routes();
    let response: Response;
    try {
      response = cloudWorktreeRouteErrorResponse(error);
    } catch (unmapped) {
      response = await cloudRouteFailureResponse(unmapped, endpoint, 'POST');
    }
    throw await refusal(response, keyed);
  };

/** Thrown inside the keyed store so it keeps no pending answer. */
class PendingAnswer extends Error {}

/** The key's binding to its target, stored on first use. */
const BOUND = z.object({});

/**
 * Runs a keyed retry once its work settles: a finished answer is stored and
 * replayed for the key, but a pending one (the route's 202) releases the key,
 * so the client's re-ask with the same key resumes the work as the route's
 * poll does. A separate record binds the key to its params first, so a
 * released key still refuses another target.
 */
async function settledOnce<Result extends ZodType>(
  session: WebCoreSession,
  operation: { readonly name: string; readonly result: Result },
  params: { readonly _meta: { readonly idempotencyKey: string } },
  run: () => Promise<{ pending: boolean; result: z.output<Result> }>,
): Promise<z.output<Result>> {
  const held: { pending?: z.output<Result> } = {};
  const { withIdempotency } = await routes();
  const key = params._meta.idempotencyKey;
  await withIdempotency(
    session,
    { name: `${operation.name}#target`, result: BOUND },
    key,
    params,
    async () => ({}),
  );
  try {
    return await withIdempotency(session, operation, key, params, async () => {
      const answer = await run();
      if (!answer.pending) return answer.result;
      held.pending = answer.result;
      throw new PendingAnswer();
    });
  } catch (error) {
    if (error instanceof PendingAnswer && held.pending !== undefined)
      return held.pending;
    throw error;
  }
}

// Recover and the worktree retry have no `available` predicate: they open
// nothing beyond the cloud worktrees the connection's canopy-cloud-agents
// gate already serves, and their routes work with Cloud Git off.
export const WEB_CORE_WORKTREE_RECOVERY_OPERATIONS = {
  'core.worktree.recover': defineWebCoreOperation(
    'core.worktree.recover',
    DEFS['core.worktree.recover'],
    async ({ session, params }) => {
      const { worktreeId, _meta, ...body } = params;
      const {
        applyCloudWorktreeRecoverAction,
        cloudWorktreeErrorResponse,
        cloudWorktreeNotFoundResponse,
      } = await routes();
      if (!isUuid(worktreeId))
        throw await refusal(cloudWorktreeNotFoundResponse(), false);
      const action = parseCloudWorktreeRecoverAction(body);
      if (!action.ok)
        throw await refusal(
          cloudWorktreeErrorResponse(new CloudWorktreeError(action.code)),
          false,
        );
      // `wake: true` is the consent; the proof shows it came from the page.
      if (cloudWorktreeRecoverActionWakes(action.value))
        requireWakeProof(session);
      const answer = await applyCloudWorktreeRecoverAction(
        session.user.id,
        canonicalizeUuid(worktreeId),
        action.value,
      ).catch(worktreeFailure(false, 'worktrees/[worktreeId]/recover'));
      return {
        worktree: json(answer.worktree),
        pending: answer.pending,
        ...(answer.verification === undefined
          ? {}
          : { verification: answer.verification }),
        ...(answer.pending ? { retryAfterMs: WORKTREE_RETRY_AFTER_MS } : {}),
      };
    },
  ),
  'core.worktree.retry': defineWebCoreOperation(
    'core.worktree.retry',
    DEFS['core.worktree.retry'],
    async ({ session, params }) => {
      const { cloudWorktreeNotFoundResponse, retryCloudWorktreeProvisioning } =
        await routes();
      if (!isUuid(params.worktreeId))
        throw await refusal(cloudWorktreeNotFoundResponse(), true);
      const worktreeId = canonicalizeUuid(params.worktreeId);
      return settledOnce(
        session,
        {
          name: 'core.worktree.retry',
          result: DEFS['core.worktree.retry'].result,
        },
        params,
        async () => {
          const result = await retryCloudWorktreeProvisioning(
            session.user.id,
            worktreeId,
          ).catch(worktreeFailure(true, 'worktrees/[worktreeId]/retry'));
          return {
            pending: result.pending,
            result: {
              pending: result.pending,
              worktree: json(result.worktree),
              chat: json(result.chat),
              ...(result.pending
                ? { retryAfterMs: WORKTREE_RETRY_AFTER_MS }
                : {}),
            },
          };
        },
      );
    },
  ),
  'core.workspace.repository.retry': defineWebCoreOperation(
    'core.workspace.repository.retry',
    DEFS['core.workspace.repository.retry'],
    async ({ session, params }) => {
      const {
        CLOUD_REPOSITORY_RETRY_AFTER_SECONDS,
        cloudRepositoryRouteErrorResponse,
        gitHubCloudNotFoundResponse,
        retryWorkspaceRepositoryProvisioning,
      } = await routes();
      if (!isUuid(params.workspaceId))
        throw await refusal(gitHubCloudNotFoundResponse(), true);
      const workspaceId = canonicalizeUuid(params.workspaceId);
      return settledOnce(
        session,
        {
          name: 'core.workspace.repository.retry',
          result: DEFS['core.workspace.repository.retry'].result,
        },
        params,
        async () => {
          const repository = await retryWorkspaceRepositoryProvisioning(
            session.user.id,
            workspaceId,
          ).catch(async (error: unknown): Promise<never> => {
            throw await refusal(
              cloudRepositoryRouteErrorResponse(error, {
                endpoint: 'core.workspace.repository.retry',
                method: 'POST',
              }),
              true,
            );
          });
          const pending = repository.provisioning.state === 'PENDING';
          return {
            pending,
            result: {
              repository: json(repository),
              ...(pending
                ? { retryAfterMs: CLOUD_REPOSITORY_RETRY_AFTER_SECONDS * 1000 }
                : {}),
            },
          };
        },
      );
    },
    // Hidden while Cloud Git is off, as its route answers 404.
    isCloudGitEnabled,
  ),
};
