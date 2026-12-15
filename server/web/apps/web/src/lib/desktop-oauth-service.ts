import type {
  CanopyOrgBillingState,
  CanopyServerAccountInfo,
} from '@canopy/protocol/canopy-server';
import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
} from '@canopy/protocol/pipelines';
import type { Prisma } from '../../generated/client';
import { createHash, randomBytes } from 'node:crypto';
import {
  generateApiKey,
  hashApiKey,
  toUserApiKeyListItem,
  type UserApiKeyListItem,
} from '@/lib/api-keys';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { buildCanopyAccountResponseForApiUser } from '@/lib/canopy-account-response';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';
import {
  DesktopOAuthServiceError,
  type DesktopOAuthServiceErrorReason,
} from '@/lib/desktop-oauth-error';
import { validateLoopbackRedirectUri } from '@/lib/desktop-loopback-redirect';
import { consumeGuestLinkTicket } from '@/lib/guest-auth-service';
import { mergeGuestIntoUser } from '@/lib/guest-merge-service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';

export { validateLoopbackRedirectUri } from '@/lib/desktop-loopback-redirect';
// Re-exported so existing importers of `@/lib/desktop-oauth-service` keep working.
export { DesktopOAuthServiceError } from '@/lib/desktop-oauth-error';

export const DESKTOP_OAUTH_CODE_TTL_MS = 10 * 60 * 1000;
export const DESKTOP_OAUTH_CODE_BYTES = 32;
export const DESKTOP_OAUTH_CODE_VERIFIER_MIN_LENGTH = 43;
export const DESKTOP_OAUTH_CODE_VERIFIER_MAX_LENGTH = 128;

export interface DesktopOAuthAuthorizeInput {
  userId: number;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  redirectUri: string;
  clientName: string;
  clientDeviceId?: string | null;
  clientVersion?: string | null;
  clientHostname?: string | null;
  createdIp: string | null;
  userAgent: string | null;
  /**
   * Raw guest-link ticket presented by a guest→real sign-in. Consumed here
   * INSIDE the authorization transaction — after all request validation and
   * atomically with the OAuth code row — so a validation failure never burns
   * the single-use ticket, and the resolved guest is persisted on the code for
   * merge at token exchange. A missing/invalid/expired ticket resolves to null
   * and sign-in proceeds with no merge (fail open).
   */
  guestLinkTicket?: string | null;
}

export interface DesktopOAuthTokenInput {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  brandDisplayName: string;
  clientName?: string | null;
  clientDeviceId?: string | null;
  clientVersion?: string | null;
  clientHostname?: string | null;
  correlationId?: string | null;
  /** Receives the server-stored state hash once the authorization row loads. */
  onCorrelationIdResolved?: (
    correlationId: string,
    correlationIdMismatch: boolean,
  ) => void;
  createdIp: string | null;
}

/**
 * Response body for `POST /api/v1/[brandNamespace]/desktop-auth/token`.
 *
 * The shape is a locked transport contract shared by the web backend (producer)
 * and the desktop main process (consumer). The service logic that constructs
 * this response is owned by the Backend plan; only the shape is declared here.
 *
 * The raw `token` crosses the wire exactly once, in this response — it is never
 * persisted in plaintext, logged, or echoed in any other cross-boundary shape.
 * The `account`, `capabilities`, `organizations`, and `teams` fields mirror the
 * existing `/api/v1/[brandNamespace]/account` response so the desktop client can
 * reuse the same account-state construction.
 */
