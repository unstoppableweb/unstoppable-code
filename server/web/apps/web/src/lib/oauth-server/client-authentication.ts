import { decodeJwt, jwtVerify } from 'jose';
import { OAuthClientKind } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type { OAuthServerIdentity } from './issuer';
import { oauthJson } from './oauth-http';
import {
  confidentialClientFor,
  confidentialClientKeySet,
  type ClientKeySet,
  type ConfidentialCimdClient,
} from './confidential-clients';

const CLIENT_ID_MAX_LENGTH = 2048;
const CLIENT_ASSERTION_MAX_LENGTH = 8192;
const CLIENT_ASSERTION_TYPE =
  'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const AUTH_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*$/;

export type OAuthClientAuthenticationResult =
  | { ok: true; params: ReadonlyMap<string, string> }
  | { ok: false; response: Response };

type ClientAuthenticationDependencies = {
  keySetFor?: (entry: ConfidentialCimdClient) => ClientKeySet;
  now?: () => Date;
};

type StoredAuthMethod =
  | { kind: 'missing' }
  | { kind: 'value'; value: string }
  | { kind: 'invalid' };

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function storedAuthMethod(metadata: unknown): StoredAuthMethod {
  if (!isRecord(metadata)) return { kind: 'missing' };
  if (!Object.hasOwn(metadata, 'token_endpoint_auth_method')) {
    return { kind: 'missing' };
  }
  const method = metadata.token_endpoint_auth_method;
  return typeof method === 'string'
    ? { kind: 'value', value: method }
    : { kind: 'invalid' };
}

/**
 * Whether a confidential client's stored method list also accepts `none`, or
 * null when the list is malformed. The parser stores only these two methods.
 */
function confidentialAlsoAcceptsNone(metadata: unknown): boolean | null {
  if (
    !isRecord(metadata) ||
    !Object.hasOwn(metadata, 'token_endpoint_auth_methods_supported')
  ) {
    return false;
  }
  const supported = metadata.token_endpoint_auth_methods_supported;
  if (
    !Array.isArray(supported) ||
    !supported.every(
      (method: unknown) => method === 'none' || method === 'private_key_jwt',
    )
  ) {
    return null;
  }
  return supported.includes('none');
}

function invalidClientResponse(headers: Record<string, string> = {}): Response {
  return oauthJson({ error: 'invalid_client' }, 401, headers);
}

function unauthorizedHeaderResponse(request: Request): Response | null {
  const authorization = request.headers.get('authorization');
  if (authorization === null) return null;

  const scheme = authorization.trim().split(/\s+/)[0] ?? '';
  const challenge = AUTH_SCHEME_PATTERN.test(scheme) ? scheme : 'Basic';
  return invalidClientResponse({
    'WWW-Authenticate': `${challenge} realm="oauth"`,
  });
}

function unchanged(
  params: ReadonlyMap<string, string>,
): OAuthClientAuthenticationResult {
  return { ok: true, params };
}

function lookupClientId(params: ReadonlyMap<string, string>): string | null {
  if (params.has('client_id')) {
    const clientId = params.get('client_id');
    if (
      clientId === undefined ||
      clientId.length === 0 ||
      clientId.length > CLIENT_ID_MAX_LENGTH
    ) {
      return null;
    }
    return clientId;
  }

  const assertion = params.get('client_assertion');
  if (
    assertion === undefined ||
    assertion.length > CLIENT_ASSERTION_MAX_LENGTH
  ) {
    return null;
  }

  try {
    const issuer = decodeJwt(assertion).iss;
    return typeof issuer === 'string' &&
      issuer.length > 0 &&
      issuer.length <= CLIENT_ID_MAX_LENGTH
      ? issuer
      : null;
  } catch {
    return null;
  }
}

function publicClientResult(
  params: ReadonlyMap<string, string>,
): OAuthClientAuthenticationResult {
  return params.has('client_assertion') || params.has('client_assertion_type')
    ? { ok: false, response: invalidClientResponse() }
    : unchanged(params);
}

