import { assertNotPersonalOrganization } from './personal-organization';
// ---------------------------------------------------------------------------
// Org GitHub App connection service (CAN-405).
//
// Drives the org-settings "Connect GitHub" browser-auth flow for the existing
// "Unstoppable Code" GitHub App:
//   - startGitHubConnect: build the signed install URL + nonce cookie (admin+).
//   - completeGitHubConnect: verify the signed state + cookie nonce on the App
//     Setup-URL callback, then persist the OrganizationGitHubConnection.
//   - disconnectGitHub: admin-gated delete of the connection row.
//
// The install `state` token is signed with the existing better-auth signing
// secret (reused via two-factor-session.getSigningSecrets) — no new env var.
// The HMAC envelope, keyring and TTL check live in `lib/github/setup-state.ts`,
// shared with the personal cloud install flow; the version-1 payload, its
// validation and this flow's verification semantics stay here unchanged.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { auth } from '@/lib/auth';
import { getOAuthTokenStorageMode } from '@/lib/oauth-token-storage-mode';
import { prisma } from '@/lib/prisma';
import {
  constantTimeEqual,
  GITHUB_SETUP_STATE_TTL_SECONDS,
  isGitHubSetupStateWithinTtl,
  readSignedGitHubSetupState,
  serializeGitHubSetupNonceCookie,
  signGitHubSetupState,
} from '@/lib/github/setup-state';
import {
  getAppInstallation,
  getGitHubAppSlug,
  isGitHubAppConfigured,
  getAuthenticatedGitHubUserId,
  getUserOrganizationRole,
  type GitHubAppInstallation,
} from '@/lib/github/app-client';
import { getGitHubUserToken } from '@/lib/github/user-token';
import { resolveTrustedOrigin } from '@/lib/request-origin';
import { canEditOrg } from './team-permissions';
import { requireMembership, TeamServiceError } from './team-service';

/** Preserve the existing org-connect lookup until migration is explicitly enabled. */
async function resolveConnectAccessToken(
  userId: number,
): Promise<string | null> {
  if (getOAuthTokenStorageMode() !== 'legacy') {
    const credentials = await getGitHubUserToken(userId);
    return credentials.ok ? credentials.accessToken : null;
  }
  try {
    // Better Auth 1.7 selects the account by row id; keep 1.6's first match.
    const context = await auth.$context;
    const account = (
      await context.internalAdapter.findAccounts(String(userId))
    ).find((candidate) => candidate.providerId === 'github');
    if (!account) return null;
    const credentials = await auth.api.getAccessToken({
      body: { accountId: account.id, userId: String(userId) },
    });
    return typeof credentials?.accessToken === 'string'
      ? credentials.accessToken
      : null;
  } catch {
    return null;
  }
}

async function userAdministersInstallation(
  token: string,
  installation: GitHubAppInstallation,
): Promise<boolean> {
  if (
    installation.accountId === null ||
    typeof installation.accountLogin !== 'string'
  ) {
    return false;
  }
  if (installation.accountType === 'User') {
    return (
      (await getAuthenticatedGitHubUserId(token)) === installation.accountId
    );
  }
  if (installation.accountType === 'Organization') {
    return (
      (await getUserOrganizationRole(token, installation.accountLogin)) ===
      'admin'
    );
  }
  return false;
}

export const GITHUB_CONNECT_ERROR_COPY = {
  appNotConfigured: "GitHub App isn't configured for this environment.",
  unavailable: "Couldn't reach GitHub. Try again.",
  installationNotFound:
    "Couldn't find that GitHub installation. Install the app again.",
  installationSuspended:
    'The GitHub installation is suspended. Unsuspend it on GitHub, then reconnect.',
  signInRequired: 'Sign in with GitHub, then reconnect.',
  installationNotAdministered:
    "Your GitHub account doesn't administer that installation. Install the app as an owner of that GitHub account or organization.",
  installationAlreadyConnected:
    'That GitHub installation is already connected to another organization.',
} as const;

const GITHUB_INSTALLATION_LOCK_NAMESPACE = 2972;

/** HttpOnly cookie carrying the install nonce, matched on callback. */
export const GITHUB_CONNECT_STATE_COOKIE = 'canopy_gh_connect_state';

interface GitHubConnectStatePayload {
  version: 1;
  orgExternalId: string;
  nonce: string;
  createdAt: string;
  /**
   * Origin (scheme + host) the connect flow started on. The GitHub App has a
   * single fixed Setup URL, so this signed value is how the Setup-URL host knows
   * which brand host to bounce completion back to.
   *
   * Optional for backward compatibility with legacy state tokens issued before
   * origin routing existed (and still valid within the state TTL across a
   * deploy). Such tokens carry no origin, so completion simply happens in place
   * on the Setup-URL host — exactly how the flow behaved before this field.
   */
  origin?: string;
}

