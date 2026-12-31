import {
  externalAgentAccessDecisionSchema,
  type ExternalAgentAccessDecision,
} from '@canopy/protocol/external-agents';
import type { ResolvedOAuthClient } from './client-resolution-contract';
import type { HostedMcpServer } from './contract';
import type { OAuthServerIdentity } from './issuer';
import type { AuthorizationTrust } from './redirect-uris';

export type ValidatedAuthorizationRequest = {
  identity: OAuthServerIdentity;
  server: HostedMcpServer;
  resource: string;
  client: ResolvedOAuthClient;
  redirectUri: string;
  trust: AuthorizationTrust;
  codeChallenge: string;
  state: string | null;
  requestedScopes: readonly string[];
};

export type AuthorizationPageError =
  | 'invalid_client'
  | 'invalid_redirect_uri'
  | 'invalid_request';

export type AuthorizationRequestOutcome =
  | { ok: true; request: ValidatedAuthorizationRequest }
  | { ok: false; delivery: 'redirect'; location: string }
  | { ok: false; delivery: 'page'; reason: AuthorizationPageError }
  | { ok: false; delivery: 'unavailable'; retryAfterSeconds: number };

export const consentDecisionSchema = externalAgentAccessDecisionSchema;

export type ConsentDecision = ExternalAgentAccessDecision;

export type ConsentSnapshot = {
  version: 1;
  query: string;
  userExternalId: string;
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

export const CONSENT_SNAPSHOT_TTL_MS = 10 * 60 * 1000;
