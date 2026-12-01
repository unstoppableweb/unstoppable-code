import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSigningSecrets } from '@/lib/two-factor-session';
import {
  CONSENT_SNAPSHOT_TTL_MS,
  type ConsentSnapshot,
  type ValidatedAuthorizationRequest,
} from './authorization-contract';

const CONSENT_DOMAIN = 'canopy-mcp-consent\0';
// Covers the largest request the HTTP layer accepts (a 16 KiB request line
// plus the snapshot's decoded copies of its fields); seal and open share it.
const MAX_TOKEN_LENGTH = 64 * 1024;
const FUTURE_CLOCK_SKEW_MS = 60 * 1000;
const SNAPSHOT_KEYS = [
  'version',
  'query',
  'userExternalId',
  'sessionHash',
  'issuedAt',
  'clientId',
  'displayName',
  'redirectUri',
  'resource',
  'codeChallenge',
  'state',
  'verified',
  'metadataDocumentHost',
] as const;

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${CONSENT_DOMAIN}${payload}`, 'utf8')
    .digest('base64url');
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isConsentSnapshot(value: unknown): value is ConsentSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (
    keys.length !== SNAPSHOT_KEYS.length ||
    !SNAPSHOT_KEYS.every((key) => Object.hasOwn(value, key))
  ) {
    return false;
  }

  return (
    'version' in value &&
    value.version === 1 &&
    'query' in value &&
    typeof value.query === 'string' &&
    'userExternalId' in value &&
    typeof value.userExternalId === 'string' &&
    value.userExternalId.length > 0 &&
    'sessionHash' in value &&
    typeof value.sessionHash === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(value.sessionHash) &&
    'issuedAt' in value &&
    typeof value.issuedAt === 'number' &&
    Number.isSafeInteger(value.issuedAt) &&
    'clientId' in value &&
    typeof value.clientId === 'string' &&
    value.clientId.length > 0 &&
    'displayName' in value &&
    typeof value.displayName === 'string' &&
    'redirectUri' in value &&
    typeof value.redirectUri === 'string' &&
    'resource' in value &&
    typeof value.resource === 'string' &&
    'codeChallenge' in value &&
    typeof value.codeChallenge === 'string' &&
    'state' in value &&
    isStringOrNull(value.state) &&
    'verified' in value &&
    typeof value.verified === 'boolean' &&
    'metadataDocumentHost' in value &&
    isStringOrNull(value.metadataDocumentHost)
  );
}

export function consentSnapshotFor(
  request: ValidatedAuthorizationRequest,
  binding: {
    query: string;
    userExternalId: string;
    sessionHash: string;
    now: Date;
  },
): ConsentSnapshot {
  return {
    version: 1,
    query: binding.query,
    userExternalId: binding.userExternalId,
    sessionHash: binding.sessionHash,
    issuedAt: binding.now.getTime(),
    clientId: request.client.clientId,
    displayName: request.client.displayName,
    redirectUri: request.redirectUri,
    resource: request.resource,
    codeChallenge: request.codeChallenge,
    state: request.state,
    verified: request.trust.verified,
    metadataDocumentHost: request.trust.metadataDocumentHost,
  };
}

export function sealConsentSnapshot(snapshot: ConsentSnapshot): string {
  const signingSecret = getSigningSecrets()[0];
  if (!signingSecret) {
    throw new Error(
      'BETTER_AUTH_SECRET or BETTER_AUTH_SECRETS must be configured to sign OAuth consent snapshots',
    );
  }

  const encodedPayload = Buffer.from(JSON.stringify(snapshot), 'utf8').toString(
    'base64url',
  );
  const token = `${encodedPayload}.${sign(encodedPayload, signingSecret)}`;
  if (token.length > MAX_TOKEN_LENGTH) {
    throw new Error('OAuth consent snapshot exceeds the sealed token limit');
  }
  return token;
}

export function openConsentSnapshot(
  token: string,
  now: Date,
): ConsentSnapshot | null {
  try {
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > MAX_TOKEN_LENGTH ||
      !Number.isFinite(now.getTime())
    ) {
      return null;
    }

    const parts = token.split('.');
    const encodedPayload = parts[0];
    const signature = parts[1];
    if (
      parts.length !== 2 ||
      encodedPayload === undefined ||
      signature === undefined ||
      !/^[A-Za-z0-9_-]+$/.test(encodedPayload) ||
      !/^[A-Za-z0-9_-]{43}$/.test(signature)
    ) {
      return null;
    }

    const secrets = getSigningSecrets();
    if (
      secrets.length === 0 ||
      !secrets.some((secret) =>
        constantTimeEqual(signature, sign(encodedPayload, secret)),
      )
    ) {
      return null;
    }

    const json = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    if (Buffer.from(json, 'utf8').toString('base64url') !== encodedPayload) {
      return null;
    }
    const parsed: unknown = JSON.parse(json);
    if (!isConsentSnapshot(parsed)) return null;

    const age = now.getTime() - parsed.issuedAt;
    if (age < -FUTURE_CLOCK_SKEW_MS || age > CONSENT_SNAPSHOT_TTL_MS) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function sameAuthorization(
  snapshot: ConsentSnapshot,
  request: ValidatedAuthorizationRequest,
): boolean {
  return (
    snapshot.clientId === request.client.clientId &&
    snapshot.displayName === request.client.displayName &&
    snapshot.redirectUri === request.redirectUri &&
    snapshot.resource === request.resource &&
    snapshot.codeChallenge === request.codeChallenge &&
    snapshot.state === request.state &&
    snapshot.verified === request.trust.verified &&
    snapshot.metadataDocumentHost === request.trust.metadataDocumentHost
  );
}