export interface DesktopOAuthTokenResponse {
  /** Raw `csk_...` token. Returned ONCE in this response and never stored. */
  token: string;
  userApiKey: UserApiKeyListItem;
  account: CanopyServerAccountInfo;
  capabilities: readonly string[];
  organizations: CanopyOrganizationSummary[];
  teams: CanopyTeamSummary[];
  /**
   * Per-org billing state (CAN-2311), spread in from the shared account
   * response. Declared here because the desktop parses it straight off this
   * response at sign-in (`canopy-cloud/oauth-login.ts`), so it is part of this
   * contract in fact and should be part of it on paper. Omitted when the user
   * belongs to no organization.
   */
  orgBillingStates?: CanopyOrgBillingState[];
  /**
   * Organization-memory eligibility, spread in from the shared account
   * response. See `CanopyAccountResponse`; the single-org field is deprecated.
   */
  memorySearchOrganizationExternalId?: string;
  memorySearchOrganizationExternalIds?: string[];
  /**
   * Present only when the sign-in carried a guest-link ticket. `true` when the
   * guest's data was merged onto this user; `false` when a merge was requested
   * but failed (fail-open — the key is still valid and the desktop can surface a
   * "previous guest data not merged" notice).
   */
  guestDataMerged?: boolean;
}

const logger = loggerFor('desktop-oauth-service');

function requireNonEmptyString(
  value: string,
  message: string,
  reasons: { required: DesktopOAuthServiceErrorReason },
  maxLength?: undefined,
): string;
function requireNonEmptyString(
  value: string,
  message: string,
  reasons: {
    required: DesktopOAuthServiceErrorReason;
    tooLong: DesktopOAuthServiceErrorReason;
  },
  maxLength: number,
): string;
function requireNonEmptyString(
  value: string,
  message: string,
  reasons: {
    required: DesktopOAuthServiceErrorReason;
    tooLong?: DesktopOAuthServiceErrorReason;
  },
  maxLength?: number,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new DesktopOAuthServiceError(400, message, reasons.required);
  }
  if (maxLength !== undefined && trimmed.length > maxLength) {
    if (!reasons.tooLong) {
      throw new Error('A too-long reason is required with maxLength.');
    }
    throw new DesktopOAuthServiceError(400, message, reasons.tooLong);
  }
  return trimmed;
}

