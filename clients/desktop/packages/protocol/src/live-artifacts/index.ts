import { z } from 'zod';
import { DEVICE_ID_PATTERN } from '../device-relay/device-id';
import {
  TUNNEL_INITIAL_WINDOW_BYTES,
  TUNNEL_MAX_CHUNK_BYTES,
  TUNNEL_MAX_STREAMS,
  TUNNEL_OPEN_FAILURE_CODES,
  TUNNEL_RESET_CODES,
  TUNNEL_SESSION_WINDOW_BYTES,
  TunnelCreditParamsSchema,
  TunnelEndParamsSchema,
  TunnelOpenResultSchema,
  TunnelResetParamsSchema,
  TunnelStreamIdSchema,
} from '../remote-control/session';
import {
  liveArtifactIdFromHost,
  LIVE_ARTIFACT_RETURN_COOKIE,
  LIVE_ARTIFACT_VIEWER_COOKIE,
  LIVE_ARTIFACT_ACCESS_RECHECK_MS,
  LIVE_ARTIFACT_CONNECTOR_TOKEN_TTL_MS,
  LIVE_ARTIFACT_VIEWER_CODE_TTL_MS,
} from '../shared-artifacts/live';

const uuid = z.uuid();
const isoInstant = z.iso.datetime({ offset: true });

export const LIVE_ARTIFACT_CONNECTOR_TOKEN_PREFIX = 'lac1';
export const LIVE_ARTIFACT_VIEWER_CODE_PREFIX = 'lav1';
export const MIN_LIVE_ARTIFACT_TOKEN_SECRET_BYTES = 32;
export const LIVE_ARTIFACT_TOKEN_CLOCK_SKEW_SECONDS = 30;
export const LIVE_ARTIFACT_VIEWER_CODE_REDEEM_WINDOW_MS =
  LIVE_ARTIFACT_VIEWER_CODE_TTL_MS +
  LIVE_ARTIFACT_TOKEN_CLOCK_SKEW_SECONDS * 1000;
export const MAX_LIVE_ARTIFACT_TOKEN_LENGTH = 1024;

const seconds = z.number().int().min(0);
const tokenId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/)
  .describe(
    'A random id, unique per token; the gateway may remember redeemed ones.',
  );

export const LiveArtifactConnectorClaimsSchema = z.strictObject({
  v: z.literal(1),
  aid: uuid,
  did: z.string().regex(DEVICE_ID_PATTERN),
  iat: seconds,
  exp: seconds,
  jti: tokenId,
});
export type LiveArtifactConnectorClaims = z.output<
  typeof LiveArtifactConnectorClaimsSchema
>;

export const LiveArtifactViewerCodeClaimsSchema = z.strictObject({
  v: z.literal(1),
  aid: uuid,
  sid: uuid,
  iat: seconds,
  exp: seconds,
  jti: tokenId,
});
export type LiveArtifactViewerCodeClaims = z.output<
  typeof LiveArtifactViewerCodeClaimsSchema
>;

export type LiveArtifactTokenRefusal =
  | 'malformed'
  | 'signature'
  | 'expired'
  | 'notYetValid'
  | 'lifetime';

export type LiveArtifactTokenVerification<Claims> =
  | { readonly ok: true; readonly claims: Claims }
  | { readonly ok: false; readonly reason: LiveArtifactTokenRefusal };

interface TokenKind<Claims> {
  readonly prefix: string;
  readonly schema: z.ZodType<Claims>;
  readonly ttlSeconds: number;
}

const CONNECTOR: TokenKind<LiveArtifactConnectorClaims> = {
  prefix: LIVE_ARTIFACT_CONNECTOR_TOKEN_PREFIX,
  schema: LiveArtifactConnectorClaimsSchema,
  ttlSeconds: LIVE_ARTIFACT_CONNECTOR_TOKEN_TTL_MS / 1000,
};
const VIEWER: TokenKind<LiveArtifactViewerCodeClaims> = {
  prefix: LIVE_ARTIFACT_VIEWER_CODE_PREFIX,
  schema: LiveArtifactViewerCodeClaimsSchema,
  ttlSeconds: LIVE_ARTIFACT_VIEWER_CODE_TTL_MS / 1000,
};

