import { z } from 'zod';
import { DEVICE_ID_PATTERN } from '../../../device-relay/device-id';
import { decodeCanonicalBase64url } from '../../../remote-control/security';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '../workspaceRecords/registry';

export const CORE_REMOTE_CONTROL_HOST_GRANTS = {
  setup: 'core.remoteControl.host.setup',
  appName: 'core.remoteControl.host.appName',
} as const;

export const CORE_REMOTE_CONTROL_HOST_ERROR_CODES = {
  storeUnavailable: 'core.remoteControl.host.storeUnavailable',
  keyUnavailable: 'core.remoteControl.host.keyUnavailable',
  notEnabled: 'core.remoteControl.host.notEnabled',
  desktopHostPresent: 'core.remoteControl.host.desktopHostPresent',
  platformUnsupported: 'core.remoteControl.host.platformUnsupported',
} as const;

export const CORE_REMOTE_CONTROL_HOST_PAIRING_WINDOW_MS = 10 * 60_000;
export const CORE_REMOTE_CONTROL_HOST_MAX_PAIRING_WORKSPACES = 64;
export const CORE_REMOTE_CONTROL_HOST_MAX_DEVICES = 64;
export const REMOTE_CONTROL_COMPUTER_NAME_MAX_LENGTH = 64;

const REFUSED_NAME_CHARACTERS =
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\uFFF9-\uFFFB]|(?![\u180E\u200C\u200D\p{Variation_Selector}\u{E0020}-\u{E007F}])\p{Default_Ignorable_Code_Point}/u;
const VISIBLE_NAME_CHARACTER = /(?![\u2800\u{1D159}])[\p{L}\p{N}\p{P}\p{S}]/u;

export function cleanRemoteControlComputerName(typed: string): string | null {
  const trimmed = typed.trim();
  if (REFUSED_NAME_CHARACTERS.test(trimmed)) return null;
  const name = trimmed.normalize('NFC').replace(/\s+/gu, ' ');
  return name.length <= REMOTE_CONTROL_COMPUTER_NAME_MAX_LENGTH &&
    VISIBLE_NAME_CHARACTER.test(name)
    ? name
    : null;
}

const isoInstant = z.iso.datetime({ offset: true });
const deviceId = z
  .string()
  .regex(DEVICE_ID_PATTERN)
  .refine(
    (value) => decodeCanonicalBase64url(value, 16) !== null,
    'Expected a canonical device ID',
  );
const publicKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .refine(
    (value) => decodeCanonicalBase64url(value, 32) !== null,
    'Expected a canonical public key',
  );
const pairingSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const workspaceIds = z
  .array(CoreWorkspaceRecordsWorkspaceIdSchema)
  .max(CORE_REMOTE_CONTROL_HOST_MAX_PAIRING_WORKSPACES)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    'Expected each project once',
  );

export const CoreRemoteControlHostIdentitySchema = z.strictObject({
  deviceId,
  publicKey,
});
export type CoreRemoteControlHostIdentity = z.output<
  typeof CoreRemoteControlHostIdentitySchema
>;