function normalizeOptionalString(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.slice(0, maxLength);
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function buildApiUserFromOAuthCode(
  row: {
    user: {
      id: number;
      externalId: string;
      name: string;
      email: string;
      image: string | null;
      role: 'VIEWER' | 'DEVELOPER' | 'ADMIN';
      status: 'PENDING' | 'ACTIVE' | 'INACTIVE';
      organizationUsers: Array<{
        organizationId: number;
        organization: {
          externalId: string;
          personalOwnerUserId?: number | null;
        };
      }>;
      organizationTeamUsers: Array<{
        organizationTeamId: number;
        organizationTeam: {
          id: number;
          organizationId: number;
          externalId: string;
        };
      }>;
    };
  },
  apiKeyId: number,
): CurrentCanopyApiUser {
  const organizationContext = projectUserOrganizationContext(row.user);

  return {
    apiKeyId,
    apiKeySource: 'OAUTH_DESKTOP',
    // A desktop OAuth code is only ever issued to a signed-in real user; the
    // guest half of that flow is the separate `guestUserId` merge above.
    isAnonymous: false,
    id: row.user.id,
    externalId: row.user.externalId,
    name: row.user.name,
    email: row.user.email,
    image: row.user.image,
    role: row.user.role,
    status: row.user.status,
    isServiceAccount: false,
    ...organizationContext,
  };
}

/**
 * The redirect URI recorded on codes minted without a browser redirect: an
 * in-app email-password sign-in or second-factor verification (CAN-10018).
 * Such a code is returned in a direct HTTPS response to the desktop that holds
 * its PKCE verifier, so there is no callback to bind. The exchange still
 * requires an exact match, so a direct code can never be redeemed as a
 * loopback code or the reverse. Old desktops never send it.
 */
export const DESKTOP_DIRECT_REDIRECT_URI = 'urn:x-desktop-auth:direct';

function isAcceptedTokenRedirectUri(uri: string): boolean {
  return (
    uri === DESKTOP_DIRECT_REDIRECT_URI || validateLoopbackRedirectUri(uri)
  );
}

export interface DesktopOAuthCodeIssueInput {
  userId: number;
  /** The desktop's raw loopback `state`, only hashed into a correlation id. */
  state: string;
  codeChallenge: string;
  redirectUri: string;
  clientName: string;
  clientDeviceId?: string | null;
  clientVersion?: string | null;
  clientHostname?: string | null;
  createdIp: string | null;
  userAgent: string | null;
  guestUserId: number | null;
}

/**
 * Writes one desktop authorization code row in the caller's transaction and
 * returns the raw code. Every issuer (the legacy consent page and the in-app
 * flows) validates its own inputs first; this only re-checks the invariants
 * the token exchange depends on.
 */
export async function issueDesktopOAuthCode(
  tx: Prisma.TransactionClient,
  input: DesktopOAuthCodeIssueInput,
): Promise<string> {
  if (!isAcceptedTokenRedirectUri(input.redirectUri)) {
    throw new DesktopOAuthServiceError(
      400,
      'Invalid redirect URI',
      'invalid_redirect_uri',
    );
  }
  const code = randomBytes(DESKTOP_OAUTH_CODE_BYTES).toString('base64url');
  await tx.desktopOAuthCode.create({
    data: {
      codeHash: hashApiKey(code),
      stateCorrelationId: createHash('sha256')
        .update(input.state)
        .digest('hex')
        .slice(0, 16),
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: 'S256',
      redirectUri: input.redirectUri,
      clientName: input.clientName,
      clientDeviceId: normalizeOptionalString(input.clientDeviceId, 256),
      clientVersion: normalizeOptionalString(input.clientVersion, 128),
      clientHostname: normalizeOptionalString(input.clientHostname, 256),
      createdIp: input.createdIp,
      userAgent: normalizeOptionalString(input.userAgent, 512),
      expiresAt: new Date(Date.now() + DESKTOP_OAUTH_CODE_TTL_MS),
      userId: input.userId,
      guestUserId: input.guestUserId,
    },
  });
  return code;
}

export async function createDesktopOAuthAuthorization(
  input: DesktopOAuthAuthorizeInput,
): Promise<{ redirectUrl: string }> {
  const state = requireNonEmptyString(
    input.state,
    'State is required',
    { required: 'state_required', tooLong: 'state_too_long' },
    512,
  );
  const codeChallenge = requireNonEmptyString(
    input.codeChallenge,
    'Code challenge is required',
    {
      required: 'code_challenge_required',
      tooLong: 'code_challenge_too_long',
    },
    128,
  );
  if (input.codeChallengeMethod !== 'S256') {
    throw new DesktopOAuthServiceError(
      400,
      'Unsupported code challenge method',
      'unsupported_code_challenge_method',
    );
  }
  if (!validateLoopbackRedirectUri(input.redirectUri)) {
    throw new DesktopOAuthServiceError(
      400,
      'Invalid redirect URI',
      'invalid_redirect_uri',
    );
  }
  const clientName = requireNonEmptyString(
    input.clientName,
    'Client name is required',
    { required: 'client_name_required', tooLong: 'client_name_too_long' },
    256,
  );

  // Consume the guest-link ticket and create the code atomically: all throwing
  // validation above has already passed, so the single-use ticket is only ever
  // burned when the code row is actually written. If the create fails the
  // transaction rolls back and the ticket stays available for a retry.
  const { code, guestTicketRejected } = await prisma.$transaction(
    async (tx) => {
      const guestUserId = input.guestLinkTicket
        ? await consumeGuestLinkTicket(input.guestLinkTicket, tx)
        : null;
      const issued = await issueDesktopOAuthCode(tx, {
        userId: input.userId,
        state,
        codeChallenge,
        redirectUri: input.redirectUri,
        clientName,
        clientDeviceId: input.clientDeviceId,
        clientVersion: input.clientVersion,
        clientHostname: input.clientHostname,
        createdIp: input.createdIp,
        userAgent: input.userAgent,
        guestUserId,
      });
      return {
        code: issued,
        guestTicketRejected: Boolean(
          input.guestLinkTicket && guestUserId === null,
        ),
      };
    },
  );
  if (guestTicketRejected) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_oauth_guest_link_ticket_rejected',
    );
  }

  const redirectUrl = new URL(input.redirectUri);
  redirectUrl.searchParams.set('code', code);
  redirectUrl.searchParams.set('state', state);
  return { redirectUrl: redirectUrl.toString() };
}