export function liveArtifactConnectorClaims(input: {
  readonly artifactId: string;
  readonly deviceId: string;
  readonly nowMs: number;
  readonly tokenId: string;
}): LiveArtifactConnectorClaims {
  const iat = Math.floor(input.nowMs / 1000);
  return {
    v: 1,
    aid: input.artifactId,
    did: input.deviceId,
    iat,
    exp: iat + CONNECTOR.ttlSeconds,
    jti: input.tokenId,
  };
}

export function liveArtifactViewerCodeClaims(input: {
  readonly artifactId: string;
  readonly viewerSessionId: string;
  readonly nowMs: number;
  readonly tokenId: string;
}): LiveArtifactViewerCodeClaims {
  const iat = Math.floor(input.nowMs / 1000);
  return {
    v: 1,
    aid: input.artifactId,
    sid: input.viewerSessionId,
    iat,
    exp: iat + VIEWER.ttlSeconds,
    jti: input.tokenId,
  };
}

export function signLiveArtifactConnectorToken(
  claims: LiveArtifactConnectorClaims,
  secret: Uint8Array,
): Promise<string> {
  return signToken(CONNECTOR, claims, secret);
}

export function verifyLiveArtifactConnectorToken(
  token: string,
  secret: Uint8Array,
  nowMs: number,
): Promise<LiveArtifactTokenVerification<LiveArtifactConnectorClaims>> {
  return verifyToken(CONNECTOR, token, secret, nowMs);
}

export function signLiveArtifactViewerCode(
  claims: LiveArtifactViewerCodeClaims,
  secret: Uint8Array,
): Promise<string> {
  return signToken(VIEWER, claims, secret);
}

export function verifyLiveArtifactViewerCode(
  code: string,
  secret: Uint8Array,
  nowMs: number,
): Promise<LiveArtifactTokenVerification<LiveArtifactViewerCodeClaims>> {
  return verifyToken(VIEWER, code, secret, nowMs);
}

async function signToken<Claims>(
  kind: TokenKind<Claims>,
  claims: Claims,
  secret: Uint8Array,
): Promise<string> {
  const valid = kind.schema.parse(claims);
  const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(valid)));
  const signed = `${kind.prefix}.${body}`;
  const signature = await hmac(secret, signed);
  return `${signed}.${base64UrlEncode(signature)}`;
}

async function verifyToken<Claims extends { iat: number; exp: number }>(
  kind: TokenKind<Claims>,
  token: string,
  secret: Uint8Array,
  nowMs: number,
): Promise<LiveArtifactTokenVerification<Claims>> {
  if (token.length > MAX_LIVE_ARTIFACT_TOKEN_LENGTH)
    return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== kind.prefix)
    return { ok: false, reason: 'malformed' };
  const [prefix, body, signature] = parts;
  const signatureBytes = base64UrlDecode(signature);
  const bodyBytes = base64UrlDecode(body);
  if (signatureBytes === null || bodyBytes === null)
    return { ok: false, reason: 'malformed' };
  const expected = await hmac(secret, `${prefix}.${body}`);
  if (!constantTimeEqual(expected, signatureBytes))
    return { ok: false, reason: 'signature' };
  let json: unknown;
  try {
    json = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes),
    );
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const parsed = kind.schema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: 'malformed' };
  const claims = parsed.data;
  const now = Math.floor(nowMs / 1000);
  if (claims.exp - claims.iat > kind.ttlSeconds || claims.exp <= claims.iat)
    return { ok: false, reason: 'lifetime' };
  if (claims.iat > now + LIVE_ARTIFACT_TOKEN_CLOCK_SKEW_SECONDS)
    return { ok: false, reason: 'notYetValid' };
  if (now >= claims.exp) return { ok: false, reason: 'expired' };
  return { ok: true, claims };
}

async function hmac(secret: Uint8Array, message: string): Promise<Uint8Array> {
  if (secret.byteLength < MIN_LIVE_ARTIFACT_TOKEN_SECRET_BYTES)
    throw new Error('The live artifact token secret is too short.');
  const subtle =
    typeof globalThis.crypto === 'object' ? globalThis.crypto.subtle : null;
  if (!subtle) throw new Error('WebCrypto is unavailable.');
  const key = await subtle.importKey(
    'raw',
    Uint8Array.from(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(
    await subtle.sign('HMAC', key, new TextEncoder().encode(message)),
  );
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1)
    difference |= left[index] ^ right[index];
  return difference === 0;
}

const BASE64URL =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.byteLength; index += 3) {
    const a = bytes[index];
    const b = index + 1 < bytes.byteLength ? bytes[index + 1] : 0;
    const c = index + 2 < bytes.byteLength ? bytes[index + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64URL[(triple >> 18) & 63] + BASE64URL[(triple >> 12) & 63];
    if (index + 1 < bytes.byteLength) out += BASE64URL[(triple >> 6) & 63];
    if (index + 2 < bytes.byteLength) out += BASE64URL[triple & 63];
  }
  return out;
}

