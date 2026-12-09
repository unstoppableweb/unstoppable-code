// ---------------------------------------------------------------------------
// A cloud project's template share over the web core (CAN-6924).
//
// `core.workspace.templateShare.get`, `.publish` and `.unpublish` answer what
// `/api/cloud/workspaces/:workspaceId/template-share` does, from the same
// service (`cloud-template-share.ts`). Desktop does not register them and
// answers `capability_unavailable`.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS,
  type CanopyErrorPayload,
  type CoreWorkspaceTemplateShare,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_LABEL } from '@canopy/protocol';
import type {
  CloudTemplateShare,
  CloudTemplateShareCaller,
} from '@/lib/workspace-templates/cloud-template-share';
import type { WebCoreSession } from '@/lib/web-core/connections';
import type { z, ZodType } from 'zod';
import type { TemplateShareTransaction } from '@/lib/workspace-templates/workspace-template-service';
import { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const KIND_BY_STATUS = new Map<number, CanopyErrorPayload['kind']>([
  [400, 'invalid_argument'],
  [401, 'unauthenticated'],
  [403, 'permission_denied'],
  [404, 'not_found'],
  [409, 'conflict'],
  [413, 'resource_exhausted'],
  [429, 'resource_exhausted'],
]);

// Loaded on call: the services pull in the auth stack and persistence, which
// must stay out of the manifest's import graph.
async function caller(
  session: WebCoreSession,
  workspaceId: string,
): Promise<CloudTemplateShareCaller> {
  const { getCanopyApiUserForWebSession } =
    await import('@/lib/plans/plan-web-session');
  const user = await getCanopyApiUserForWebSession(session.request, {
    sessionUser: session.user,
  });
  if (!user) throw refuse('unauthenticated', 'Sign in to share a template.');
  return {
    user,
    brandExternalId: session.brandId,
    workspaceId,
    request: session.request,
  };
}

/** The route's refusal as the catalog's error; anything else propagates. */
async function refusal(error: unknown): Promise<never> {
  const [{ CloudNotFoundError }, { serializeWorkspaceTemplateError }] =
    await Promise.all([
      import('@/lib/cloud/cloud-service'),
      import('@/lib/workspace-templates/workspace-template-service'),
    ]);
  if (error instanceof CloudNotFoundError)
    throw refuse('not_found', `${WORKSPACE_LABEL} not found.`);
  const response = serializeWorkspaceTemplateError(error);
  if (!response) throw error;
  const body: unknown = await response.json().catch(() => null);
  const message =
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    typeof body.error === 'string'
      ? body.error
      : 'The template share was refused.';
  throw refuse(
    KIND_BY_STATUS.get(response.status) ?? 'failed_precondition',
    message,
  );
}

function wireShare(share: CloudTemplateShare): CoreWorkspaceTemplateShare {
  const { owner, ...rest } = share;
  // The tab shows an owner by id and name; a system or unnamed owner has none.
  return owner !== undefined && 'id' in owner && owner.name !== null
    ? { ...rest, owner: { id: owner.id, name: owner.name } }
    : rest;
}

/**
 * A keyed share write in the transaction that stores its replay outcome, so
 * a retry after the commit replays rather than writing again. Notifications
 * and share events run only once it commits; a replay runs none.
 */
async function committed<Result extends ZodType>(
  session: WebCoreSession,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: unknown,
  run: (inTransaction: TemplateShareTransaction) => Promise<z.output<Result>>,
): Promise<z.output<Result>> {
  const effects: (() => void)[] = [];
  const outcome = await withTransactionalIdempotency(
    session,
    operation,
    key,
    params,
    (tx) => run({ tx, afterCommit: (effect) => effects.push(effect) }),
  );
  for (const effect of effects) effect();
  return outcome;
}

const service = () => import('@/lib/workspace-templates/cloud-template-share');

const getDefinition =
  CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS[
    'core.workspace.templateShare.get'
  ];
const publishName = 'core.workspace.templateShare.publish';
const publishDefinition =
  CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS[publishName];
const unpublishName = 'core.workspace.templateShare.unpublish';
const unpublishDefinition =
  CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS[unpublishName];

// No `available`: the Share tab is part of the project settings the
// connection already serves behind the cloud surface gate.
export const WEB_CORE_WORKSPACE_TEMPLATE_SHARE_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.workspace.templateShare.get': defineWebCoreOperation(
    'core.workspace.templateShare.get',
    getDefinition,
    async ({ session, params }) => {
      const { getCloudTemplateShare } = await service();
      try {
        const share = await getCloudTemplateShare(
          await caller(session, params.workspaceId),
        );
        return { share: share === null ? null : wireShare(share) };
      } catch (error) {
        return refusal(error);
      }
    },
  ),
  [publishName]: defineWebCoreOperation(
    publishName,
    publishDefinition,
    async ({ session, params }) => {
      const [shares, templates] = await Promise.all([
        service(),
        import('@/lib/workspace-templates/workspace-template-service'),
      ]);
      const input = {
        draft: params.draft,
        audience: params.audience,
        ...(params.teamId === undefined ? {} : { teamId: params.teamId }),
        ...(params.organizationId === undefined
          ? {}
          : { organizationId: params.organizationId }),
      };
      // Authorized and read before the transaction, on the global client.
      const prepared = await (async () => {
        const who = await caller(session, params.workspaceId);
        return {
          who,
          source: await shares.readCloudTemplateShareSource(who),
          resolvedAudience: await templates.resolveTemplateAudience(
            who.user,
            input,
          ),
        };
      })().catch(refusal);
      return committed(
        session,
        { name: publishName, result: publishDefinition.result },
        params._meta.idempotencyKey,
        params,
        async (inTransaction) => {
          try {
            const { share, created } = await shares.publishCloudTemplateShare(
              prepared.who,
              prepared.source,
              { ...input, resolvedAudience: prepared.resolvedAudience },
              inTransaction,
            );
            return { share: wireShare(share), created };
          } catch (error) {
            return refusal(error);
          }
        },
      );
    },
  ),
  [unpublishName]: defineWebCoreOperation(
    unpublishName,
    unpublishDefinition,
    async ({ session, params }) => {
      const shares = await service();
      // Authorized and read before the transaction, on the global client.
      const prepared = await (async () => {
        const who = await caller(session, params.workspaceId);
        return { who, source: await shares.readCloudTemplateShareSource(who) };
      })().catch(refusal);
      return committed(
        session,
        { name: unpublishName, result: unpublishDefinition.result },
        params._meta.idempotencyKey,
        params,
        async (inTransaction) => {
          try {
            return {
              revoked: await shares.unpublishCloudTemplateShare(
                prepared.who,
                prepared.source,
                inTransaction,
              ),
            };
          } catch (error) {
            return refusal(error);
          }
        },
      );
    },
  ),
};