type InvalidCodeReason =
  | 'code_not_found'
  | 'code_consumed'
  | 'code_expired'
  | 'redirect_uri_mismatch'
  | 'pkce_mismatch'
  | 'code_consumption_race';

function invalidCode(
  reason: InvalidCodeReason,
  correlationId?: string | null,
  correlationIdTrust?: 'client_unverified' | 'server_verified',
  correlationIdMismatch = false,
): never {
  const safeCorrelationId =
    correlationId && /^[a-f0-9]{16}$/.test(correlationId)
      ? correlationId
      : null;
  recordDesktopOAuthRequestDiagnostic('warn', 'desktop_oauth_token_rejected', {
    ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
    ...(safeCorrelationId && correlationIdTrust ? { correlationIdTrust } : {}),
    ...(correlationIdMismatch ? { correlationIdMismatch: true } : {}),
    reason,
  });
  throw new DesktopOAuthServiceError(
    400,
    'Authorization code is invalid or expired',
    reason,
  );
}

function validateTokenInput(input: DesktopOAuthTokenInput): void {
  requireNonEmptyString(input.code, 'Authorization code is required', {
    required: 'authorization_code_required',
  });
  const codeVerifier = requireNonEmptyString(
    input.codeVerifier,
    'Code verifier is required',
    {
      required: 'code_verifier_required',
    },
  );
  if (
    codeVerifier.length < DESKTOP_OAUTH_CODE_VERIFIER_MIN_LENGTH ||
    codeVerifier.length > DESKTOP_OAUTH_CODE_VERIFIER_MAX_LENGTH
  ) {
    throw new DesktopOAuthServiceError(
      400,
      'Code verifier is invalid',
      'code_verifier_invalid',
    );
  }
  if (!isAcceptedTokenRedirectUri(input.redirectUri)) {
    throw new DesktopOAuthServiceError(
      400,
      'Invalid redirect URI',
      'invalid_redirect_uri',
    );
  }
}

