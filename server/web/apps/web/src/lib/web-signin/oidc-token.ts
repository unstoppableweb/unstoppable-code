import type { GenericOAuthConfig } from 'better-auth/plugins';
import type { OAuth2Tokens } from 'better-auth/oauth2';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { expectedOidcTransactionNonce } from './oidc-transaction';

export const OIDC_TOKEN_EXCHANGE_ERROR = 'OIDC_TOKEN_EXCHANGE_FAILED';

type OidcTokenExchange = NonNullable<GenericOAuthConfig['getToken']>;
type VerifyToken = (
  token: string,
  jwksUrl: string,
  options: { audience: string; issuer: string },
) => Promise<{
  payload: Record<string, unknown>;
  protectedHeader: { alg?: unknown };
}>;

// Better Auth copies the token object between the exchange and UserInfo, and
// spreads keep enumerable symbol keys. Only this module holds the symbol, and
// serialization never emits it.
const VERIFIED_SUBJECT = Symbol('canopy.verifiedOidcSubject');
const CLOCK_TOLERANCE_SECONDS = 60;

/** Which step rejected the exchange; logged instead of the error message. */
type OidcTokenCheck =
  | 'exchange'
  | 'id_token_missing'
  | 'id_token_verification'
  | 'algorithm'
  | 'issuer'
  | 'subject'
  | 'nonce'
  | 'audience'
  | 'authorized_party'
  | 'timestamps';

class OidcTokenCheckError extends Error {
  constructor(
    readonly check: OidcTokenCheck,
    message: string,
  ) {
    super(message);
  }
}

function requiredClaim(value: unknown, name: 'sub' | 'nonce'): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value !== value.trim()
  ) {
    throw new OidcTokenCheckError(
      name === 'sub' ? 'subject' : 'nonce',
      `OIDC ID token ${name} claim is invalid`,
    );
  }
  return value;
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function validateAudience(
  audience: unknown,
  authorizedParty: unknown,
  clientId: string,
): void {
  let audiences: string[] = [];
  if (typeof audience === 'string') {
    audiences = [audience];
  } else if (
    Array.isArray(audience) &&
    audience.every((entry) => typeof entry === 'string')
  ) {
    audiences = audience;
  }
  if (!audiences.includes(clientId)) {
    throw new OidcTokenCheckError(
      'audience',
      'OIDC ID token audience is invalid',
    );
  }
  if (
    (authorizedParty !== undefined && authorizedParty !== clientId) ||
    (audiences.length > 1 && authorizedParty !== clientId)
  ) {
    throw new OidcTokenCheckError(
      'authorized_party',
      'OIDC ID token authorized party is invalid',
    );
  }
}

function validateTimestamps(
  issuedAt: unknown,
  expiresAt: unknown,
  nowMs: number,
): void {
  if (!isInteger(issuedAt) || !isInteger(expiresAt)) {
    throw new OidcTokenCheckError(
      'timestamps',
      'OIDC ID token timestamps are required',
    );
  }
  const nowSeconds = Math.floor(nowMs / 1_000);
  if (
    issuedAt > nowSeconds + CLOCK_TOLERANCE_SECONDS ||
    expiresAt <= nowSeconds - CLOCK_TOLERANCE_SECONDS ||
    expiresAt <= issuedAt
  ) {
    throw new OidcTokenCheckError(
      'timestamps',
      'OIDC ID token timestamps are invalid',
    );
  }
}

export function verifiedOidcSubject(tokens: OAuth2Tokens): string | null {
  const subject: unknown = Reflect.get(tokens, VERIFIED_SUBJECT);
  return typeof subject === 'string' ? subject : null;
}

export function createOidcTokenExchange(options: {
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  issuer: string;
  jwksUrl: string;
  now?: () => number;
  verifyToken?: VerifyToken;
}): OidcTokenExchange {
  return async ({ code, codeVerifier, redirectURI }) => {
    // Failures before the ID token check (nonce lookup, code exchange) and
    // inside the signature verification carry no check of their own.
    let stage: OidcTokenCheck = 'exchange';
    try {
      const expectedNonce = await expectedOidcTransactionNonce();
      const { validateAuthorizationCode } = await import('better-auth');
      const tokens = await validateAuthorizationCode({
        code,
        codeVerifier,
        redirectURI,
        options: {
          clientId: options.clientId,
          clientSecret: options.clientSecret,
        },
        tokenEndpoint: options.tokenUrl,
        authentication: 'basic',
      });
      if (!tokens.idToken) {
        throw new OidcTokenCheckError(
          'id_token_missing',
          'OIDC token response omitted id_token',
        );
      }

      const verifyToken =
        options.verifyToken ??
        (await import('better-auth/oauth2')).validateToken;
      stage = 'id_token_verification';
      const { payload, protectedHeader } = await verifyToken(
        tokens.idToken,
        options.jwksUrl,
        {
          audience: options.clientId,
          issuer: options.issuer,
        },
      );
      if (protectedHeader.alg !== 'EdDSA') {
        throw new OidcTokenCheckError(
          'algorithm',
          'OIDC ID token signing algorithm is invalid',
        );
      }
      if (payload.iss !== options.issuer) {
        throw new OidcTokenCheckError(
          'issuer',
          'OIDC ID token issuer is invalid',
        );
      }
      const subject = requiredClaim(payload.sub, 'sub');
      const nonce = requiredClaim(payload.nonce, 'nonce');
      validateAudience(payload.aud, payload.azp, options.clientId);
      validateTimestamps(payload.iat, payload.exp, (options.now ?? Date.now)());
      if (nonce !== expectedNonce) {
        throw new OidcTokenCheckError(
          'nonce',
          'OIDC ID token nonce is invalid',
        );
      }
      const sanitizedRaw = tokens.raw ? { ...tokens.raw } : undefined;
      if (sanitizedRaw) {
        delete sanitizedRaw.refresh_token;
        delete sanitizedRaw.refresh_token_expires_in;
      }
      const sanitizedTokens: OAuth2Tokens = {
        ...tokens,
        refreshToken: undefined,
        refreshTokenExpiresAt: undefined,
        raw: sanitizedRaw,
      };
      Object.defineProperty(sanitizedTokens, VERIFIED_SUBJECT, {
        value: subject,
        enumerable: true,
      });
      return sanitizedTokens;
    } catch (error) {
      // Better Auth logs anything thrown by getToken. Discard the provider's
      // parsed response so error_description and other untrusted fields never
      // cross that logging boundary; only the failed check and the message-free
      // error fields are logged.
      loggerFor('web-signin/oidc').warn('web_signin.oidc_token_rejected', {
        check: error instanceof OidcTokenCheckError ? error.check : stage,
        ...safeErrorMeta(error),
      });
      throw new Error(OIDC_TOKEN_EXCHANGE_ERROR);
    }
  };
}
