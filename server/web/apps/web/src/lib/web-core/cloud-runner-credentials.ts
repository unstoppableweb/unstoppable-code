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

export const PIPELINE_RELAY_TOKEN_SECRET_MIN_LENGTH = 32;

export interface PipelineRelayConfig {
  readonly relayUrl: string;
  readonly secret: string;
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

export function readPipelineRelayConfig(
  env: RuntimeEnvironment = process.env,
): PipelineRelayConfig | null {
  const relayUrl = normalizeRelayUrl(env.PIPELINE_RELAY_URL);
  const secret = env.PIPELINE_RELAY_TOKEN_SECRET?.trim() ?? '';
  const sessionSecret = env.PIPELINE_RUNNER_SESSION_SECRET?.trim() ?? '';
  const deviceSecret = env.DEVICE_RELAY_TOKEN_SECRET?.trim();
  if (
    relayUrl === null ||
    secret.length < PIPELINE_RELAY_TOKEN_SECRET_MIN_LENGTH ||
    sessionSecret.length < PIPELINE_RELAY_TOKEN_SECRET_MIN_LENGTH ||
    secret === deviceSecret ||
    sessionSecret === deviceSecret ||
    sessionSecret === secret
  )
    return null;
  return { relayUrl, secret, sessionSecret };
}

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

export interface IssuedRunnerCredential {
  readonly credentialId: string;
  readonly token: string;
  readonly sessionKey: string;
  readonly relayUrl: string;
  readonly expiresAt: string;
}

export interface IssueRunnerCredentialInput {
  readonly fence: WebCoreLeaseFence;
  readonly config: PipelineRelayConfig;
  readonly expiresAt?: Date;
  readonly store?: RunnerCredentialStore;
  readonly now?: Date;
}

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

export type RunnerAttachmentRefusal =
  | 'unknown'
  | 'other_delegation'
  | 'stale_epoch'
  | 'revoked'
  | 'expired';

export type RunnerAttachmentVerdict =
  | { readonly ok: true; readonly fence: WebCoreLeaseFence }
  | { readonly ok: false; readonly reason: RunnerAttachmentRefusal };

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

export interface CoreRelayLeg {
  readonly url: string;
  readonly protocols: string[];
  readonly expiresAt: string;
}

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
