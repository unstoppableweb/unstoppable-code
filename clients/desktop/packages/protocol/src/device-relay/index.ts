/**
 * Device relay wire contract (device-to-device remote control).
 *
 * Two desktops signed in to the same account each hold one outbound WebSocket
 * to the device relay. The relay authenticates each socket during the
 * WebSocket upgrade with a short-lived token minted by the web app (carried
 * as a subprotocol, see {@link deviceRelaySubprotocols}), tells each device
 * which of the account's other devices are online, and forwards opaque binary
 * frames between them. Frame payloads are end-to-end encrypted by the
 * desktops; the relay never parses them.
 *
 * The one cross-account route is live share (CAN-10166): a viewer's socket,
 * opened with a live-share token minted for one grant, exchanges frames only
 * with the host device that grant names, and only once that host advertises
 * {@link DEVICE_RELAY_FEATURE_LIVE_SHARE}. See "Live share" below.
 *
 * Design: docs/planning/2026-10-05-device-remote-control/README.md
 *
 * Environment-neutral: types, constants, pure framing and validation only.
 * Token signing and verification use each host's own crypto.
 */
import { z } from 'zod';
import { DEVICE_ID_PATTERN, isDeviceId } from './device-id';

export const DEVICE_RELAY_PROTOCOL_VERSION = 2;

export const DEVICE_KINDS = ['desktop', 'mobile', 'browser', 'hosted'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];
export const DEVICE_RELAY_FEATURE_DEVICE_KIND = 'device-kind';
/**
 * Live share (CAN-10166). In `ready.features`, the relay accepts live-share
 * tokens. In a device's `hello` or `device.update` `features`, the device
 * serves live-share viewers, so the relay may tell it about them.
 */
export const DEVICE_RELAY_FEATURE_LIVE_SHARE = 'live-share';

/** Missing kind is the legacy desktop profile, never a platform inference. */
export function deviceKindOrDefault(device: { kind?: DeviceKind }): DeviceKind {
  return device.kind ?? 'desktop';
}

/** WebSocket path the relay accepts device connections on. */
export const DEVICE_RELAY_CONNECT_PATH = '/v2/connect';

/** The subprotocol a relay connection speaks; the relay selects it. */
export const DEVICE_RELAY_SUBPROTOCOL = 'canopy-device-relay.v2';

/**
 * Prefix of the subprotocol entry that carries the relay token. A token is
 * base64url segments joined by `.`, all valid subprotocol characters.
 */
export const DEVICE_RELAY_TOKEN_SUBPROTOCOL_PREFIX = 'canopy-relay-token.';

/**
 * Subprotocols a device offers when it connects: the relay protocol and its
 * token. Browser-style WebSocket clients cannot set headers, so the token
 * travels in `Sec-WebSocket-Protocol` and is checked before the upgrade.
 */
export function deviceRelaySubprotocols(token: string): string[] {
  return [
    DEVICE_RELAY_SUBPROTOCOL,
    `${DEVICE_RELAY_TOKEN_SUBPROTOCOL_PREFIX}${token}`,
  ];
}

/** The token offered in a `Sec-WebSocket-Protocol` list, if exactly one. */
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

/** Relay tokens are short-lived; desktops refresh them before reconnecting. */
export const DEVICE_RELAY_TOKEN_TTL_MS = 10 * 60_000;

/**
 * Largest message the relay accepts, frame header included. Small frames keep
 * the relay's worst-case memory per connection small; desktops fragment
 * session messages to fit.
 */
export const DEVICE_RELAY_MAX_FRAME_BYTES = 64 * 1024;

/** Bytes a data frame adds around its payload: kind, ID length, device ID. */
export const DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES = 2 + 22;

/**
 * Largest payload one data frame carries. A desktop's largest sealed session
 * fragment fills it exactly.
 */
export const DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES =
  DEVICE_RELAY_MAX_FRAME_BYTES - DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES;

/**
 * Smallest payload a data frame may carry. Every desktop payload starts with
 * a 17-byte session envelope header, so smaller frames are malformed; the
 * floor also bounds how many frames one read can hold.
 */
export const DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES = 16;

export { DEVICE_ID_PATTERN, isDeviceId } from './device-id';

/** Raw 32-byte Ed25519 public key, base64url-encoded without padding. */
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// ===========================================================================
// Token minting (web) and verification (relay)
// ===========================================================================

