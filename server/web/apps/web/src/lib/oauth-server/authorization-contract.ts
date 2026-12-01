import {
  externalAgentAccessDecisionSchema,
  type ExternalAgentAccessDecision,
} from '@canopy/protocol/external-agents';
import type { ResolvedOAuthClient } from './client-resolution-contract';
import type { HostedMcpServer } from './contract';
import type { OAuthServerIdentity } from './issuer';
import type { AuthorizationTrust } from './redirect-uris';

/**
 * Shared vocabulary for the browser authorization step: the authorize
 * endpoint, the consent page and its approval. Normative sources:
 * contracts/connections-and-tokens.md (OAuth authorization and client rules,
 * T1) and 04-oauth-and-access-control.md (connect flow, consent screen).
 */

/** An authorize request whose client, callback and parameters all checked out. */
export type ValidatedAuthorizationRequest = {
  identity: OAuthServerIdentity;
  server: HostedMcpServer;
  /** Exactly `identity.resources[server]`. */
  resource: string;
  client: ResolvedOAuthClient;
  /** The exact approved callback (loopback port variance already applied). */
  redirectUri: string;
  trust: AuthorizationTrust;
  codeChallenge: string;
  state: string | null;
  /**
   * The scopes the client asked for, all grantable on this server. Consent
   * starts from them; the person still chooses the grant.
   */
  requestedScopes: readonly string[];
};

/** Why the person sees an error page instead of a redirect (RFC 6749 §4.1.2.1). */
export type AuthorizationPageError =
  | 'invalid_client'
  | 'invalid_redirect_uri'
  | 'invalid_request';

export type AuthorizationRequestOutcome =
  | { ok: true; request: ValidatedAuthorizationRequest }
  /** Delivered to the validated callback with `error`, `state` and `iss`. */
  | { ok: false; delivery: 'redirect'; location: string }
  /** The client or callback could not be trusted: never redirect. */
  | { ok: false; delivery: 'page'; reason: AuthorizationPageError }
  /** The pre-authentication budget refused the request. */
  | { ok: false; delivery: 'unavailable'; retryAfterSeconds: number };

/**
 * What the person chose on the consent page. The server turns it into a
 * `ConnectionPolicy` on the server baseline and validates it against the
 * full catalog (including the 80-tool ceiling) before anything is stored.
 * The wire shape is shared with the External agents pages.
 */
export const consentDecisionSchema = externalAgentAccessDecisionSchema;

export type ConsentDecision = ExternalAgentAccessDecision;

/**
 * Implemented in `authorization-request.ts`:
 *   validateAuthorizationRequest(params: URLSearchParams, identity,
 *     context: { sourceDigest: string; deadline: Date; signal?: AbortSignal })
 *     → Promise<AuthorizationRequestOutcome>
 *   authorizationRequestContext(headers: Headers, now?: Date)
 *     → { sourceDigest: string; deadline: Date }  (10-second deadline)
 *
 * Implemented in `consent-envelope.ts`:
 *   consentSnapshotFor(request, { query, userExternalId, sessionHash, now })
 *     → ConsentSnapshot
 *   sealConsentSnapshot(snapshot) → string
 *   openConsentSnapshot(token, now) → ConsentSnapshot | null
 *   sameAuthorization(snapshot, request) → boolean
 *
 * Implemented in `consent-approval.ts`:
 *   approveAuthorization({ user: { id, externalId }, request, decision, remoteControlEnabled, now? })
 *     → Promise<{ ok: true; location: string } | { ok: false; error: 'invalid_policy' | 'conflict' }>
 *   denyAuthorizationLocation(request) → string  (error=access_denied, state, iss)
 */

/**
 * What the consent page rendered, sealed with the server signing secrets and
 * bound to the signed-in user and session. The approval action re-validates
 * the request from `query` (never from form fields) and requires the result
 * to match these fields; any difference sends the person back to consent.
 */
export type ConsentSnapshot = {
  version: 1;
  /** The canonical authorize query string the page validated. */
  query: string;
  userExternalId: string;
  /** SHA-256 of the session token the page was rendered for. */
  sessionHash: string;
  issuedAt: number;
  clientId: string;
  displayName: string;
  redirectUri: string;
  resource: string;
  codeChallenge: string;
  state: string | null;
  verified: boolean;
  metadataDocumentHost: string | null;
};

/** How long a rendered consent stays approvable. */
export const CONSENT_SNAPSHOT_TTL_MS = 10 * 60 * 1000;
