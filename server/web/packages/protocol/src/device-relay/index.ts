import { z } from 'zod';
import { DEVICE_ID_PATTERN, isDeviceId } from './device-id';

export const DEVICE_RELAY_PROTOCOL_VERSION = 2;

export const DEVICE_KINDS = ['desktop', 'mobile', 'browser', 'hosted'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];
export const DEVICE_RELAY_FEATURE_DEVICE_KIND = 'device-kind';
export const DEVICE_RELAY_FEATURE_LIVE_SHARE = 'live-share';

export function deviceKindOrDefault(device: { kind?: DeviceKind }): DeviceKind {
  return device.kind ?? 'desktop';
}

export const DEVICE_RELAY_CONNECT_PATH = '/v2/connect';

export const DEVICE_RELAY_SUBPROTOCOL = 'canopy-device-relay.v2';

export const DEVICE_RELAY_TOKEN_SUBPROTOCOL_PREFIX = 'canopy-relay-token.';

export function deviceRelaySubprotocols(token: string): string[] {
  return [
    DEVICE_RELAY_SUBPROTOCOL,
    `${DEVICE_RELAY_TOKEN_SUBPROTOCOL_PREFIX}${token}`,
  ];
}

export function deviceRelayTokenFromSubprotocols(
  offered: ReadonlyArray<string>,
): string | null {
  if (!offered.includes(DEVICE_RELAY_SUBPROTOCOL)) return null;
  const tokens = offered.filter((entry) =>
    entry.startsWith(DEVICE_RELAY_TOKEN_SUBPROTOCOL_PREFIX),
  );
  const token = tokens[0]?.slice(DEVICE_RELAY_TOKEN_SUBPROTOCOL_PREFIX.length);
  return tokens.length === 1 && token !== undefined && token.length > 0
    ? token
    : null;
}

export const DEVICE_RELAY_TOKEN_TTL_MS = 10 * 60_000;

export const DEVICE_RELAY_MAX_FRAME_BYTES = 64 * 1024;

export const DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES = 2 + 22;

export const DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES =
  DEVICE_RELAY_MAX_FRAME_BYTES - DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES;

export const DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES = 16;

export { DEVICE_ID_PATTERN, isDeviceId } from './device-id';

const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const DEVICE_RELAY_INSTALL_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isDeviceRelayInstallId(value: unknown): value is string {
  return (
    typeof value === 'string' && DEVICE_RELAY_INSTALL_ID_PATTERN.test(value)
  );
}

export const DeviceRelayTokenRequestSchema = z.object({
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  kind: z.enum(DEVICE_KINDS).optional(),
  installId: z.string().min(1).max(128).optional(),
  liveShare: z.strictObject({ grantId: z.uuid() }).optional(),
});
export type DeviceRelayTokenRequest = z.infer<
  typeof DeviceRelayTokenRequestSchema
>;

export function deviceRelayTokenMintedAt(
  claims: Pick<DeviceRelayTokenClaims, 'expiresAt'>,
): number {
  return claims.expiresAt - DEVICE_RELAY_TOKEN_TTL_MS;
}

export const DeviceRelayRevokeRequestSchema = z.object({
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  idempotencyKey: z.string().uuid(),
});
export type DeviceRelayRevokeRequest = z.infer<
  typeof DeviceRelayRevokeRequestSchema
>;

export const DesktopKeyRevokeRequestSchema = z.object({
  relayDeviceId: z.string().regex(DEVICE_ID_PATTERN),
});

export const DEVICE_RELAY_REVOCATIONS_PAGE_SIZE = 1000;
export const DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS = 5_000;
export const DEVICE_RELAY_REVOCATIONS_AFTER_PARAM = 'after';

export const DeviceRelayRevocationsResponseSchema = z.object({
  revocations: z
    .array(
      z.object({
        userId: z.string().min(1).max(256),
        deviceId: z.string().regex(DEVICE_ID_PATTERN),
        revokedAt: z.number().int().nonnegative(),
      }),
    )
    .max(DEVICE_RELAY_REVOCATIONS_PAGE_SIZE),
  nextAfter: z.number().int().nonnegative().nullable(),
});
export type DeviceRelayRevocationsResponse = z.infer<
  typeof DeviceRelayRevocationsResponseSchema