export const CoreRemoteControlHostDeviceSchema = z.strictObject({
  deviceId,
  publicKey,
  label: z.string().min(1).max(128).nullable(),
  pairedAt: isoInstant,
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

export const CoreRemoteControlHostFileSchema =
  CoreRemoteControlHostFileFieldsSchema.refine(
    hostListConsistent,
    'Expected a host list whose fields agree',
  );
export type CoreRemoteControlHostFile = z.output<
  typeof CoreRemoteControlHostFileSchema
>;

export const CORE_REMOTE_CONTROL_HOST_STATUS_SCHEMA_REVISION = 3;

export const CORE_REMOTE_CONTROL_HOST_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.remoteControl.host.status':
    CORE_REMOTE_CONTROL_HOST_STATUS_SCHEMA_REVISION,
};

export const CoreRemoteControlHostRelayStateSchema = z.enum([
  'off',
  'unavailable',
  'connected',
]);
export type CoreRemoteControlHostRelayState = z.output<
  typeof CoreRemoteControlHostRelayStateSchema
>;

export const CoreRemoteControlHostStatusParamsSchema = z.strictObject({
  revision: z
    .literal([2, CORE_REMOTE_CONTROL_HOST_STATUS_SCHEMA_REVISION])
    .optional(),
});

export const CoreRemoteControlHostStatusResultSchema = z.strictObject({
  enabled: z.boolean(),
  host: CoreRemoteControlHostIdentitySchema.nullable(),
  devices: z.number().int().min(0).max(CORE_REMOTE_CONTROL_HOST_MAX_DEVICES),
  pairingExpiresAt: isoInstant.nullable(),
  relay: CoreRemoteControlHostRelayStateSchema.optional(),
  desktopApp: z.boolean().optional(),
});
export type CoreRemoteControlHostStatusResult = z.output<
  typeof CoreRemoteControlHostStatusResultSchema
>;

export const CoreRemoteControlHostEnableResultSchema = z.strictObject({
  host: CoreRemoteControlHostIdentitySchema,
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

export const CoreRemoteControlHostPairingCreateResultSchema = z.strictObject({
  deviceId,
  secret: pairingSecret,
  expiresAt: isoInstant,
});
export type CoreRemoteControlHostPairingCreateResult = z.output<
  typeof CoreRemoteControlHostPairingCreateResultSchema
>;

export const CoreRemoteControlHostNameSchema = z
  .string()
  .min(1)
  .max(REMOTE_CONTROL_COMPUTER_NAME_MAX_LENGTH)
  .refine(
    (name) => cleanRemoteControlComputerName(name) === name,
    'Expected a computer name without extra spaces or hidden characters',
  );

export const CoreRemoteControlHostNameFileSchema = z.strictObject({
  version: z.literal(1),
  name: CoreRemoteControlHostNameSchema.nullable(),
});
export type CoreRemoteControlHostNameFile = z.output<
  typeof CoreRemoteControlHostNameFileSchema
>;

export const CoreRemoteControlHostNameResultSchema = z.strictObject({
  name: CoreRemoteControlHostNameSchema.nullable(),
  hostName: z.string().min(1).max(120),
  problem: z.enum(['unreadable', 'desktop_app']).nullable(),
});
export type CoreRemoteControlHostNameResult = z.output<
  typeof CoreRemoteControlHostNameResultSchema
>;

const errors = inherentOperationErrorSchema([
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
]);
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
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: CoreRemoteControlHostStatusParamsSchema,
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
    'core.remoteControl.host.name.get': defineCanopyQuery({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: z.strictObject({}),
      result: CoreRemoteControlHostNameResultSchema,
      error: errors,
    }),
  });

export const CORE_REMOTE_CONTROL_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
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
      idempotency: 'none',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: CoreRemoteControlHostPairingCreateParamsSchema,
      result: CoreRemoteControlHostPairingCreateResultSchema,
      error: inherentOperationErrorSchema([
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.notEnabled,
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.desktopHostPresent,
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
    'core.remoteControl.host.name.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.setup],
      params: z.strictObject({
        name: CoreRemoteControlHostNameSchema.nullable(),
      }),
      result: CoreRemoteControlHostNameResultSchema,
      error: inherentOperationErrorSchema([
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
        CANOPY_OUTCOME_UNKNOWN_CODE,
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.desktopHostPresent,
        CORE_REMOTE_CONTROL_HOST_ERROR_CODES.platformUnsupported,
      ]),
    }),
    'core.remoteControl.host.appName.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.appName],
      params: z.strictObject({
        name: CoreRemoteControlHostNameSchema.nullable(),
      }),
      result: CoreRemoteControlHostNameResultSchema,
      error: writeErrors,
    }),
  });

export const CORE_REMOTE_CONTROL_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.remoteControl.host.appName.events': defineCanopyStream({
      plane: 'core',
      domain: 'remoteControl',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_REMOTE_CONTROL_HOST_GRANTS.appName],
      params: z.strictObject({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CoreRemoteControlHostNameResultSchema,
      end: CanopyStreamEndSchema.extend({ error: errors.nullable() }),
      error: errors,
    }),
  });