export async function exchangeDesktopOAuthCode(
  input: DesktopOAuthTokenInput,
): Promise<DesktopOAuthTokenResponse> {
  validateTokenInput(input);
  const codeHash = hashApiKey(input.code);
  const now = new Date();
  const row = await prisma.desktopOAuthCode.findUnique({
    where: { codeHash },
    include: {
      user: {
        include: {
          // personal-org-memberships: authorization -- Account issuance retains Personal for authorization while response display filters it.
          organizationUsers: {
            include: {
              organization: {
                select: { externalId: true, personalOwnerUserId: true },
              },
            },
          },
          organizationTeamUsers: {
            include: {
              organizationTeam: {
                select: {
                  id: true,
                  organizationId: true,
                  externalId: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!row) {
    invalidCode(
      'code_not_found',
      input.correlationId,
      input.correlationId ? 'client_unverified' : undefined,
    );
  }
  const correlationId =
    row.stateCorrelationId && /^[a-f0-9]{16}$/.test(row.stateCorrelationId)
      ? row.stateCorrelationId
      : null;
  const clientCorrelationId =
    input.correlationId && /^[a-f0-9]{16}$/.test(input.correlationId)
      ? input.correlationId
      : null;
  const correlationIdMismatch =
    clientCorrelationId !== null &&
    correlationId !== null &&
    clientCorrelationId !== correlationId;
  if (correlationId) {
    try {
      input.onCorrelationIdResolved?.(correlationId, correlationIdMismatch);
    } catch {
      // Correlation plumbing is diagnostic-only and must not block exchange.
    }
  }
  const correlationIdTrust = correlationId ? 'server_verified' : undefined;
  if (row.consumedAt) {
    invalidCode(
      'code_consumed',
      correlationId,
      correlationIdTrust,
      correlationIdMismatch,
    );
  }
  if (row.expiresAt <= now) {
    invalidCode(
      'code_expired',
      correlationId,
      correlationIdTrust,
      correlationIdMismatch,
    );
  }
  if (row.redirectUri !== input.redirectUri) {
    invalidCode(
      'redirect_uri_mismatch',
      correlationId,
      correlationIdTrust,
      correlationIdMismatch,
    );
  }
  if (sha256Base64Url(input.codeVerifier) !== row.codeChallenge) {
    invalidCode(
      'pkce_mismatch',
      correlationId,
      correlationIdTrust,
      correlationIdMismatch,
    );
  }
  if (row.user.status !== 'ACTIVE') {
    throw new DesktopOAuthServiceError(
      403,
      'User account is not active',
      'user_inactive',
    );
  }

  const token = generateApiKey();
  const clientName = normalizeOptionalString(input.clientName, 256);
  const clientHostname = normalizeOptionalString(input.clientHostname, 256);
  const keyNamePrefix = clientName || `${input.brandDisplayName} Desktop`;
  const name = clientHostname
    ? `${keyNamePrefix} (${clientHostname})`
    : keyNamePrefix;

  const guestUserId = row.guestUserId;
  type CreatedApiKey = Awaited<ReturnType<typeof prisma.userApiKey.create>>;

  const runExchangeTransaction = async (
    withMerge: boolean,
  ): Promise<{ created: CreatedApiKey; merged: boolean }> =>
    prisma.$transaction(async (tx) => {
      const consumed = await tx.desktopOAuthCode.updateMany({
        where: {
          id: row.id,
          consumedAt: null,
          expiresAt: { gt: now },
        },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) {
        invalidCode(
          'code_consumption_race',
          correlationId,
          correlationIdTrust,
          correlationIdMismatch,
        );
      }

      const created = await tx.userApiKey.create({
        data: {
          name,
          tokenHash: hashApiKey(token),
          source: 'OAUTH_DESKTOP',
          createdIp: input.createdIp,
          userId: row.userId,
        },
      });

      await tx.desktopOAuthCode.update({
        where: { id: row.id },
        data: { apiKeyId: created.id },
      });

      let merged = false;
      if (withMerge && guestUserId !== null && guestUserId !== undefined) {
        // Merge in the SAME transaction that mints the key so the returned
        // payload already reflects merged ownership.
        await mergeGuestIntoUser(guestUserId, row.userId, tx);
        merged = true;
      }

      return { created, merged };
    });

  let result: { created: CreatedApiKey; merged: boolean };
  if (guestUserId !== null && guestUserId !== undefined) {
    try {
      result = await runExchangeTransaction(true);
    } catch (error) {
      // A genuine auth failure (invalid/consumed code, etc.) must propagate.
      if (error instanceof DesktopOAuthServiceError) {
        throw error;
      }
      // Fail open: a merge error must not block sign-in. Retry mint-only in a
      // fresh transaction (the failed one rolled back, so the code is unconsumed)
      // and signal that the guest data was not merged.
      logger.error(
        'Guest merge failed during token exchange; signing in without merge',
        {
          error,
          guestUserId,
          userId: row.userId,
        },
      );
      result = await runExchangeTransaction(false);
      result.merged = false;
    }
  } else {
    result = await runExchangeTransaction(false);
  }

  const accountResponse = await buildCanopyAccountResponseForApiUser(
    buildApiUserFromOAuthCode(row, result.created.id),
  );

  return {
    token,
    userApiKey: toUserApiKeyListItem(result.created),
    ...accountResponse,
    ...(guestUserId !== null && guestUserId !== undefined
      ? { guestDataMerged: result.merged }
      : {}),
  };
}
