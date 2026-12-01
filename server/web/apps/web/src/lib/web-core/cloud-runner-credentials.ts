// ---------------------------------------------------------------------------
// Cloud runner credentials and pipeline relay tokens (CAN-6170, plan CP-20).
//
// A cloud runner holds no web core principal and calls no web core
// operation (ADR 15, ADR 31). What it holds is one credential per
// incarnation: a pipeline relay token for one lease epoch of its delegation,
// issued when the supervisor provisions it (CP-19) and revoked when that
// epoch ends, in the transaction that releases or supersedes it
// (`run-records.ts`). The relay checks the token's signature; the web core
// checks, each time a runner attaches, that its credential is the current
// epoch's and not revoked. Only the token's hash is stored.
//
// The web core reaches the relay with its own short-lived core token for
// the delegation and the epoch it accepts. See
// docs/planning/2026-11-10-can-6170-web-core-runner-client/README.md.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  PIPELINE_RELAY_CORE_PATH,
  PIPELINE_RELAY_CORE_TOKEN_TTL_MS,
  PIPELINE_RELAY_RUNNER_PATH,
  PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS,
  canonicalPipelineRelayClaims,
  pipelineRelaySubprotocols,
  type PipelineRelayTokenClaims,
} from '@canopy/protocol/pipeline-relay';
import { deriveRunnerSessionKey } from './cloud-runner-session';
import {
  getWebCoreRunnerCredential,
  issueWebCoreRunnerCredential,
  type WebCoreLeaseFence,
  type WebCoreRunnerCredentialIssue,
  type WebCoreRunnerCredentialRecord,
} from './run-records';

/** Shortest accepted HMAC secret, in characters, as the relay requires. */
export const PIPELINE_RELAY_TOKEN_SECRET_MIN_LENGTH = 32;

export interface PipelineRelayConfig {
  /** Base `wss://` URL of the pipeline relay. */
  readonly relayUrl: string;
  /** HMAC-SHA256 key shared with the relay; never the device relay's. */
  readonly secret: string;
  /**
   * The web core's own secret for runner session keys (ADR 31); the relay
   * never has it.
   */
  readonly sessionSecret: string;
}

