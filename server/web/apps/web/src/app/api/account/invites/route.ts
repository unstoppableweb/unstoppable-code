import type { NextRequest } from 'next/server';
import { accountRoute } from '@/lib/observability/api-route';
import { isInviteLinksEnabledForBrowserUser } from '@/lib/feature-flags/invites';
import { billingErrorResponse } from '@/lib/billing/route-support';
import { BillingServiceError } from '@/lib/billing/billing-errors';
import { NO_SAVED_CARD_CODE } from '@/lib/billing-api-contracts';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { InviteServiceError, listInvitesForUser } from '@/lib/invite-service';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

import { isOrganizationRole, type OrganizationRole } from '@/lib/teams/types';
import {
  sendOrganizationInvite,
  toPublicInvite,
  readOrganizationInviteStatus,
} from '@/lib/invites/send-organization-invite';

function readStringField(
  body: unknown,
  field: string,
): string | null | undefined {
  if (typeof body !== 'object' || body === null || !(field in body)) {
    return undefined;
  }
  const value: unknown = Object.entries(body).find(
    ([key]) => key === field,
  )?.[1];
  if (value === null || value === undefined) {
    return undefined;
  }
  return typeof value === 'string' ? value : null;
}

function extractRole(body: unknown): OrganizationRole | null | undefined {
  const value = readStringField(body, 'role');
  if (value === undefined) {
    return undefined;
  }
  if (value !== null && isOrganizationRole(value)) {
    return value;
  }
  return null;
}

export const GET = accountRoute(
  'invites',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    const enabled = await isInviteLinksEnabledForBrowserUser(authResult.user);

    if (!enabled) {
      return Response.json({
        invites: [],
        inviteLimit: 0,
        remaining: 0,
        organizations: [],
        enabled: false,
      });
    }

    const url = new URL(request.url);
    const organizationId = url.searchParams.get('organizationId');
    const email = url.searchParams.get('email');
    if (organizationId !== null && email !== null) {
      try {
        return Response.json(
          await readOrganizationInviteStatus(
            authResult.user,
            organizationId,
            email,
          ),
        );
      } catch (error) {
        if (error instanceof TeamServiceError)
          return Response.json(
            { error: error.message, code: error.details?.code ?? 'forbidden' },
            { status: error.status },
          );
        throw error;
      }
    }

    const result = await listInvitesForUser(authResult.user);
    return Response.json({
      ...result,
      invites: result.invites.map(toPublicInvite),
      enabled: true,
    });
  },
);

export const POST = accountRoute(
  'invites',
  async (request: NextRequest): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    const enabled = await isInviteLinksEnabledForBrowserUser(authResult.user);

    if (!enabled) {
      return jsonError(403, 'Invite links are disabled');
    }

    let body: unknown = null;

    try {
      const text = await request.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }

    const organizationId = readStringField(body, 'organizationId');
    if (organizationId === null) {
      return jsonError(400, 'organizationId must be a string');
    }

    const organizationTeamId = readStringField(body, 'organizationTeamId');
    if (organizationTeamId === null) {
      return jsonError(400, 'organizationTeamId must be a string');
    }

    const email = readStringField(body, 'email');
    if (email === null) {
      return jsonError(400, 'email must be a string');
    }

    const role = extractRole(body);
    if (role === null) {
      return jsonError(400, 'role must be a valid organization role');
    }

    const createInviteInput = {
      organizationId,
      organizationTeamId,
      email,
      role,
      createdIp: resolveTrustedClientIp(request),
    };

    try {
      const outcome = await sendOrganizationInvite(
        authResult.user,
        createInviteInput,
        { request },
      );
      return Response.json(
        outcome.emailQueued === undefined
          ? outcome.invite
          : {
              ...outcome.invite,
              emailQueued: outcome.emailQueued,
              emailSuppressed: outcome.emailSuppressed,
              emailDeferred: outcome.emailDeferred,
              delivery: outcome.delivery,
            },
        { status: 201 },
      );
    } catch (error) {
      if (error instanceof InviteServiceError) {
        return Response.json(
          {
            error: error.message,
            code: error.status === 429 ? 'rate_limited' : 'invite_refused',
          },
          { status: error.status },
        );
      }

      if (
        error instanceof BillingServiceError ||
        error instanceof TeamServiceError
      ) {
        return Response.json(
          {
            error: error.message,
            code:
              error instanceof BillingServiceError
                ? (error.code ??
                  (error.status === 409 && error.message === NO_SAVED_CARD_CODE
                    ? NO_SAVED_CARD_CODE
                    : 'invite_refused'))
                : error.status === 404
                  ? 'not_found'
                  : 'forbidden',
          },
          { status: error.status },
        );
      }

      // `BillingServiceError` (seat charge declined / no card / unconfirmed) and
      // `TeamServiceError`; anything else is rethrown for a 500.
      return billingErrorResponse(error);
    }
  },
);