function isValidPrivateAssertionClaims(
  payload: {
    exp?: number;
    iss?: string | string[];
    jti?: string;
    sub?: string;
  },
  clientId: string,
  now: Date,
): boolean {
  return (
    payload.iss === clientId &&
    payload.sub === clientId &&
    typeof payload.jti === 'string' &&
    payload.jti.length > 0 &&
    payload.jti.length <= 256 &&
    typeof payload.exp === 'number' &&
    Number.isFinite(payload.exp) &&
    payload.exp - Math.floor(now.getTime() / 1000) <= 300
  );
}

async function verifyPrivateAssertion(
  assertion: string,
  clientId: string,
  entry: ConfidentialCimdClient,
  identity: OAuthServerIdentity,
  dependencies: ClientAuthenticationDependencies,
): Promise<string | null> {
  try {
    const now = dependencies.now?.() ?? new Date();
    const keySet =
      dependencies.keySetFor === undefined
        ? confidentialClientKeySet(entry)
        : dependencies.keySetFor(entry);
    const { payload } = await jwtVerify(assertion, keySet, {
      algorithms: [...entry.algorithms],
      issuer: clientId,
      subject: clientId,
      audience: [
        identity.issuer.issuerUrl,
        `${identity.issuer.issuerUrl}/token`,
        `${identity.issuer.issuerUrl}/revoke`,
      ],
      clockTolerance: 30,
      currentDate: now,
    });
    const verifiedIssuer = payload.iss;
    if (
      typeof verifiedIssuer !== 'string' ||
      !isValidPrivateAssertionClaims(payload, clientId, now)
    ) {
      return null;
    }
    // No replay store: authorization codes and refresh tokens are already single-use.
    return verifiedIssuer;
  } catch {
    return null;
  }
}

export async function authenticateOAuthClient(
  request: Request,
  params: ReadonlyMap<string, string>,
  identity: OAuthServerIdentity,
  deps?: ClientAuthenticationDependencies,
): Promise<OAuthClientAuthenticationResult> {
  const authorizationResponse = unauthorizedHeaderResponse(request);
  if (authorizationResponse !== null) {
    return { ok: false, response: authorizationResponse };
  }
  if (params.has('client_secret')) {
    return { ok: false, response: invalidClientResponse() };
  }

  const clientId = lookupClientId(params);
  if (clientId === null) return unchanged(params);

  const client = await prisma.oAuthClient.findUnique({
    where: { clientId },
    select: { kind: true, metadata: true },
  });
  if (client === null || client.kind === OAuthClientKind.PRE_REGISTERED) {
    return publicClientResult(params);
  }
  if (client.kind !== OAuthClientKind.CIMD) {
    return { ok: false, response: invalidClientResponse() };
  }

  const authMethod = storedAuthMethod(client.metadata);
  if (authMethod.kind === 'missing') return publicClientResult(params);
  if (authMethod.kind === 'invalid') {
    return { ok: false, response: invalidClientResponse() };
  }
  if (authMethod.value === 'none') return publicClientResult(params);
  if (authMethod.value !== 'private_key_jwt') {
    return { ok: false, response: invalidClientResponse() };
  }
  const alsoAcceptsNone = confidentialAlsoAcceptsNone(client.metadata);
  if (alsoAcceptsNone === null) {
    return { ok: false, response: invalidClientResponse() };
  }
  // Any assertion parameter is verified below; a bad one never falls back.
  if (
    alsoAcceptsNone &&
    !params.has('client_assertion') &&
    !params.has('client_assertion_type')
  ) {
    return unchanged(params);
  }

  const assertion = params.get('client_assertion');
  if (
    params.get('client_assertion_type') !== CLIENT_ASSERTION_TYPE ||
    assertion === undefined ||
    assertion.length > CLIENT_ASSERTION_MAX_LENGTH
  ) {
    return { ok: false, response: invalidClientResponse() };
  }

  const entry = confidentialClientFor(clientId);
  if (entry === null) {
    return { ok: false, response: invalidClientResponse() };
  }

  const verifiedIssuer = await verifyPrivateAssertion(
    assertion,
    clientId,
    entry,
    identity,
    deps ?? {},
  );
  if (verifiedIssuer === null) {
    return { ok: false, response: invalidClientResponse() };
  }

  const authenticatedParams = new Map(params);
  authenticatedParams.set('client_id', verifiedIssuer);
  return { ok: true, params: authenticatedParams };
}