/**
 * A desktop install ID as `WorkspaceInstance.deviceId` stores it: 8-4-4-4-12
 * hex, any case, with no version check, so it accepts every value a Postgres
 * `uuid` column can hold. Legacy installs may carry a non-UUID ID; those are
 * never sent or recorded (CAN-7214).
 */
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
  /**
   * The desktop's install ID, so web can join a catalog checkout to relay
   * presence (CAN-7214). Bookkeeping for web only: it is never a token claim.
   * Deliberately lenient so an unexpected shape cannot fail a mint, but an
   * empty or over-128-character value still fails validation; desktops send
   * it only when {@link isDeviceRelayInstallId} accepts it.
   */
  installId: z.string().min(1).max(128).optional(),
  /**
   * Asks for a live-share viewer token for one grant (CAN-10166). Desktop
   * only. Web mints it only while the grant stands, for its recipient, with
   * the claims of {@link DeviceRelayLiveShareTokenClaimsSchema}. A web app
   * that predates live share strips the field and mints an ordinary token,
   * so a viewer checks the minted claims before it connects.
   */
  liveShare: z.strictObject({ grantId: z.uuid() }).optional(),
});
export type DeviceRelayTokenRequest = z.infer<
  typeof DeviceRelayTokenRequestSchema
>;

/** A token's mint time: its expiry minus the fixed token lifetime. */
export function deviceRelayTokenMintedAt(
  claims: Pick<DeviceRelayTokenClaims, 'expiresAt'>,
): number {
  return claims.expiresAt - DEVICE_RELAY_TOKEN_TTL_MS;
}

/**
 * Revoking one device's relay tokens (CAN-7468): every token for the account
 * and device minted at or before the revocation is refused and its open
 * connections are closed. The idempotency key makes a retry a no-op.
 */
export const DeviceRelayRevokeRequestSchema = z.object({
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  idempotencyKey: z.string().uuid(),
});
export type DeviceRelayRevokeRequest = z.infer<
  typeof DeviceRelayRevokeRequestSchema
>;

/**
 * Optional body of the desktop's current-key revoke: the computer's relay
 * device, whose cutoff is recorded with the key's deletion (CAN-7468).
 */
export const DesktopKeyRevokeRequestSchema = z.object({
  relayDeviceId: z.string().regex(DEVICE_ID_PATTERN),
});

/** Revocations in one page of the relay's pull; bounds each pulled body. */
export const DEVICE_RELAY_REVOCATIONS_PAGE_SIZE = 1000;
/**
 * How long the relay waits for one page of a revocation pull. A first page
 * that runs past it fails the whole cycle, so the web app keeps the work it
 * does before answering (live share rechecks) well under it.
 */
export const DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS = 5_000;
/** Query parameter naming the id after which a page starts. */
export const DEVICE_RELAY_REVOCATIONS_AFTER_PARAM = 'after';

/**
 * One page of the web app's revoked-token list, pulled by the relay in id
 * order. `nextAfter` is the cursor for the next page, or null at the end.
 */
