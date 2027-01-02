import type { SharedArtifactKind } from './index';

export const SHARED_ARTIFACT_LIVE_KIND = 'live';
export type SharedArtifactLiveKind = typeof SHARED_ARTIFACT_LIVE_KIND;

export type SharedArtifactAnyKind = SharedArtifactKind | SharedArtifactLiveKind;

export const MAX_LIVE_ARTIFACTS_PER_USER = 20;
export const MAX_LIVE_ARTIFACTS_PER_ORGANIZATION = 100;
export const LIVE_ARTIFACT_BYTES_PER_HOUR = 2 * 1024 * 1024 * 1024;
export const LIVE_ARTIFACT_ACCESS_RECHECK_MS = 2 * 60 * 1000;
export const LIVE_ARTIFACT_CONNECTOR_TOKEN_TTL_MS = 10 * 60 * 1000;
export const LIVE_ARTIFACT_CONNECTOR_TOKEN_RENEW_BEFORE_MS = 2 * 60 * 1000;
export const LIVE_ARTIFACT_VIEWER_CODE_TTL_MS = 60 * 1000;
export const LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;
export const LIVE_ARTIFACT_PRESENCE_INTERVAL_MS = 60 * 1000;
export const LIVE_ARTIFACT_PRESENCE_STALE_MS = 3 * 60 * 1000;
export const MIN_LIVE_ARTIFACT_PORT = 1;
export const MAX_LIVE_ARTIFACT_PORT = 65535;

export const MAX_LIVE_ARTIFACT_SHARE_DOMAIN_LENGTH = 253 - 37;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isLiveArtifactShareDomain(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_LIVE_ARTIFACT_SHARE_DOMAIN_LENGTH
  )
    return false;
  const labels = value.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    !/^[0-9]+$/.test(labels[labels.length - 1])
  );
}

export function liveArtifactsAvailable(input: {
  readonly flagEnabled: boolean;
  readonly shareDomain: string | null | undefined;
}): boolean {
  return (
    input.flagEnabled &&
    typeof input.shareDomain === 'string' &&
    isLiveArtifactShareDomain(input.shareDomain)
  );
}

export function liveArtifactOrigin(
  artifactId: string,
  shareDomain: string,
): string {
  return `https://${artifactId.toLowerCase()}.${shareDomain}`;
}

export function liveArtifactIdFromHost(
  host: string,
  shareDomain: string,
): string | null {
  const suffix = `.${shareDomain.toLowerCase()}`;
  const lower = host
    .toLowerCase()
    .replace(/:[0-9]{1,5}$/, '')
    .replace(/\.$/, '');
  if (!lower.endsWith(suffix)) return null;
  const label = lower.slice(0, -suffix.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    label,
  )
    ? label
    : null;
}

export function liveArtifactConnectUrl(shareDomain: string): string {
  return `wss://${shareDomain}${LIVE_ARTIFACT_CONNECT_PATH}`;
}
export const LIVE_ARTIFACT_CONNECT_PATH = '/v1/connect';

export const LIVE_ARTIFACT_GATEWAY_RESERVED_PATH_PREFIX = '/__live-artifact/';
export const LIVE_ARTIFACT_HANDOFF_PATH = '/__live-artifact/handoff';

export const LIVE_ARTIFACT_HANDOFF_REFERRER_POLICY = 'strict-origin';

export function liveArtifactHandoffFormAction(shareDomain: string): string {
  return `https://*.${shareDomain}`;
}
export const LIVE_ARTIFACT_ACME_CHALLENGE_PREFIX =
  '/.well-known/acme-challenge/';

export const LIVE_ARTIFACT_VIEWER_COOKIE = '__Host-live-artifact';

export const LIVE_ARTIFACT_RETURN_COOKIE = '__Host-live-artifact-return';
export const LIVE_ARTIFACT_RETURN_COOKIE_MAX_AGE_SECONDS = 10 * 60;
export const MAX_LIVE_ARTIFACT_RETURN_PATH_LENGTH = 2048;

export const LIVE_ARTIFACT_VIEWER_CODE_PATH =
  '/api/v1/shared-artifacts/live/viewer-code';

export const LIVE_ARTIFACT_ACCESS_CHECK_PATH =
  '/api/v1/shared-artifacts/live/gateway/access';
export const LIVE_ARTIFACT_PRESENCE_PATH =
  '/api/v1/shared-artifacts/live/gateway/presence';
export const LIVE_ARTIFACT_GATEWAY_REVOKE_PATH = '/internal/v1/revoke';

export type LiveArtifactWorkspace =
  | {
      readonly kind: 'project';
      readonly projectId: string;
      readonly taskId: string;
    }
  | { readonly kind: 'bot'; readonly botId: string; readonly taskId: string };

export type LiveArtifactOfflineReason =
  | 'notListening'
  | 'appListener'
  | 'notInWorkspace'
  | 'otherProgram'
  | 'ownershipUnavailable'
  | 'disabled'
  | 'unreachable'
  | 'replaced'
  | 'budgetExceeded';

export interface LiveArtifactSource {
  readonly type: 'localPort';
  readonly workspace: LiveArtifactWorkspace;
  readonly port: number;
}