>;

export const DEVICE_RELAY_TOKEN_ERROR_CODES = [
  'unauthorized',
  'personal_account_required',
  'device_relay_not_configured',
  'payload_too_large',
  'invalid_request',
  'origin_mismatch',
  'entitlement_denied',
  'entitlement_unavailable',
  'busy',
  'live_share_unavailable',
] as const;
export type DeviceRelayTokenErrorCode =
  (typeof DEVICE_RELAY_TOKEN_ERROR_CODES)[number];

export interface DeviceRelayTokenResponse {
  token: string;
  relayUrl: string;
  expiresAt: string;
}

export const DeviceRelayTokenResponseSchema = z.object({
  token: z.string().min(1),
  relayUrl: z.string().url(),
  expiresAt: z.string().min(1),
});

export const DeviceRelayDeviceTokenClaimsSchema = z.object({
  v: z.literal(1),
  userId: z.string().min(1),
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(DEVICE_KINDS).optional(),
});

export const DeviceRelayLiveShareGrantSchema = z.strictObject({
  grantId: z.uuid(),
  hostUserId: z.string().min(1),
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
});
export type DeviceRelayLiveShareGrant = z.infer<
  typeof DeviceRelayLiveShareGrantSchema
>;

export const DeviceRelayLiveShareTokenClaimsSchema = z.object({
  v: z.literal(2),
  userId: z.string().min(1),
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  kind: z.literal('desktop'),
  liveShare: DeviceRelayLiveShareGrantSchema,
});
export type DeviceRelayLiveShareTokenClaims = z.infer<
  typeof DeviceRelayLiveShareTokenClaimsSchema
>;

export const DeviceRelayTokenClaimsSchema = z.union([
  DeviceRelayDeviceTokenClaimsSchema,
  DeviceRelayLiveShareTokenClaimsSchema,
]);
export type DeviceRelayTokenClaims = z.infer<
  typeof DeviceRelayTokenClaimsSchema
>;

export function deviceRelayLiveShareGrant(
  claims: DeviceRelayTokenClaims,
): DeviceRelayLiveShareGrant | null {
  return claims.v === 2 ? claims.liveShare : null;
}

export const DEVICE_PLATFORMS = ['darwin', 'win32', 'linux'] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

export const DeviceRelayDeviceInfoSchema = z.object({
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  name: z.string().min(1).max(120),
  platform: z.enum(DEVICE_PLATFORMS),
  kind: z.enum(DEVICE_KINDS).optional(),
  appVersion: z.string().min(1).max(64),
  publicKey: z.string().regex(PUBLIC_KEY_PATTERN),
  acceptsRemoteControl: z.boolean(),
});
export type DeviceRelayDeviceInfo = z.infer<typeof DeviceRelayDeviceInfoSchema>;

const DeviceRelayClientFeaturesSchema = z
  .array(z.string().min(1).max(64))
  .max(32)
  .optional();

export const DeviceRelayClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    device: DeviceRelayDeviceInfoSchema,
    features: DeviceRelayClientFeaturesSchema,
  }),
  z.object({
    type: z.literal('device.update'),
    device: DeviceRelayDeviceInfoSchema,
    features: DeviceRelayClientFeaturesSchema,
  }),
  z.object({ type: z.literal('ping'), sentAt: z.number() }),
]);
export type DeviceRelayClientMessage = z.infer<
  typeof DeviceRelayClientMessageSchema
>;

export const DEVICE_RELAY_ERROR_CODES = [
  'unauthorized',
  'invalid_message',
  'rate_limited',
  'replaced',
  'too_many_devices',
] as const;
export type DeviceRelayErrorCode = (typeof DEVICE_RELAY_ERROR_CODES)[number];

