import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CONFIG_GRANTS } from './operations';

export const CONFIG_PROVIDER_CARRYOVER_PROVIDERS = [
  'claude',
  'codex',
  'cursor',
] as const;

export const CONFIG_PROVIDER_CARRYOVER_ATTENTION_MAX = 500;

export const CONFIG_PROVIDER_CARRYOVER_LABEL_MAX = 4096;

export const CONFIG_PROVIDER_CARRYOVER_GET_ERROR_CODES = [
  'core.config.providerCarryover.unavailable',
] as const;

export const ConfigProviderCarryoverGetParamsSchema = z.strictObject({
  provider: z.enum(CONFIG_PROVIDER_CARRYOVER_PROVIDERS),
});

export type ConfigProviderCarryoverGetParams = z.output<
  typeof ConfigProviderCarryoverGetParamsSchema
>;

const COUNT = z.number().int().min(0);

export const ConfigProviderCarryoverGetResultSchema = z.strictObject({
  provider: z.enum(CONFIG_PROVIDER_CARRYOVER_PROVIDERS),
  skills: COUNT,
  commands: COUNT,
  plugins: COUNT,
  attention: z
    .array(z.string().min(1).max(CONFIG_PROVIDER_CARRYOVER_LABEL_MAX))
    .max(CONFIG_PROVIDER_CARRYOVER_ATTENTION_MAX),
});

export type ConfigProviderCarryoverGetResult = z.output<
  typeof ConfigProviderCarryoverGetResultSchema
>;

export const CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.config.providerCarryover.get': defineCanopyQuery({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.read, CONFIG_GRANTS.write],
      params: ConfigProviderCarryoverGetParamsSchema,
      result: ConfigProviderCarryoverGetResultSchema,
      error: inherentOperationErrorSchema(
        CONFIG_PROVIDER_CARRYOVER_GET_ERROR_CODES,
      ),
    }),
  });
