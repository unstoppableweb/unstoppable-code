import { z } from 'zod';
import { DEVICE_ID_PATTERN } from '../../../device-relay/device-id';
import { decodeCanonicalBase64url } from '../../../remote-control/security';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '../workspaceRecords/registry';

/**
 * Remote Control set up on a computer without the desktop app (CAN-10761):
 * a server the user reaches only through the CLI. Core owns the host's
 * identity, whether it accepts browsers, the one pending pairing and the
 * paired devices; served by core-daemon (`remote_control_host`).
 *
 * The host's Ed25519 key is generated in the daemon vault
 * (`remote-control-host-key`) and never leaves the daemon: no operation
 * returns it, only its device ID and public key. It is never the desktop's
 * key (`remote-control-device-key`), which Electron main keeps.
 *
 * One grant, held only by a leased caller that is neither a window nor the
 * launching desktop's proven peer: the CLI. The desktop app keeps its own
 * Remote Control host in Electron main and never calls these.
 */

export const CORE_REMOTE_CONTROL_HOST_GRANTS = {
  setup: 'core.remoteControl.host.setup',
} as const;

export const CORE_REMOTE_CONTROL_HOST_ERROR_CODES = {
  /** The host's list can't be read: damaged, or written by a newer build. */
  storeUnavailable: 'core.remoteControl.host.storeUnavailable',
  /** The daemon vault can't keep the host key on this computer now. */
  keyUnavailable: 'core.remoteControl.host.keyUnavailable',
  /** Pairing needs Remote Control turned on first. */
  notEnabled: 'core.remoteControl.host.notEnabled',
  /** The desktop app on this computer already keeps its own Remote Control. */
  desktopHostPresent: 'core.remoteControl.host.desktopHostPresent',
  /** This platform can't keep the host list owner-only yet (Windows). */
  platformUnsupported: 'core.remoteControl.host.platformUnsupported',
} as const;

/** How long a pairing link stays usable, as on the desktop. */
export const CORE_REMOTE_CONTROL_HOST_PAIRING_WINDOW_MS = 10 * 60_000;
/** The most projects one pairing may open. */
export const CORE_REMOTE_CONTROL_HOST_MAX_PAIRING_WORKSPACES = 64;
/** The most devices one host keeps paired. */
export const CORE_REMOTE_CONTROL_HOST_MAX_DEVICES = 64;

const isoInstant = z.iso.datetime({ offset: true });
/**
 * 16 bytes in canonical base64url (unused trailing bits zero), so two equal
 * IDs are always equal strings.
 */
const deviceId = z
  .string()
  .regex(DEVICE_ID_PATTERN)
  .refine(
    (value) => decodeCanonicalBase64url(value, 16) !== null,
    'Expected a canonical device ID',
  );
/** A raw 32-byte Ed25519 public key, canonical base64url without padding. */
const publicKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .refine(
    (value) => decodeCanonicalBase64url(value, 32) !== null,
    'Expected a canonical public key',
  );
/** A 32-byte pairing secret, base64url without padding. */
const pairingSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const workspaceIds = z
  .array(CoreWorkspaceRecordsWorkspaceIdSchema)
  .max(CORE_REMOTE_CONTROL_HOST_MAX_PAIRING_WORKSPACES)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    'Expected each project once',
  );

/** This computer as browsers see it: public, derived from the vault key. */
export const CoreRemoteControlHostIdentitySchema = z.strictObject({
  deviceId,
  publicKey,
});
export type CoreRemoteControlHostIdentity = z.output<
  typeof CoreRemoteControlHostIdentitySchema
>;

/** One paired browser, as the host's list keeps it. */
export const CoreRemoteControlHostDeviceSchema = z.strictObject({
  deviceId,
  publicKey,
  label: z.string().min(1).max(128).nullable(),
  pairedAt: isoInstant,
  /** The projects this device may open; none means none. */
  workspaceIds,
});
export type CoreRemoteControlHostDevice = z.output<
  typeof CoreRemoteControlHostDeviceSchema
>;

const CoreRemoteControlHostFileFieldsSchema = z.strictObject({
  version: z.literal(1),
  enabled: z.boolean(),
  host: CoreRemoteControlHostIdentitySchema.extend({
    createdAt: isoInstant,
  })
    .strict()
    .nullable(),
  devices: z
    .array(CoreRemoteControlHostDeviceSchema)
    .max(CORE_REMOTE_CONTROL_HOST_MAX_DEVICES),
});

/**
 * The cross-field rules every list core-daemon writes keeps:
 * - a list that is on, or names paired devices, has an identity;
 * - no public key appears twice, the host's included: each paired device
 *   appears once, and none is the host itself.
 * Every device ID and key is canonical, so equal strings are equal bytes.
 * The store also checks that each device ID is the one its key derives
 * (that needs SHA-256, which this browser-safe schema doesn't load), so no
 * device ID repeats either. A pending pairing is never stored (it lives in
 * memory only), so it has no rule here.
 */
function hostListConsistent(
  file: z.output<typeof CoreRemoteControlHostFileFieldsSchema>,
): boolean {
  if (file.host === null) return !file.enabled && file.devices.length === 0;
  const keys = new Set([file.host.publicKey]);
  for (const device of file.devices) {
    if (keys.has(device.publicKey)) return false;
    keys.add(device.publicKey);
  }
  return true;
}