export const DEVICE_RELAY_CLOSE_CODES = {
  shuttingDown: 1001,
  invalidMessage: 4400,
  unauthorized: 4401,
  helloTimeout: 4408,
  replaced: 4409,
  stalled: 4410,
  tooManyDevices: 4429,
} as const;
export type DeviceRelayCloseCode =
  (typeof DEVICE_RELAY_CLOSE_CODES)[keyof typeof DEVICE_RELAY_CLOSE_CODES];

export const DEVICE_RELAY_SHUTDOWN_REASON = 'shutting down';

export const DeviceRelayServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    features: z.array(z.string().min(1).max(64)).max(32).optional(),
    deviceId: z.string().regex(DEVICE_ID_PATTERN),
    peers: z.array(DeviceRelayDeviceInfoSchema),
    maxConnectionAgeMs: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('peer.online'),
    peer: DeviceRelayDeviceInfoSchema,
  }),
  z.object({
    type: z.literal('peer.offline'),
    deviceId: z.string().regex(DEVICE_ID_PATTERN),
  }),
  z.object({
    type: z.literal('undeliverable'),
    deviceId: z.string().regex(DEVICE_ID_PATTERN),
  }),
  z.object({ type: z.literal('pong'), sentAt: z.number() }),
  z.object({
    type: z.literal('live-share.peer.online'),
    grantId: z.uuid(),
    userId: z.string().min(1),
    peer: DeviceRelayDeviceInfoSchema,
  }),
  z.object({
    type: z.literal('live-share.peer.offline'),
    grantId: z.uuid(),
    deviceId: z.string().regex(DEVICE_ID_PATTERN),
  }),
  z.object({
    type: z.literal('live-share.undeliverable'),
    grantId: z.uuid(),
    deviceId: z.string().regex(DEVICE_ID_PATTERN),
  }),
  z.object({
    type: z.literal('error'),
    code: z.enum(DEVICE_RELAY_ERROR_CODES),
    message: z.string(),
  }),
]);
export type DeviceRelayServerMessage = z.infer<
  typeof DeviceRelayServerMessageSchema
>;

export function parseDeviceRelayClientMessage(
  text: string,
): DeviceRelayClientMessage | null {
  return parseJson(text, DeviceRelayClientMessageSchema);
}

export function parseDeviceRelayServerMessage(
  text: string,
): DeviceRelayServerMessage | null {
  return parseJson(text, DeviceRelayServerMessageSchema);
}

function parseJson<T>(text: string, schema: z.ZodType<T>): T | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
}

export const DEVICE_RELAY_DATA_FRAME_KIND = 0x01;

export interface DeviceRelayDataFrame {
  deviceId: string;
  payload: Uint8Array;
}

export function encodeDeviceRelayDataFrame(
  deviceId: string,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (!isDeviceId(deviceId)) {
    throw new Error('Invalid device ID for relay data frame.');
  }
  const frame = new Uint8Array(2 + deviceId.length + payload.byteLength);
  frame[0] = DEVICE_RELAY_DATA_FRAME_KIND;
  frame[1] = deviceId.length;
  for (let index = 0; index < deviceId.length; index += 1) {
    frame[2 + index] = deviceId.charCodeAt(index);
  }
  frame.set(payload, 2 + deviceId.length);
  return frame;
}

export function decodeDeviceRelayDataFrame(
  frame: Uint8Array,
): DeviceRelayDataFrame | null {
  if (frame.byteLength < 2 || frame[0] !== DEVICE_RELAY_DATA_FRAME_KIND) {
    return null;
  }
  const idLength = frame[1] ?? 0;
  if (frame.byteLength < 2 + idLength) return null;
  let deviceId = '';
  for (let index = 0; index < idLength; index += 1) {
    deviceId += String.fromCharCode(frame[2 + index] ?? 0);
  }
  if (!isDeviceId(deviceId)) return null;
  return { deviceId, payload: frame.subarray(2 + idLength) };
}

export const DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND = 0x02;

const GRANT_ID_LENGTH = 36;
const GRANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_OVERHEAD_BYTES =
  1 + GRANT_ID_LENGTH + 1 + 22;

export const DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES =
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES;