export const DeviceRelayRevocationsResponseSchema = z.object({
  revocations: z
    .array(
      z.object({
        userId: z.string().min(1).max(256),
        deviceId: z.string().regex(DEVICE_ID_PATTERN),
        /** Milliseconds since the epoch. */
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
  /** Too many requests for one account at once (CAN-7468); retry shortly. */
  'busy',
  /**
   * No live grant: it was removed, its share or host changed, or live share
   * is off for its owner (CAN-10166). Not retried with the same grant.
   */
  'live_share_unavailable',
] as const;
export type DeviceRelayTokenErrorCode =
  (typeof DEVICE_RELAY_TOKEN_ERROR_CODES)[number];

export interface DeviceRelayTokenResponse {
  token: string;
  relayUrl: string;
  /** ISO timestamp. */
  expiresAt: string;
}

export const DeviceRelayTokenResponseSchema = z.object({
  token: z.string().min(1),
  relayUrl: z.string().url(),
  expiresAt: z.string().min(1),
});

/**
 * Claims carried by an ordinary relay token: one device of one account.
 * Encoded as
 * `base64url(JSON(claims)) + '.' + base64url(HMAC-SHA256(secret, firstPart))`.
 */
export const DeviceRelayDeviceTokenClaimsSchema = z.object({
  v: z.literal(1),
  userId: z.string().min(1),
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  /** Milliseconds since the epoch. */
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(DEVICE_KINDS).optional(),
});

/** The grant a live-share token was minted for (CAN-10166). */
export const DeviceRelayLiveShareGrantSchema = z.strictObject({
  /** The grant's external ID. */
  grantId: z.uuid(),
  /** The owner's account (its external ID), whose device hosts the share. */
  hostUserId: z.string().min(1),
  /** The owner's device the grant names; the only device this socket reaches. */
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
});
export type DeviceRelayLiveShareGrant = z.infer<
  typeof DeviceRelayLiveShareGrantSchema
>;

/**
 * Claims of a live-share viewer token (CAN-10166): the viewer's account and
 * desktop, plus the grant. Version 2, so a relay that predates live share
 * refuses it instead of reading it as an ordinary token for the viewer's own
 * account. Same encoding and lifetime as version 1.
 */
export const DeviceRelayLiveShareTokenClaimsSchema = z.object({
  v: z.literal(2),
  /** The viewer's account (its external ID). */
  userId: z.string().min(1),
  /** The viewer's desktop. */
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  /** Milliseconds since the epoch. */
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  kind: z.literal('desktop'),
  liveShare: DeviceRelayLiveShareGrantSchema,
});
export type DeviceRelayLiveShareTokenClaims = z.infer<
  typeof DeviceRelayLiveShareTokenClaimsSchema
>;

/** Claims carried by a relay token, ordinary or live share. */
export const DeviceRelayTokenClaimsSchema = z.union([
  DeviceRelayDeviceTokenClaimsSchema,
  DeviceRelayLiveShareTokenClaimsSchema,
]);
export type DeviceRelayTokenClaims = z.infer<
  typeof DeviceRelayTokenClaimsSchema
>;

/** The live-share grant of a token's claims, or null for an ordinary token. */
export function deviceRelayLiveShareGrant(
  claims: DeviceRelayTokenClaims,
): DeviceRelayLiveShareGrant | null {
  return claims.v === 2 ? claims.liveShare : null;
}

// ===========================================================================
// Control messages (JSON text frames)
// ===========================================================================

export const DEVICE_PLATFORMS = ['darwin', 'win32', 'linux'] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

export const DeviceRelayDeviceInfoSchema = z.object({
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  name: z.string().min(1).max(120),
  platform: z.enum(DEVICE_PLATFORMS),
  kind: z.enum(DEVICE_KINDS).optional(),
  appVersion: z.string().min(1).max(64),
  publicKey: z.string().regex(PUBLIC_KEY_PATTERN),
  /** Whether this device currently accepts remote-control sessions. */
  acceptsRemoteControl: z.boolean(),
});
export type DeviceRelayDeviceInfo = z.infer<typeof DeviceRelayDeviceInfoSchema>;

/**
 * What a device serves beyond plain relaying, for example
 * {@link DEVICE_RELAY_FEATURE_LIVE_SHARE}. A relay that predates a feature
 * strips the field. Not shown to peers.
 */
const DeviceRelayClientFeaturesSchema = z
  .array(z.string().min(1).max(64))
  .max(32)
  .optional();

export const DeviceRelayClientMessageSchema = z.discriminatedUnion('type', [
  /** First message after the upgrade: the device this token was minted for. */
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

/**
 * WebSocket close codes the relay uses when it ends a connection. A relay
 * that refuses a message first sends an `error` naming the code it closes
 * with, and the close reason repeats that error code.
 */
export const DEVICE_RELAY_CLOSE_CODES = {
  /** The relay is shutting down, for example for a deploy. */
  shuttingDown: 1001,
  invalidMessage: 4400,
  unauthorized: 4401,
  /** No `hello` arrived in time after the upgrade. */
  helloTimeout: 4408,
  /** Another connection for this device replaced this one. */
  replaced: 4409,
  stalled: 4410,
  tooManyDevices: 4429,
} as const;
export type DeviceRelayCloseCode =
  (typeof DEVICE_RELAY_CLOSE_CODES)[keyof typeof DEVICE_RELAY_CLOSE_CODES];

/** The close reason the relay gives with `shuttingDown`. */
export const DEVICE_RELAY_SHUTDOWN_REASON = 'shutting down';

export const DeviceRelayServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    features: z.array(z.string().min(1).max(64)).max(32).optional(),
    deviceId: z.string().regex(DEVICE_ID_PATTERN),
    peers: z.array(DeviceRelayDeviceInfoSchema),
    /**
     * The longest this connection is expected to live: the load balancer in
     * front of the relay closes it then. A client may reconnect shortly
     * before it elapses instead of being cut. Absent when the relay does not
     * know. The relay itself never enforces it.
     */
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
  /**
   * Live share (CAN-10166), sent only to the host device a grant names and
   * only while it advertises {@link DEVICE_RELAY_FEATURE_LIVE_SHARE}: a
   * viewer's desktop connected for `grantId`, or changed. `userId` is the
   * viewer's account as the relay verified it from the token; the host checks
   * the grant against its own list before it admits the viewer.
   */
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
  /** The host addressed a live-share viewer that is not connected. */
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

// ===========================================================================
// Data frames (binary)
// ===========================================================================

/**
 * Binary data frame: `[kind=0x01][idLength][deviceId ASCII][payload]`.
 * A device addresses the frame to the destination device; the relay rewrites
 * the ID to the source device before forwarding.
 */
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

// ===========================================================================
// Live share (CAN-10166)
// ===========================================================================
//
// A viewer connects with a live-share token (version 2 claims). Its socket
// is registered apart from every account's devices, keyed by grant and
// viewer device, and is never shown to the viewer's or the owner's other
// devices. It sends ordinary data frames addressed to the grant's host
// device and receives ordinary data frames from it; its `ready` and presence
// list only that host, while the host advertises live share.
//
// The host advertises DEVICE_RELAY_FEATURE_LIVE_SHARE in `hello` or
// `device.update` `features`. Only then does the relay send it
// `live-share.peer.*` notices and forward viewer frames to it, as
// live-share data frames that name the grant and the viewer's device. The
// host answers with live-share data frames naming the same pair; the relay
// delivers them only to a viewer socket registered for that grant whose
// token names this host account and device. A desktop that never
// advertises the feature never sees a live-share notice or frame: an older
// desktop's closed schemas would drop a whole message naming one.

/**
 * Binary live-share data frame between the relay and a host:
 * `[kind=0x02][grantId ASCII, 36 bytes][idLength][deviceId ASCII][payload]`.
 * The device ID is the viewer's desktop.
 */
export const DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND = 0x02;

const GRANT_ID_LENGTH = 36;
const GRANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bytes a live-share data frame adds around its payload. */
export const DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_OVERHEAD_BYTES =
  1 + GRANT_ID_LENGTH + 1 + 22;

/**
 * Largest payload a live-share leg carries in one frame, in either
 * direction: the same as an ordinary data frame, so a desktop's largest
 * sealed session fragment crosses whole. The relay refuses a larger one.
 */
export const DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES =
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES;

/**
 * Largest live-share data frame, header included: 36 bytes over
 * `DEVICE_RELAY_MAX_FRAME_BYTES`, since its header names the grant as well.
 * A host sends and receives frames up to this size; a relay with live share
 * on accepts them.
 */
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

// ---------------------------------------------------------------------------
// Grant revocations (CAN-10166)
// ---------------------------------------------------------------------------

/**
 * One page of the web app's revoked live-share grants, pulled by the relay
 * beside the device list: every live-share token for the grant minted at or
 * before `revokedAt` is refused and its open connections are closed.
 * Paging matches {@link DeviceRelayRevocationsResponseSchema}.
 */
export const DeviceRelayLiveShareRevocationsResponseSchema = z.object({
  revocations: z
    .array(
      z.object({
        grantId: z.uuid(),
        /** Milliseconds since the epoch. */
        revokedAt: z.number().int().nonnegative(),
      }),
    )
    .max(DEVICE_RELAY_REVOCATIONS_PAGE_SIZE),
  nextAfter: z.number().int().nonnegative().nullable(),
});
export type DeviceRelayLiveShareRevocationsResponse = z.infer<
  typeof DeviceRelayLiveShareRevocationsResponseSchema
>;

/**
 * The device revocations endpoint with its last path segment replaced, so
 * the one revocations setting configures every relay-to-web call. A trailing
 * slash and the query string are kept as configured.
 */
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

/** Where the relay pulls grant revocations. */
export function deviceRelayLiveShareRevocationsUrl(
  deviceRevocationsUrl: string,
): string {
  return deviceRelayRevocationsSibling(
    deviceRevocationsUrl,
    'live-share-revocations',
  );
}

/**
 * Where the relay tells the web app that controllable computers registered
 * (CAN-10425), so Bot trigger events queued while they were away are
 * delivered without waiting for the minute sweep. A POST with the
 * revocations bearer secret and a {@link DeviceRelayComputerConnectedRequestSchema}
 * body. Best effort: a lost notice leaves delivery to the sweep.
 */
export function deviceRelayComputerConnectedUrl(
  deviceRevocationsUrl: string,
): string {
  return deviceRelayRevocationsSibling(
    deviceRevocationsUrl,
    'computer-connected',
  );
}

/** Accounts in one computer-connected notice. */
export const DEVICE_RELAY_COMPUTER_CONNECTED_BATCH_MAX = 500;

/** The verified token `userId`s of accounts whose computer registered. */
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