function base64UrlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    buffer = (buffer << 6) | BASE64URL.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  if ((buffer & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}

export const LIVE_ARTIFACT_CONNECTOR_SUBPROTOCOL = 'live-artifact.v1';
export const LIVE_ARTIFACT_WIRE_VERSION = 1;
export const LIVE_ARTIFACT_MAX_CHUNK_BYTES = TUNNEL_MAX_CHUNK_BYTES;
export const LIVE_ARTIFACT_INITIAL_WINDOW_BYTES = TUNNEL_INITIAL_WINDOW_BYTES;
export const LIVE_ARTIFACT_CONNECTION_WINDOW_BYTES =
  TUNNEL_SESSION_WINDOW_BYTES;
export const LIVE_ARTIFACT_MAX_STREAMS = TUNNEL_MAX_STREAMS;

export const LIVE_ARTIFACT_OPEN_FAILURE_CODES = TUNNEL_OPEN_FAILURE_CODES;
export const LIVE_ARTIFACT_RESET_CODES = TUNNEL_RESET_CODES;

export const LIVE_ARTIFACT_CLOSE_REASONS = {
  revoked: 4000,
  replaced: 4001,
  tokenExpired: 4002,
  budgetExceeded: 4003,
  protocol: 4004,
  shutdown: 4005,
} as const;
export type LiveArtifactCloseReason = keyof typeof LIVE_ARTIFACT_CLOSE_REASONS;
const CLOSE_REASONS = Object.keys(LIVE_ARTIFACT_CLOSE_REASONS) as [
  LiveArtifactCloseReason,
  ...LiveArtifactCloseReason[],
];

const HelloMessage = z.strictObject({
  type: z.literal('hello'),
  version: z.literal(LIVE_ARTIFACT_WIRE_VERSION),
  connectionId: uuid,
  maxStreams: z.number().int().min(1).max(TUNNEL_MAX_STREAMS),
  initialWindowBytes: z
    .number()
    .int()
    .min(TUNNEL_MAX_CHUNK_BYTES)
    .max(TUNNEL_SESSION_WINDOW_BYTES),
  connectionWindowBytes: z
    .number()
    .int()
    .min(TUNNEL_MAX_CHUNK_BYTES)
    .max(TUNNEL_SESSION_WINDOW_BYTES),
  tokenExpiresAt: isoInstant,
});

const OpenMessage = z.strictObject({
  type: z.literal('open'),
  streamId: TunnelStreamIdSchema,
});

const OpenedMessage = z.strictObject({
  type: z.literal('opened'),
  streamId: TunnelStreamIdSchema,
  result: TunnelOpenResultSchema,
});

const CreditMessage = z.strictObject({
  ...TunnelCreditParamsSchema.shape,
  type: z.literal('credit'),
});
const EndMessage = z.strictObject({
  ...TunnelEndParamsSchema.shape,
  type: z.literal('end'),
});
const ResetMessage = z.strictObject({
  ...TunnelResetParamsSchema.shape,
  type: z.literal('reset'),
});

const RenewMessage = z.strictObject({
  type: z.literal('renew'),
  token: z.string().min(1).max(MAX_LIVE_ARTIFACT_TOKEN_LENGTH),
});

const RenewedMessage = z.strictObject({
  type: z.literal('renewed'),
  tokenExpiresAt: isoInstant,
});

const ClosingMessage = z.strictObject({
  type: z.literal('closing'),
  reason: z.enum(CLOSE_REASONS),
});

export const LiveArtifactGatewayMessageSchema = z.discriminatedUnion('type', [
  HelloMessage,
  OpenMessage,
  CreditMessage,
  EndMessage,
  ResetMessage,
  RenewedMessage,
  ClosingMessage,
]);
export type LiveArtifactGatewayMessage = z.output<
  typeof LiveArtifactGatewayMessageSchema
>;

export const LiveArtifactDesktopMessageSchema = z.discriminatedUnion('type', [
  OpenedMessage,
  CreditMessage,
  EndMessage,
  ResetMessage,
  RenewMessage,
]);
export type LiveArtifactDesktopMessage = z.output<
  typeof LiveArtifactDesktopMessageSchema
>;

export const LIVE_ARTIFACT_DATA_FRAME_HEADER_BYTES = 4;

export function encodeLiveArtifactDataFrame(
  streamId: number,
  bytes: Uint8Array,
): Uint8Array {
  TunnelStreamIdSchema.parse(streamId);
  if (bytes.byteLength < 1 || bytes.byteLength > LIVE_ARTIFACT_MAX_CHUNK_BYTES)
    throw new RangeError('A data frame carries 1 to 32 KiB.');
  const frame = new Uint8Array(
    LIVE_ARTIFACT_DATA_FRAME_HEADER_BYTES + bytes.byteLength,
  );
  new DataView(frame.buffer).setUint32(0, streamId, false);
  frame.set(bytes, LIVE_ARTIFACT_DATA_FRAME_HEADER_BYTES);
  return frame;
}

export function decodeLiveArtifactDataFrame(
  frame: Uint8Array,
): { readonly streamId: number; readonly bytes: Uint8Array } | null {
  const length = frame.byteLength - LIVE_ARTIFACT_DATA_FRAME_HEADER_BYTES;
  if (length < 1 || length > LIVE_ARTIFACT_MAX_CHUNK_BYTES) return null;
  const streamId = new DataView(
    frame.buffer,
    frame.byteOffset,
    frame.byteLength,
  ).getUint32(0, false);
  if (!TunnelStreamIdSchema.safeParse(streamId).success) return null;
  return {
    streamId,
    bytes: frame.subarray(LIVE_ARTIFACT_DATA_FRAME_HEADER_BYTES),
  };
}

export const LIVE_ARTIFACT_STRIPPED_REQUEST_HEADERS = [
  'forwarded',
  'via',
  'cdn-loop',
  'client-ip',
  'proxy-client-ip',
  'x-user-ip',
  'x-remote-ip',
  'x-originating-ip',
  'x-real-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'true-client-ip',
  'fastly-client-ip',
  'x-arr-clientip',
  'fly-client-ip',
  'do-connecting-ip',
  'x-nf-client-connection-ip',
  'x-ms-client-principal',
  'x-ms-client-principal-id',
  'x-ms-client-principal-name',
  'x-ms-client-principal-idp',
  'x-amz-cf-id',
  'x-cloud-trace-context',
  'traceparent',
  'tracestate',
  'x-forwarded-for',
  'x-forwarded-email',
] as const;

export const LIVE_ARTIFACT_STRIPPED_REQUEST_HEADER_PREFIXES = [
  'x-canopy-',
  'x-forwarded-',
  'x-original-',
  'x-envoy-',
  'x-goog-',
  'x-azure-',
  'x-appengine-',
  'x-amzn-',
  'cloudfront-viewer-',
  'cf-',
  'fastly-',
  'akamai-',
  'x-vercel-',
  'x-auth-request-',
  'x-ms-token-',
] as const;

export function isLiveArtifactStrippedRequestHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    LIVE_ARTIFACT_STRIPPED_REQUEST_HEADERS.some((header) => header === lower) ||
    LIVE_ARTIFACT_STRIPPED_REQUEST_HEADER_PREFIXES.some((prefix) =>
      lower.startsWith(prefix),
    )
  );
}