export interface StartGitHubConnectResult {
  installUrl: string;
  /** Ready-to-set `Set-Cookie` header value for the nonce cookie. */
  stateCookie: string;
}

export interface CompleteGitHubConnectResult {
  orgExternalId: string;
  /** Internal organization id, for server-side follow-up work (CAN-3412 seeding). */
  organizationId: number;
}

function isStatePayload(value: unknown): value is GitHubConnectStatePayload {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'orgExternalId' in value &&
    typeof value.orgExternalId === 'string' &&
    'nonce' in value &&
    typeof value.nonce === 'string' &&
    'createdAt' in value &&
    typeof value.createdAt === 'string' &&
    // `origin` is optional for legacy-token compatibility: validate its type
    // only when present so pre-origin tokens still verify within the TTL.
    (!('origin' in value) || typeof value.origin === 'string')
  );
}

function createStateToken(
  orgExternalId: string,
  nonce: string,
  origin: string,
): string {
  const payload: GitHubConnectStatePayload = {
    version: 1,
    orgExternalId,
    nonce,
    createdAt: new Date().toISOString(),
    origin,
  };
  const token = signGitHubSetupState(payload);
  if (token === null) {
    throw new TeamServiceError(
      500,
      'Server is not configured to sign GitHub connection state',
    );
  }
  return token;
}

function verifyStateToken(state: string): GitHubConnectStatePayload | null {
  const signed = readSignedGitHubSetupState(state);
  if (!signed || !isStatePayload(signed.payload)) {
    return null;
  }
  if (!isGitHubSetupStateWithinTtl(signed.payload.createdAt)) {
    return null;
  }
  return signed.payload;
}

function buildStateCookie(nonce: string): string {
  return serializeGitHubSetupNonceCookie({
    name: GITHUB_CONNECT_STATE_COOKIE,
    value: nonce,
    maxAgeSeconds: GITHUB_SETUP_STATE_TTL_SECONDS,
    secure: process.env.NODE_ENV === 'production',
  });
}

export function buildExpiredGitHubConnectCookie(): string {
  return serializeGitHubSetupNonceCookie({
    name: GITHUB_CONNECT_STATE_COOKIE,
    value: '',
    maxAgeSeconds: 0,
    secure: process.env.NODE_ENV === 'production',
  });
}

/**
 * Verify a signed install `state` token (HMAC + TTL) and, if the origin it
 * carries is still a trusted brand host, return that normalized origin. Used by
 * the fixed Setup-URL route to decide whether to bounce completion back to the
 * originating brand host. Returns `null` for tampered/expired state or an
 * origin that no longer resolves to a trusted host.
 */
export function resolveGitHubConnectRedirectOrigin(
  state: string,
): string | null {
  const payload = verifyStateToken(state);
  if (!payload) {
    return null;
  }
  // Legacy tokens carry no origin: there is nothing to bounce to, so the flow
  // completes in place on the Setup-URL host (its pre-origin behavior).
  if (!payload.origin) {
    return null;
  }
  return resolveTrustedOrigin(payload.origin);
}

/**
 * Begin the connect flow: admin-gate the org, then build the GitHub install URL
 * with a signed `state` token (carrying the originating `origin`) plus a
 * matching HttpOnly nonce cookie.
 */
export async function startGitHubConnect(
  user: { id: number },
  orgId: string,
  origin: string,
): Promise<StartGitHubConnectResult> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to connect GitHub for this organization',
    );
  }

  const nonce = randomUUID();
  const state = createStateToken(membership.orgExternalId, nonce, origin);
  const installUrl = `https://github.com/apps/${getGitHubAppSlug()}/installations/new?state=${encodeURIComponent(
    state,
  )}`;

  return { installUrl, stateCookie: buildStateCookie(nonce) };
}

/**
 * Complete the connect flow from the App Setup-URL callback: verify the signed
 * state + cookie nonce, re-check admin membership, then upsert the connection.
 */