/**
 * The host's list on disk (`<dataRoot>/remote-control/host.json`). The key
 * itself is in the vault; this keeps only what is public. A list that breaks
 * one of its cross-field rules fails closed like a damaged one: nothing is
 * served from it and nothing overwrites it.
 */
export const CoreRemoteControlHostFileSchema =
  CoreRemoteControlHostFileFieldsSchema.refine(
    hostListConsistent,
    'Expected a host list whose fields agree',
  );
export type CoreRemoteControlHostFile = z.output<
  typeof CoreRemoteControlHostFileSchema
>;

export const CoreRemoteControlHostStatusResultSchema = z.strictObject({
  enabled: z.boolean(),
  host: CoreRemoteControlHostIdentitySchema.nullable(),
  devices: z.number().int().min(0).max(CORE_REMOTE_CONTROL_HOST_MAX_DEVICES),
  /** When the pending pairing link stops working; null when there is none. */
  pairingExpiresAt: isoInstant.nullable(),
});
export type CoreRemoteControlHostStatusResult = z.output<
  typeof CoreRemoteControlHostStatusResultSchema
>;

export const CoreRemoteControlHostEnableResultSchema = z.strictObject({
  host: CoreRemoteControlHostIdentitySchema,
  /**
   * `created`: the first key; `existing`: the key already kept;
   * `replaced`: the vault no longer held the key, so a new one was made and
   * the devices paired with the old one were removed.
   */
  identity: z.enum(['created', 'existing', 'replaced']),
});
export type CoreRemoteControlHostEnableResult = z.output<
  typeof CoreRemoteControlHostEnableResultSchema
>;

export const CoreRemoteControlHostPairingCreateParamsSchema = z.strictObject({
  workspaceIds: workspaceIds.optional(),
});
export type CoreRemoteControlHostPairingCreateParams = z.output<
  typeof CoreRemoteControlHostPairingCreateParamsSchema
>;

/**
 * The one pending pairing: single use, ten minutes, replacing any earlier
 * one. The secret exists only in the daemon's memory and in this answer;
 * the CLI turns it into the `/portal/pair` link.
 */
export const CoreRemoteControlHostPairingCreateResultSchema = z.strictObject({
  deviceId,
  secret: pairingSecret,
  expiresAt: isoInstant,
});
export type CoreRemoteControlHostPairingCreateResult = z.output<
  typeof CoreRemoteControlHostPairingCreateResultSchema
>;

const errors = inherentOperationErrorSchema([
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
]);
/**
 * A change that has started writing the host list may have landed: a lost
 * lease, closed connection or deadline after that, or a list in place whose folder
 * flush failed, is answered `core.runtime.outcomeUnknown` (the caller reads
 * status again).
 */
const writeErrors = inherentOperationErrorSchema([
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
  CANOPY_OUTCOME_UNKNOWN_CODE,
]);
const keyErrors = inherentOperationErrorSchema([
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES.keyUnavailable,
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES.desktopHostPresent,
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES.platformUnsupported,
]);

export const CORE_REMOTE_CONTROL_HOST_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.remoteControl.host.status': defineCanopyQuery({
      plane: 'core',
      domain: 'remoteControl',
      // 2: the result also requires devices and pairingExpiresAt (CAN-10761
      // PR1b). Version 1 was never released.
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: z.strictObject({}),
      result: CoreRemoteControlHostStatusResultSchema,
      error: errors,
    }),
    'core.remoteControl.host.devices.list': defineCanopyQuery({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: z.strictObject({}),
      result: z.strictObject({
        devices: z
          .array(CoreRemoteControlHostDeviceSchema)
          .max(CORE_REMOTE_CONTROL_HOST_MAX_DEVICES),
      }),
      error: errors,
    }),
  });

export const CORE_REMOTE_CONTROL_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    /** Idempotent: makes the host key once, then turns incoming on. */
    'core.remoteControl.host.enable': defineCanopyInstruction({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: z.strictObject({}),
      result: CoreRemoteControlHostEnableResultSchema,
      error: keyErrors,
    }),
    /** Turns incoming off and ends the pending pairing; keeps the key and devices. */
    'core.remoteControl.host.disable': defineCanopyInstruction({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: z.strictObject({}),
      result: z.strictObject({ changed: z.boolean() }),
      error: writeErrors,
    }),
    'core.remoteControl.host.pairing.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      // Never replayed: each call mints a new secret and ends the earlier link.
      idempotency: 'none',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: CoreRemoteControlHostPairingCreateParamsSchema,
      result: CoreRemoteControlHostPairingCreateResultSchema,
      // Outcome unknown: a deadline or lease loss after the new pairing
      // opened, which has ended the earlier link (the caller reads status).
      error: inherentOperationErrorSchema([
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.notEnabled,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
    }),
    'core.remoteControl.host.devices.revoke': defineCanopyInstruction({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: z.strictObject({ deviceId }),
      result: z.strictObject({ removed: z.boolean() }),
      error: writeErrors,
    }),
  });