export function isLiveArtifactGatewayCookieName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === LIVE_ARTIFACT_VIEWER_COOKIE.toLowerCase() ||
    lower === LIVE_ARTIFACT_RETURN_COOKIE.toLowerCase()
  );
}

export function liveArtifactResponseCookie(setCookie: string): string | null {
  const [pair, ...attributes] = setCookie.split(';');
  const name = pair.slice(0, Math.max(pair.indexOf('='), 0)).trim();
  if (name === '' || isLiveArtifactGatewayCookieName(name)) return null;
  const kept = attributes
    .map((attribute) => attribute.trim())
    .filter(
      (attribute) => attribute !== '' && !/^domain(\s*=|$)/i.test(attribute),
    );
  return [pair.trim(), ...kept].join('; ');
}

export interface LiveArtifactRequestFacts {
  readonly method: string;
  readonly origin?: string;
  readonly secFetchSite?: string;
  readonly secFetchMode?: string;
  readonly secFetchDest?: string;
}

export function liveArtifactRequestAllowed(
  request: LiveArtifactRequestFacts,
  artifactOrigin: string,
): boolean {
  const method = request.method.toUpperCase();
  const read = method === 'GET' || method === 'HEAD';
  if (request.origin !== undefined && request.origin === artifactOrigin)
    return true;
  const site = request.secFetchSite?.toLowerCase();
  if (site === undefined) return read && request.origin === undefined;
  if (site === 'same-origin' || site === 'none') return true;
  return (
    read &&
    request.secFetchMode?.toLowerCase() === 'navigate' &&
    request.secFetchDest?.toLowerCase() === 'document'
  );
}