export const DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES =
  DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES +
  DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_OVERHEAD_BYTES;

export interface DeviceRelayLiveShareDataFrame {
  grantId: string;
  deviceId: string;
  payload: Uint8Array;
}

export function encodeDeviceRelayLiveShareDataFrame(
  grantId: string,
  deviceId: string,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (!GRANT_ID_PATTERN.test(grantId)) {
    throw new Error('Invalid grant ID for live-share data frame.');
  }
  if (!isDeviceId(deviceId)) {
    throw new Error('Invalid device ID for live-share data frame.');
  }
  const header = 1 + GRANT_ID_LENGTH + 1 + deviceId.length;
  const frame = new Uint8Array(header + payload.byteLength);
  frame[0] = DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND;
  for (let index = 0; index < GRANT_ID_LENGTH; index += 1) {
    frame[1 + index] = grantId.charCodeAt(index);
  }
  frame[1 + GRANT_ID_LENGTH] = deviceId.length;
  for (let index = 0; index < deviceId.length; index += 1) {
    frame[2 + GRANT_ID_LENGTH + index] = deviceId.charCodeAt(index);
  }
  frame.set(payload, header);
  return frame;
}

export function decodeDeviceRelayLiveShareDataFrame(
  frame: Uint8Array,
): DeviceRelayLiveShareDataFrame | null {
  if (
    frame.byteLength < 2 + GRANT_ID_LENGTH ||
    frame[0] !== DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND
  ) {
    return null;
  }
  let grantId = '';
  for (let index = 0; index < GRANT_ID_LENGTH; index += 1) {
    grantId += String.fromCharCode(frame[1 + index] ?? 0);
  }
  if (!GRANT_ID_PATTERN.test(grantId)) return null;
  const idLength = frame[1 + GRANT_ID_LENGTH] ?? 0;
  const header = 2 + GRANT_ID_LENGTH + idLength;
  if (frame.byteLength < header) return null;
  let deviceId = '';
  for (let index = 0; index < idLength; index += 1) {
    deviceId += String.fromCharCode(frame[2 + GRANT_ID_LENGTH + index] ?? 0);
  }
  if (!isDeviceId(deviceId)) return null;
  return { grantId, deviceId, payload: frame.subarray(header) };
}

export const DeviceRelayLiveShareRevocationsResponseSchema = z.object({
  revocations: z
    .array(
      z.object({
        grantId: z.uuid(),
        revokedAt: z.number().int().nonnegative(),
      }),
    )
    .max(DEVICE_RELAY_REVOCATIONS_PAGE_SIZE),
  nextAfter: z.number().int().nonnegative().nullable(),
});
export type DeviceRelayLiveShareRevocationsResponse = z.infer<
  typeof DeviceRelayLiveShareRevocationsResponseSchema
>;

function deviceRelayRevocationsSibling(
  deviceRevocationsUrl: string,
  segment: string,
): string {
  const url = new URL(deviceRevocationsUrl);
  url.pathname = url.pathname.replace(
    /[^/]+(\/?)$/,
    (_segment, slash: string) => `${segment}${slash}`,
  );
  return url.toString();
}

export function deviceRelayLiveShareRevocationsUrl(
  deviceRevocationsUrl: string,
): string {
  return deviceRelayRevocationsSibling(
    deviceRevocationsUrl,
    'live-share-revocations',
  );
}

export function deviceRelayComputerConnectedUrl(
  deviceRevocationsUrl: string,
): string {
  return deviceRelayRevocationsSibling(
    deviceRevocationsUrl,
    'computer-connected',
  );
}

export const DEVICE_RELAY_COMPUTER_CONNECTED_BATCH_MAX = 500;

export const DeviceRelayComputerConnectedRequestSchema = z
  .object({
    userIds: z
      .array(z.string().min(1).max(256))
      .min(1)
      .max(DEVICE_RELAY_COMPUTER_CONNECTED_BATCH_MAX),
  })
  .strict();
export type DeviceRelayComputerConnectedRequest = z.infer<
  typeof DeviceRelayComputerConnectedRequestSchema
>;