type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function normalizeRelayUrl(raw: string | undefined): string | null {
  const value = raw?.trim() ?? '';
  if (value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const secure = url.protocol === 'wss:';
  const loopback = url.protocol === 'ws:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return value.replace(/\/+$/, '');
}

/**
 * The pipeline relay's configuration, or null when it is not configured:
 * cloud runs then cannot provision a runner, and nothing else changes.
 */
export function readPipelineRelayConfig(
  env: RuntimeEnvironment = process.env,
): PipelineRelayConfig | null {
  const relayUrl = normalizeRelayUrl(env.PIPELINE_RELAY_URL);
  // Trimmed exactly like the relay's side.
  const secret = env.PIPELINE_RELAY_TOKEN_SECRET?.trim() ?? '';
  const sessionSecret = env.PIPELINE_RUNNER_SESSION_SECRET?.trim() ?? '';
  const deviceSecret = env.DEVICE_RELAY_TOKEN_SECRET?.trim();
  if (
    relayUrl === null ||
    secret.length < PIPELINE_RELAY_TOKEN_SECRET_MIN_LENGTH ||
    sessionSecret.length < PIPELINE_RELAY_TOKEN_SECRET_MIN_LENGTH ||
    secret === deviceSecret ||
    sessionSecret === deviceSecret ||
    // The relay holds the token secret; it must never derive session keys.
    sessionSecret === secret
  )
    return null;
  return { relayUrl, secret, sessionSecret };
}

/**
 * Signs relay token claims as
 * `base64url(JSON(claims)) + '.' + base64url(HMAC-SHA256(secret, firstPart))`,
 * byte-compatible with the relay's reference codec
 * (`apps/device-relay/src/pipeline/token.ts`).
 */
export function signPipelineRelayToken(
  claims: PipelineRelayTokenClaims,
  secret: string,
): string {
  const encodedClaims = Buffer.from(
    JSON.stringify(canonicalPipelineRelayClaims(claims)),
    'utf8',
  ).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(encodedClaims)
    .digest('base64url');
  return `${encodedClaims}.${signature}`;
}

function tokenSha256(token: string): string {
  return `sha256:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

/** Where runner credentials are recorded; Postgres outside tests. */
export interface RunnerCredentialStore {
  issue(
    fence: WebCoreLeaseFence,
    issue: WebCoreRunnerCredentialIssue,
    now: Date,
  ): Promise<void>;
  get(credentialId: string): Promise<WebCoreRunnerCredentialRecord | null>;
}

export const WEB_CORE_RUNNER_CREDENTIAL_STORE: RunnerCredentialStore = {
  issue: issueWebCoreRunnerCredential,
  get: getWebCoreRunnerCredential,
};

/** What the supervisor hands one runner incarnation at provisioning. */
export interface IssuedRunnerCredential {
  readonly credentialId: string;
  /** The token the runner presents to the relay; shown only here. */
  readonly token: string;
  /**
   * The incarnation's end-to-end session key, base64url, for its bootstrap
   * only: the relay never sees it, and the web core derives it again.
   */
  readonly sessionKey: string;
  /** The relay URL the runner dials, with its path. */
  readonly relayUrl: string;
  readonly expiresAt: string;
}

export interface IssueRunnerCredentialInput {
  readonly fence: WebCoreLeaseFence;
  readonly config: PipelineRelayConfig;
  /**
   * When the incarnation's sandbox session ends at the latest; capped at
   * `PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS` from now.
   */
  readonly expiresAt?: Date;
  readonly store?: RunnerCredentialStore;
  readonly now?: Date;
}

/**
 * Issues the credential for one runner incarnation: the epoch's lease must
 * be current and unreleased, and the epoch ends it. Issuing again for the
 * same epoch revokes the earlier one.
 */
export async function issueRunnerCredential(
  input: IssueRunnerCredentialInput,
): Promise<IssuedRunnerCredential> {
  const now = input.now ?? new Date();
  const store = input.store ?? WEB_CORE_RUNNER_CREDENTIAL_STORE;
  const latest = now.getTime() + PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS;
  const expiresAt = new Date(
    Math.min(input.expiresAt?.getTime() ?? latest, latest),
  );
  const credentialId = randomUUID();
  const token = signPipelineRelayToken(
    {
      v: 1,
      role: 'runner',
      delegationId: input.fence.delegationId,
      leaseEpoch: input.fence.leaseEpoch,
      credentialId,
      expiresAt: expiresAt.getTime(),
    },
    input.config.secret,
  );
  await store.issue(
    input.fence,
    { credentialId, tokenSha256: tokenSha256(token), expiresAt },
    now,
  );
  return {
    credentialId,
    token,
    sessionKey: deriveRunnerSessionKey(
      input.config.sessionSecret,
      credentialId,
    ).toString('base64url'),
    relayUrl: `${input.config.relayUrl}${PIPELINE_RELAY_RUNNER_PATH}`,
    expiresAt: expiresAt.toISOString(),
  };
}

/** Why the web core refused a runner the relay attached. */
export type RunnerAttachmentRefusal =
  | 'unknown'
  | 'other_delegation'
  | 'stale_epoch'
  | 'revoked'
  | 'expired';

export type RunnerAttachmentVerdict =
  | { readonly ok: true; readonly fence: WebCoreLeaseFence }
  | { readonly ok: false; readonly reason: RunnerAttachmentRefusal };

/**
 * Checks the runner the relay attached to a core leg: its credential must
 * belong to this delegation and to the epoch the core accepts, which must
 * still be the delegation's current, unreleased epoch, and must be neither
 * revoked nor expired. The relay checked its signature; this checks the
 * record behind it, so a revoked credential never reaches a call.
 */
export async function verifyRunnerAttachment(input: {
  readonly fence: WebCoreLeaseFence;
  readonly attached: {
    readonly credentialId: string;
    readonly leaseEpoch: number;
  };
  readonly store?: RunnerCredentialStore;
  readonly now?: Date;
}): Promise<RunnerAttachmentVerdict> {
  const store = input.store ?? WEB_CORE_RUNNER_CREDENTIAL_STORE;
  const now = input.now ?? new Date();
  const record = await store.get(input.attached.credentialId);
  if (record === null) return { ok: false, reason: 'unknown' };
  if (record.delegationId !== input.fence.delegationId)
    return { ok: false, reason: 'other_delegation' };
  if (
    record.leaseEpoch !== input.attached.leaseEpoch ||
    record.leaseEpoch !== input.fence.leaseEpoch ||
    record.currentLeaseEpoch !== record.leaseEpoch
  )
    return { ok: false, reason: 'stale_epoch' };
  if (record.revokedAt !== null || record.currentLeaseReleased)
    return { ok: false, reason: 'revoked' };
  if (record.expiresAt <= now) return { ok: false, reason: 'expired' };
  return { ok: true, fence: input.fence };
}

/** How a web core pod dials the relay for one delegation and epoch. */
export interface CoreRelayLeg {
  readonly url: string;
  readonly protocols: string[];
  readonly expiresAt: string;
}

/** A core leg's address and token, minted per connection. */
export function mintCoreRelayLeg(input: {
  readonly fence: WebCoreLeaseFence;
  readonly config: PipelineRelayConfig;
  readonly now?: Date;
}): CoreRelayLeg {
  const expiresAt =
    (input.now ?? new Date()).getTime() + PIPELINE_RELAY_CORE_TOKEN_TTL_MS;
  const token = signPipelineRelayToken(
    {
      v: 1,
      role: 'core',
      delegationId: input.fence.delegationId,
      leaseEpoch: input.fence.leaseEpoch,
      expiresAt,
    },
    input.config.secret,
  );
  return {
    url: `${input.config.relayUrl}${PIPELINE_RELAY_CORE_PATH}`,
    protocols: pipelineRelaySubprotocols(token),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}