export function liveArtifactHandoffAllowed(
  request: Pick<LiveArtifactRequestFacts, 'method' | 'origin'>,
  webOrigin: string,
): boolean {
  return (
    request.method.toUpperCase() === 'POST' && request.origin === webOrigin
  );
}

export const MIN_LIVE_ARTIFACT_ACCESS_SECRET_BYTES = 32;

export const MAX_LIVE_ARTIFACT_GATEWAY_BATCH = 100;

export const LiveArtifactAccessCheckRequestSchema = z.strictObject({
  checks: z
    .array(
      z.strictObject({
        artifactId: uuid,
        viewerSessionId: uuid,
        redeem: z.literal(true).optional(),
      }),
    )
    .min(1)
    .max(MAX_LIVE_ARTIFACT_GATEWAY_BATCH),
});
export type LiveArtifactAccessCheckRequest = z.output<
  typeof LiveArtifactAccessCheckRequestSchema
>;

export const LIVE_ARTIFACT_ACCESS_DENIALS = [
  'noAccess',
  'ended',
  'gone',
  'disabled',
] as const;
export type LiveArtifactAccessDenial =
  (typeof LIVE_ARTIFACT_ACCESS_DENIALS)[number];

export const LiveArtifactAccessCheckResponseSchema = z.strictObject({
  results: z
    .array(
      z.discriminatedUnion('allowed', [
        z.strictObject({
          artifactId: uuid,
          viewerSessionId: uuid,
          allowed: z.literal(true),
          recheckAfterMs: z
            .number()
            .int()
            .min(1)
            .max(LIVE_ARTIFACT_ACCESS_RECHECK_MS),
        }),
        z.strictObject({
          artifactId: uuid,
          viewerSessionId: uuid,
          allowed: z.literal(false),
          reason: z.enum(LIVE_ARTIFACT_ACCESS_DENIALS),
        }),
      ]),
    )
    .min(1)
    .max(MAX_LIVE_ARTIFACT_GATEWAY_BATCH),
});
export type LiveArtifactAccessCheckResponse = z.output<
  typeof LiveArtifactAccessCheckResponseSchema
>;

export const LiveArtifactPresenceRequestSchema = z.strictObject({
  reports: z
    .array(
      z.strictObject({
        artifactId: uuid,
        connectionId: uuid,
        state: z.enum(['connected', 'disconnected']),
        at: isoInstant,
      }),
    )
    .min(1)
    .max(MAX_LIVE_ARTIFACT_GATEWAY_BATCH),
});
export type LiveArtifactPresenceRequest = z.output<
  typeof LiveArtifactPresenceRequestSchema
>;

export const LiveArtifactPresenceResponseSchema = z.strictObject({
  results: z
    .array(z.strictObject({ artifactId: uuid, serve: z.boolean() }))
    .min(1)
    .max(MAX_LIVE_ARTIFACT_GATEWAY_BATCH),
});
export type LiveArtifactPresenceResponse = z.output<
  typeof LiveArtifactPresenceResponseSchema
>;

export const LiveArtifactRevokeRequestSchema = z.strictObject({
  artifactIds: z.array(uuid).min(1).max(MAX_LIVE_ARTIFACT_GATEWAY_BATCH),
  reason: z.enum(['unshared', 'takenDown', 'disabled']),
  revokedAt: isoInstant,
});
export type LiveArtifactRevokeRequest = z.output<
  typeof LiveArtifactRevokeRequestSchema
>;

export function liveArtifactTokenRevoked(
  claims: { readonly iat: number },
  revokedAt: string,
): boolean {
  const revoked = Date.parse(revokedAt);
  if (!Number.isFinite(revoked)) return true;
  return claims.iat <= Math.floor(revoked / 1000);
}

export function liveArtifactViewerCodeMatchesHost(
  claims: Pick<LiveArtifactViewerCodeClaims, 'aid'>,
  host: string,
  shareDomain: string,
): boolean {
  return liveArtifactIdFromHost(host, shareDomain) === claims.aid.toLowerCase();
}
