import { createHash, timingSafeEqual } from 'node:crypto';
import {
  AgentConnectionStatus,
  OAuthAuthorizationCodeStatus,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_MS,
  fromPrismaMcpServer,
  isConnectionEffectivelyExpired,
  storeError,
  storeOk,
  type OAuthDb,
  type OAuthIssuerBinding,
  type OAuthStoreResult,
} from './contract';
import {
  lockAndLoadAgentConnection,
  type LockedAgentConnection,
} from './connection-lock';
import {
  credentialKindOf,
  hashCredential,
  mintCredential,
} from './credentials';
import { parseStoredConnectionPolicy } from './connection-policy-shape';
import { grantedScopeString, grantedScopes, sameScopeSet } from './scopes';
import { issueTokenFamily, type TokenExchangeResult } from './token-families';

const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

export type IssueAuthorizationCodeInput = {
  connection: LockedAgentConnection;
  codeChallenge: string;
  grantedScopes: readonly string[];
  now?: Date;
};

export type ExchangeAuthorizationCodeInput = {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource: string;
  issuer: OAuthIssuerBinding;
  now?: Date;
};

export async function issueAuthorizationCode(
  tx: OAuthDb,
  input: IssueAuthorizationCodeInput,
): Promise<OAuthStoreResult<{ code: string; expiresAt: Date }>> {
  if (!CODE_CHALLENGE_PATTERN.test(input.codeChallenge)) {
    return storeError('invalid_request');
  }

  const server = fromPrismaMcpServer(input.connection.server);
  const parsedPolicy = parseStoredConnectionPolicy(
    input.connection.policy,
    server,
  );
  if (!parsedPolicy.ok)
    return storeError('invalid_policy', parsedPolicy.issues);
  if (
    !sameScopeSet(
      input.grantedScopes,
      grantedScopes(parsedPolicy.value, server),
    )
  ) {
    return storeError('invalid_scope');
  }

  const now = input.now ?? new Date();
  if (
    input.connection.status !== AgentConnectionStatus.ACTIVE ||
    isConnectionEffectivelyExpired(input.connection, now)
  ) {
    return storeError('failed_precondition');
  }

  const credential = mintCredential('authorization_code');
  const expiresAt = new Date(now.getTime() + AUTHORIZATION_CODE_TTL_MS);
  await tx.oAuthAuthorizationCode.create({
    data: {
      codeHash: credential.hash,
      oauthClientId: input.connection.oauthClientId,
      agentConnectionId: input.connection.id,
      userId: input.connection.userId,
      brand: input.connection.brand,
      server: input.connection.server,
      issuerUrl: input.connection.issuerUrl,
      redirectUri: input.connection.redirectUri,
      verified: input.connection.verified,
      metadataDocumentHost: input.connection.metadataDocumentHost,
      resource: input.connection.resourceUrl,
      codeChallenge: input.codeChallenge,
      approvedPolicy: parsedPolicy.value,
      connectionRevision: input.connection.revision,
      grantedScopes: [...input.grantedScopes],
      expiresAt,
    },
  });
  return storeOk({ code: credential.value, expiresAt });
}

export async function exchangeAuthorizationCode(
  input: ExchangeAuthorizationCodeInput,
): Promise<OAuthStoreResult<TokenExchangeResult>> {
  if (credentialKindOf(input.code) !== 'authorization_code') {
    return storeError('invalid_grant');
  }
  if (!CODE_VERIFIER_PATTERN.test(input.codeVerifier)) {
    return storeError('invalid_request');
  }

  const now = input.now ?? new Date();
  const codeHash = hashCredential(input.code);
  return prisma.$transaction(async (tx) => {
    const locatedCode = await tx.oAuthAuthorizationCode.findUnique({
      where: { codeHash },
    });
    if (!locatedCode) return storeError('invalid_grant');

    const connection = await lockAndLoadAgentConnection(
      tx,
      locatedCode.agentConnectionId,
    );
    if (!connection) return storeError('invalid_grant');

    // The first read only locates the connection to lock. Re-read the code
    // after taking that lock before consuming or trusting any of its fields.
    const code = await tx.oAuthAuthorizationCode.findUnique({
      where: { id: locatedCode.id },
    });
    if (!code || code.codeHash !== codeHash) {
      return storeError('invalid_grant');
    }

    const consumed = await tx.oAuthAuthorizationCode.updateMany({
      where: {
        id: code.id,
        status: OAuthAuthorizationCodeStatus.ACTIVE,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        status: OAuthAuthorizationCodeStatus.CONSUMED,
        consumedAt: now,
      },
    });
    if (consumed.count !== 1) return storeError('invalid_grant');

    if (code.resource !== input.resource) {
      await tx.oAuthAuthorizationCode.update({
        where: { id: code.id },
        data: { status: OAuthAuthorizationCodeStatus.REVOKED },
      });
      return storeError('invalid_target');
    }

    let failure: 'invalid_grant' | null = null;
    if (
      connection.oauthClient.clientId !== input.clientId ||
      // The client kill switch also stops codes it was already issued.
      !connection.oauthClient.isEnabled ||
      code.oauthClientId !== connection.oauthClientId ||
      code.userId !== connection.userId ||
      code.redirectUri !== input.redirectUri ||
      code.brand !== input.issuer.brand ||
      code.issuerUrl !== input.issuer.issuerUrl ||
      connection.brand !== input.issuer.brand ||
      connection.issuerUrl !== input.issuer.issuerUrl ||
      code.brand !== connection.brand ||
      code.server !== connection.server ||
      code.resource !== connection.resourceUrl ||
      code.issuerUrl !== connection.issuerUrl ||
      code.redirectUri !== connection.redirectUri ||
      code.verified !== connection.verified ||
      code.metadataDocumentHost !== connection.metadataDocumentHost ||
      connection.status !== AgentConnectionStatus.ACTIVE ||
      isConnectionEffectivelyExpired(connection, now) ||
      connection.revision !== code.connectionRevision
    ) {
      failure = 'invalid_grant';
    }

    const server = fromPrismaMcpServer(connection.server);
    const parsedPolicy = parseStoredConnectionPolicy(connection.policy, server);
    if (!parsedPolicy.ok) failure = 'invalid_grant';

    const actualChallenge = createHash('sha256')
      .update(input.codeVerifier, 'ascii')
      .digest('base64url');
    const expectedChallengeBuffer = Buffer.from(code.codeChallenge, 'ascii');
    const actualChallengeBuffer = Buffer.from(actualChallenge, 'ascii');
    const validPkce =
      expectedChallengeBuffer.length === actualChallengeBuffer.length &&
      timingSafeEqual(expectedChallengeBuffer, actualChallengeBuffer);
    if (!validPkce) failure = 'invalid_grant';

    if (failure !== null) {
      await tx.oAuthAuthorizationCode.update({
        where: { id: code.id },
        data: { status: OAuthAuthorizationCodeStatus.REVOKED },
      });
      return storeError(failure);
    }

    if (!parsedPolicy.ok) return storeError('invalid_grant');
    const issued = await issueTokenFamily(tx, { connection, now });
    return storeOk({
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      scope: grantedScopeString(parsedPolicy.value, server),
      connectionExternalId: connection.externalId,
      familyId: issued.familyId,
    });
  });
}
