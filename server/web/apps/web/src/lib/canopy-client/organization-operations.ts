import { OrganizationOperationFailure } from '@canopy/app-core';
import type { PersonalOrganizationUpgradePort } from '@canopy/app-state/personal-organization-upgrade';
import {
  OrganizationInviteResultSchema,
  OrganizationInviteStatusSchema,
  type OrganizationInviteStatus,
  OrganizationOperationErrorSchema,
  UpgradePersonalOrganizationResultSchema,
  type OrganizationInviteResult,
  type PersonalOrganizationPromotionOutcome,
  type SendOrganizationInviteRequest,
  type UpgradePersonalOrganizationRequest,
} from '@canopy/protocol/organizations';
import { z } from 'zod';
import { NO_SAVED_CARD_CODE } from '@/lib/billing-api-contracts';
import { fetchBackendUrl } from '@/lib/backend-api/base';

export type OrganizationOperationFetch = (
  path: string,
  init: RequestInit,
) => Promise<Response>;

const SessionInviteReplySchema = z.object({
  id: z.uuid(),
  delivery: OrganizationInviteResultSchema.shape.status.optional(),
  emailQueued: z.boolean().optional(),
  emailSuppressed: z.boolean().optional(),
  emailDeferred: z.boolean().optional(),
});

async function refusal(response: Response): Promise<never> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = OrganizationOperationErrorSchema.safeParse(body);
  if (parsed.success) {
    throw new OrganizationOperationFailure(
      parsed.data.error,
      parsed.data.code,
      response.status,
    );
  }
  const message =
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    typeof body.error === 'string'
      ? body.error
      : `Request failed (status ${String(response.status)}).`;
  throw new OrganizationOperationFailure(
    message,
    response.status === 429
      ? 'rate_limited'
      : response.status === 409 && message === NO_SAVED_CARD_CODE
        ? NO_SAVED_CARD_CODE
        : 'failed',
    response.status,
  );
}

function post(
  fetchImpl: OrganizationOperationFetch,
  path: string,
  body: unknown,
): Promise<Response> {
  return fetchImpl(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    cache: 'no-store',
    body: JSON.stringify(body),
  });
}

export async function upgradePersonalOrganizationViaSession(
  request: UpgradePersonalOrganizationRequest,
  fetchImpl: OrganizationOperationFetch = fetchBackendUrl,
): Promise<PersonalOrganizationPromotionOutcome> {
  const response = await post(
    fetchImpl,
    `/account/organizations/${encodeURIComponent(request.organizationId)}/upgrade`,
    request,
  );
  if (!response.ok) return refusal(response);
  return {
    promotion: UpgradePersonalOrganizationResultSchema.parse(
      await response.json(),
    ),
    contextSwitched: false,
    warnings: [],
  };
}

export async function sendOrganizationInviteViaSession(
  organizationId: string,
  invite: SendOrganizationInviteRequest,
  fetchImpl: OrganizationOperationFetch = fetchBackendUrl,
): Promise<OrganizationInviteResult> {
  const response = await post(fetchImpl, '/account/invites', {
    organizationId,
    email: invite.email,
    role: invite.role ?? 'MEMBER',
    ...(invite.organizationTeamId !== undefined
      ? { organizationTeamId: invite.organizationTeamId }
      : {}),
  });
  if (response.status !== 201) return refusal(response);
  const reply = SessionInviteReplySchema.parse(await response.json());
  return OrganizationInviteResultSchema.parse({
    inviteId: reply.id,
    status:
      reply.delivery ??
      (reply.emailDeferred === true
        ? 'deferred-for-payment'
        : reply.emailQueued === true
          ? 'sent'
          : 'email-suppressed'),
  });
}

export async function organizationInviteStatusViaSession(
  organizationId: string,
  email: string,
  fetchImpl: OrganizationOperationFetch = fetchBackendUrl,
): Promise<OrganizationInviteStatus> {
  const response = await fetchImpl(
    `/account/invites?organizationId=${encodeURIComponent(organizationId)}&email=${encodeURIComponent(email)}`,
    { method: 'GET', cache: 'no-store' },
  );
  if (!response.ok) return refusal(response);
  return OrganizationInviteStatusSchema.parse(await response.json());
}

export function createWebSessionUpgradePort(
  fetchImpl: OrganizationOperationFetch = fetchBackendUrl,
): PersonalOrganizationUpgradePort {
  const unavailable = (): Promise<never> =>
    Promise.reject(
      new Error('Personal projects are brought from the desktop app.'),
    );
  return {
    canPromote: true,
    canInvite: true,
    canBringProjects: false,
    promote: (request) =>
      upgradePersonalOrganizationViaSession(request, fetchImpl),
    invite: (organizationId, invite) =>
      sendOrganizationInviteViaSession(organizationId, invite, fetchImpl),
    reconcileInvite: (organizationId, email) =>
      organizationInviteStatusViaSession(organizationId, email, fetchImpl),
    listProjects: unavailable,
    convert: unavailable,
    status: () => Promise.resolve(null),
  };
}
