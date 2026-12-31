import { assertNotPersonalOrganization } from './personal-organization';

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

async function resolveConnectAccessToken(
  userId: number,
): Promise<string | null> {
  if (getOAuthTokenStorageMode() !== 'legacy') {
    const credentials = await getGitHubUserToken(userId);
    return credentials.ok ? credentials.accessToken : null;
  }
  try {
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
  signInRequired: 'Log in with GitHub, then reconnect.',
  installationNotAdministered:
    "Your GitHub account doesn't administer that installation. Install the app as an owner of that GitHub account or organization.",
  installationAlreadyConnected:
    'That GitHub installation is already connected to another organization.',
} as const;

const GITHUB_INSTALLATION_LOCK_NAMESPACE = 2972;

export const GITHUB_CONNECT_STATE_COOKIE = 'canopy_gh_connect_state';

interface GitHubConnectStatePayload {
  version: 1;
  orgExternalId: string;
  nonce: string;
  createdAt: string;
  origin?: string;
}

export interface StartGitHubConnectResult {
  installUrl: string;
  stateCookie: string;
}

export interface CompleteGitHubConnectResult {
  orgExternalId: string;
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

export function resolveGitHubConnectRedirectOrigin(
  state: string,
): string | null {
  const payload = verifyStateToken(state);
  if (!payload) {
    return null;
  }
  if (!payload.origin) {
    return null;
  }
  return resolveTrustedOrigin(payload.origin);
}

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