export async function completeGitHubConnect(
  user: { id: number },
  input: {
    state: string | null;
    installationId: number | null;
    cookieNonce: string | undefined;
  },
): Promise<CompleteGitHubConnectResult> {
  if (!input.state) {
    throw new TeamServiceError(400, 'Missing GitHub connection state');
  }
  if (input.installationId == null || !Number.isInteger(input.installationId)) {
    throw new TeamServiceError(400, 'Missing GitHub installation id');
  }

  const payload = verifyStateToken(input.state);
  if (!payload) {
    throw new TeamServiceError(
      400,
      'Invalid or expired GitHub connection state',
    );
  }
  if (
    !input.cookieNonce ||
    !constantTimeEqual(input.cookieNonce, payload.nonce)
  ) {
    throw new TeamServiceError(
      400,
      'GitHub connection state could not be verified',
    );
  }

  const membership = await requireMembership(user.id, payload.orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to connect GitHub for this organization',
    );
  }

  // Signed state + nonce prove a Canopy admin started this organization's flow.
  // The App-JWT lookup proves a live, unsuspended installation of THIS App.
  // The user-token check proves the completing user IS the installation's
  // account (user installations) or an active owner of it (organization
  // installations, via the App's Organization-members read permission).
  // Sign-in uses this App's own OAuth client.
  // The advisory-lock transaction serializes the cross-org check and write,
  // preventing two organizations from claiming one installation, including races.
  if (!isGitHubAppConfigured()) {
    throw new TeamServiceError(
      503,
      GITHUB_CONNECT_ERROR_COPY.appNotConfigured,
      {
        code: 'github-app-not-configured',
      },
    );
  }
  const installation = await getAppInstallation(input.installationId).catch(
    (): never => {
      throw new TeamServiceError(502, GITHUB_CONNECT_ERROR_COPY.unavailable, {
        code: 'github-unavailable',
      });
    },
  );
  if (installation === null) {
    throw new TeamServiceError(
      400,
      GITHUB_CONNECT_ERROR_COPY.installationNotFound,
      {
        code: 'github-installation-not-found',
      },
    );
  }
  if (installation.suspended) {
    throw new TeamServiceError(
      409,
      GITHUB_CONNECT_ERROR_COPY.installationSuspended,
      {
        code: 'github-installation-suspended',
      },
    );
  }
  const accessToken = await resolveConnectAccessToken(user.id);
  if (accessToken === null || accessToken.trim().length === 0) {
    throw new TeamServiceError(409, GITHUB_CONNECT_ERROR_COPY.signInRequired, {
      code: 'github-sign-in-required',
    });
  }
  const administers = await userAdministersInstallation(
    accessToken,
    installation,
  ).catch((): never => {
    throw new TeamServiceError(502, GITHUB_CONNECT_ERROR_COPY.unavailable, {
      code: 'github-unavailable',
    });
  });
  if (!administers) {
    throw new TeamServiceError(
      403,
      GITHUB_CONNECT_ERROR_COPY.installationNotAdministered,
      {
        code: 'github-installation-not-administered',
      },
    );
  }
  const installationId = input.installationId;
  await prisma.$transaction(async (tx): Promise<void> => {
    // Serializes concurrent completions for the same installation so the
    // cross-organization check below cannot race the upsert (no unique index on
    // installation_id; see CAN-2972).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GITHUB_INSTALLATION_LOCK_NAMESPACE}, ${installationId})`;
    const existingConnection = await tx.organizationGitHubConnection.findFirst({
      where: {
        installationId,
        NOT: { organizationId: membership.orgId },
      },
      select: { id: true },
    });
    if (existingConnection !== null) {
      throw new TeamServiceError(
        409,
        GITHUB_CONNECT_ERROR_COPY.installationAlreadyConnected,
        {
          code: 'github-installation-already-connected',
        },
      );
    }

    await tx.organizationGitHubConnection.upsert({
      where: { organizationId: membership.orgId },
      create: {
        organizationId: membership.orgId,
        installationId,
        accountLogin: installation.accountLogin,
        status: 'ACTIVE',
        connectedByUserId: user.id,
      },
      update: {
        installationId,
        accountLogin: installation.accountLogin,
        status: 'ACTIVE',
        connectedByUserId: user.id,
      },
    });
  });

  return {
    orgExternalId: membership.orgExternalId,
    organizationId: membership.orgId,
  };
}

/** Admin-gated removal of the org's GitHub connection. Idempotent. */
export async function disconnectGitHub(
  user: { id: number },
  orgId: string,
): Promise<void> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to disconnect GitHub for this organization',
    );
  }

  await prisma.organizationGitHubConnection.deleteMany({
    where: { organizationId: membership.orgId },
  });
}

/** The org's GitHub App connection row, or `null` when never connected. */
export async function loadOrganizationGitHubConnection(
  orgInternalId: number,
): Promise<{
  id: number;
  organizationId: number;
  installationId: number;
  status: 'ACTIVE' | 'SUSPENDED';
} | null> {
  return prisma.organizationGitHubConnection.findUnique({
    where: { organizationId: orgInternalId },
    select: {
      id: true,
      organizationId: true,
      installationId: true,
      status: true,
    },
  });
}

/**
 * The org's ACTIVE installation, or a typed 409 the picker and the create path
 * can show as "Connect GitHub first" / "reconnect GitHub".
 */
export async function requireActiveGitHubConnection(
  orgInternalId: number,
): Promise<{ installationId: number }> {
  const connection = await loadOrganizationGitHubConnection(orgInternalId);
  if (!connection) {
    throw new TeamServiceError(409, 'Connect GitHub first.', {
      code: 'github-not-connected',
    });
  }
  if (connection.status !== 'ACTIVE') {
    throw new TeamServiceError(
      409,
      'The GitHub installation is suspended. Reconnect GitHub first.',
      { code: 'github-installation-suspended' },
    );
  }
  return { installationId: connection.installationId };
}
