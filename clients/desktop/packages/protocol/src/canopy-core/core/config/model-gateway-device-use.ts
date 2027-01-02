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

export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS = {
  read: 'core.config.modelGatewayDeviceUse.read',
  write: 'core.config.modelGatewayDeviceUse.write',
} as const;

export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_OPERATIONS = [
  'core.config.modelGatewayDeviceUse.get',
  'core.config.modelGatewayDeviceUse.set',
] as const;

export const MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS = 1000;

export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_ERROR_CODES = [
  'core.config.modelGatewayDeviceUse.unavailable',
  'core.config.modelGatewayDeviceUse.saveFailed',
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

export const CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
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
