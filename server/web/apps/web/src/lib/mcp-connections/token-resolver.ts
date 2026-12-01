import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  OAuthError,
  isAccessTokenFresh,
  refreshAccessToken,
} from '@canopy/mcp-oauth-core';
import { prisma } from '@/lib/prisma';
import { decryptSecret } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import {
  mcpConnectionAadFor,
  encryptTokens,
  registrationConfig,
  evictRejectedRegistration,
  mayUseClientSecret,
} from './vault';
import { oauthFetch } from './outbound';

interface TokenResolution {
  token: string | null;
  outcome: 'refreshed' | 'fresh' | 'failed' | 'unrefreshable';
}
const flights = new Map<number, Promise<TokenResolution>>();
const REFRESH_WAIT_MS = 20_000;
const log = loggerFor('mcp-connections');
export function upstreamTokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
export async function getValidUpstreamToken(
  connectionId: number,
): Promise<string | null> {
  return (await resolveSingleFlight(connectionId, 60_000)).token;
}
/** Scheduler uses its wider window; normal reads retain the 60-second margin. */
export function refreshUpstreamTokenWithin(
  connectionId: number,
  withinMs: number,
): Promise<TokenResolution> {
  return resolveSingleFlight(connectionId, withinMs);
}
function resolveSingleFlight(
  id: number,
  withinMs: number,
): Promise<TokenResolution> {
  const existing = flights.get(id);
  if (existing) return existing;
  const promise = resolveToken(id, withinMs).finally((): void => {
    flights.delete(id);
  });
  flights.set(id, promise);
  return promise;
}
async function resolveToken(
  id: number,
  withinMs: number,
  waitUntil = Date.now() + REFRESH_WAIT_MS,
): Promise<TokenResolution> {
  const row = await prisma.mcpConnection.findUnique({
    where: { id },
    include: { clientRegistration: true },
  });
  if (
    !row ||
    row.status !== 'CONNECTED' ||
    row.authMode === 'NONE' ||
    !row.tokenKeyVersion
  )
    return { token: null, outcome: 'unrefreshable' };
  const aad = mcpConnectionAadFor(row);
  if (row.authMode === 'BEARER')
    return {
      token: row.bearerTokenEnc
        ? decryptSecret(row.bearerTokenEnc, row.tokenKeyVersion, aad)
        : null,
      outcome: 'unrefreshable',
    };
  const access = row.accessTokenEnc
    ? decryptSecret(row.accessTokenEnc, row.tokenKeyVersion, aad)
    : null;
  const fresh =
    access !== null && isAccessTokenFresh(row.expiresAt?.toISOString());
  const needsRefresh =
    !fresh ||
    (row.expiresAt !== null &&
      row.expiresAt.getTime() <= Date.now() + withinMs);
  if (!needsRefresh) return { token: access, outcome: 'fresh' };
  if (row.refreshRetryAt && row.refreshRetryAt.getTime() > Date.now())
    return { token: fresh ? access : null, outcome: 'failed' };
  let where: {
    id: number;
    version: number;
    status: 'CONNECTED';
    refreshLeaseId?: string;
  } = {
    id,
    version: row.version,
    status: 'CONNECTED',
  };
  if (!row.refreshTokenEnc || !row.clientRegistration) {
    if (fresh) return { token: access, outcome: 'unrefreshable' };
    await prisma.mcpConnection.updateMany({
      where,
      data: {
        status: 'REAUTH_REQUIRED',
        lastError: 'invalid_grant',
        version: { increment: 1 },
      },
    });
    return { token: null, outcome: 'unrefreshable' };
  }
  const refreshLeaseId = randomUUID();
  const acquired = await prisma.$executeRaw`
    UPDATE "mcp_connections"
    SET "refresh_lease_id" = ${refreshLeaseId}::uuid,
        "refresh_lease_until" = CURRENT_TIMESTAMP + INTERVAL '60 seconds'
    WHERE "id" = ${id} AND "version" = ${row.version}
      AND "status" = 'CONNECTED'
      AND ("refresh_lease_until" IS NULL OR "refresh_lease_until" <= CURRENT_TIMESTAMP)
  `;
  if (acquired !== 1) {
    if (Date.now() >= waitUntil)
      return { token: fresh ? access : null, outcome: 'failed' };
    await setTimeout(100);
    return resolveToken(id, withinMs, waitUntil);
  }
  where = { ...where, refreshLeaseId };
  try {
    // A supplied client secret goes only to the endpoints the catalog pins
    // now; a grant that would send it anywhere else needs a new sign-in.
    if (!(await mayUseClientSecret(row, row.clientRegistration))) {
      await prisma.mcpConnection.updateMany({
        where,
        data: {
          status: 'REAUTH_REQUIRED',
          lastError: 'untrusted_authorization_server',
          version: { increment: 1 },
        },
      });
      return { token: null, outcome: 'failed' };
    }
    const refresh = decryptSecret(
      row.refreshTokenEnc,
      row.tokenKeyVersion,
      aad,
    );
    const token = await refreshAccessToken({
      ...registrationConfig(row.clientRegistration),
      resource: row.resourceUrl,
      refreshToken: refresh,
      fetch: oauthFetch,
    });
    const updated = await prisma.mcpConnection.updateMany({
      where,
      data: {
        // Re-encrypt retained refresh tokens too: the active master key may have rotated.
        ...encryptTokens(row, token.accessToken, token.refreshToken ?? refresh),
        expiresAt: token.expiresAt ? new Date(token.expiresAt) : null,
        scope: token.scope ?? row.scope,
        lastError: null,
        lastRefreshAt: new Date(),
        refreshRetryAt: null,
        version: { increment: 1 },
      },
    });
    return updated.count === 1
      ? { token: token.accessToken, outcome: 'refreshed' }
      : { token: null, outcome: 'failed' };
  } catch (error) {
    const code = error instanceof OAuthError ? error.code : 'transient';
    if (code === 'invalid_client')
      await evictRejectedRegistration(row.clientRegistration);
    const terminal =
      error instanceof OAuthError && error.requiresReauthorization;
    const updated = await prisma.mcpConnection.updateMany({
      where,
      data: {
        lastError: code,
        lastRefreshAt: new Date(),
        refreshRetryAt: terminal ? null : new Date(Date.now() + 30_000),
        ...(terminal ? { status: 'REAUTH_REQUIRED' as const } : {}),
        version: { increment: 1 },
      },
    });
    // Never pass error objects or response bodies into logging.
    log.warn('MCP token refresh failed', {
      connectionId: id,
      classification: code,
    });
    return {
      token: updated.count === 1 && !terminal && fresh ? access : null,
      outcome: 'failed',
    };
  } finally {
    try {
      await prisma.$executeRaw`
        UPDATE "mcp_connections"
        SET "refresh_lease_id" = NULL, "refresh_lease_until" = NULL
        WHERE "id" = ${id} AND "refresh_lease_id" = ${refreshLeaseId}::uuid
      `;
    } catch {
      log.warn('MCP refresh lease release failed', { connectionId: id });
    }
  }
}
export async function invalidateAccessToken(
  connectionId: number,
  rejectedTokenFingerprint: string,
  options: { terminal?: boolean } = {},
): Promise<void> {
  const row = await prisma.mcpConnection.findUnique({
    where: { id: connectionId },
  });
  if (!row || row.status !== 'CONNECTED' || !row.tokenKeyVersion) return;
  const envelope =
    row.authMode === 'BEARER' ? row.bearerTokenEnc : row.accessTokenEnc;
  if (!envelope) return;
  const token = decryptSecret(
    envelope,
    row.tokenKeyVersion,
    mcpConnectionAadFor(row),
  );
  if (upstreamTokenFingerprint(token) !== rejectedTokenFingerprint) return;
  await prisma.mcpConnection.updateMany({
    where: { id: row.id, version: row.version, status: 'CONNECTED' },
    data: {
      ...(row.authMode === 'BEARER' || options.terminal
        ? { status: 'REAUTH_REQUIRED' as const, lastError: 'invalid_grant' }
        : { expiresAt: new Date(0) }),
      version: { increment: 1 },
    },
  });
}
