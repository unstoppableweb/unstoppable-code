import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CANOPY_NOT_ADMITTED_CODE } from '../../errors';
import { CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS } from './local-model-gateway';
import { inherentOperationErrorSchema } from '../shared';

/*
 * `core.config.modelGatewayDeviceUse.{get,set}` (CAN-9913): "Use on this
 * computer" opt-outs for the signed-in account's Personal AI gateway
 * (CAN-7657 / CAN-7644). Stored solely by core-daemon in
 * `<data>/model-gateway-device-use.json` (version 1). A Personal organization
 * listed in `offOrganizationIds` is opted out on this computer; absence means
 * the gateway is on.
 *
 * Daemon-only: never registered in Electron main's in-process dispatcher.
 * Grants are issued only to the launching desktop's proven peer, never to
 * ordinary same-user peers, renderer windows, or remote clients.
 */

export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS = {
  read: 'core.config.modelGatewayDeviceUse.read',
  write: 'core.config.modelGatewayDeviceUse.write',
} as const;

export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_OPERATIONS = [
  'core.config.modelGatewayDeviceUse.get',
  'core.config.modelGatewayDeviceUse.set',
] as const;

/** Hard cap on stored opt-out organization UUIDs to keep disk and wire payloads bounded. */
export const MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS = 1000;

export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_ERROR_CODES = [
  /** The device opt-out store is unavailable or its target is not a regular file. */
  'core.config.modelGatewayDeviceUse.unavailable',
  /** Persisting the updated opt-out set failed. */
  'core.config.modelGatewayDeviceUse.saveFailed',
  /** Adding another opt-out would exceed MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS. */
  'core.config.modelGatewayDeviceUse.limitExceeded',
  CANOPY_NOT_ADMITTED_CODE,
] as const;

export const CoreConfigModelGatewayDeviceUseGetParamsSchema = z.strictObject(
  {},
);
export type CoreConfigModelGatewayDeviceUseGetParams = z.output<
  typeof CoreConfigModelGatewayDeviceUseGetParamsSchema
>;

export const CoreConfigModelGatewayDeviceUseGetResultSchema = z.strictObject({
  offOrganizationIds: z.array(z.uuid()).max(MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS),
});
export type CoreConfigModelGatewayDeviceUseGetResult = z.output<
  typeof CoreConfigModelGatewayDeviceUseGetResultSchema
>;

export const CoreConfigModelGatewayDeviceUseSetParamsSchema = z.strictObject({
  organizationId: z.uuid(),
  used: z.boolean(),
});
export type CoreConfigModelGatewayDeviceUseSetParams = z.output<
  typeof CoreConfigModelGatewayDeviceUseSetParamsSchema
>;

export const CoreConfigModelGatewayDeviceUseSetResultSchema = z.strictObject({
  changed: z.boolean(),
  offOrganizationIds: z.array(z.uuid()).max(MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS),
});
export type CoreConfigModelGatewayDeviceUseSetResult = z.output<
  typeof CoreConfigModelGatewayDeviceUseSetResultSchema
>;

export const CoreConfigModelGatewayDeviceUseErrorSchema =
  inherentOperationErrorSchema(
    CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_ERROR_CODES,
  );

/** Daemon-only; never in Electron main's in-process registry. */
export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    // The device module also serves local configuration from the secure root.
    // These queries retain their own grant and never enter the public registry.
    ...CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS,
    'core.config.modelGatewayDeviceUse.get': defineCanopyQuery({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.read],
      params: CoreConfigModelGatewayDeviceUseGetParamsSchema,
      result: CoreConfigModelGatewayDeviceUseGetResultSchema,
      error: CoreConfigModelGatewayDeviceUseErrorSchema,
    }),
  });

/** Daemon-only; never in Electron main's in-process registry. */
export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.modelGatewayDeviceUse.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.write],
      params: CoreConfigModelGatewayDeviceUseSetParamsSchema,
      result: CoreConfigModelGatewayDeviceUseSetResultSchema,
      error: CoreConfigModelGatewayDeviceUseErrorSchema,
    }),
  });
