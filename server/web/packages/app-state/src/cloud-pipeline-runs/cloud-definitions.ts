import { z } from 'zod';
import {
  PipelineDefinitionGetResultSchema,
  PipelineDefinitionListResultSchema,
  type PipelineDefinition,
  type PipelineDefinitionListResult,
  type PipelineDefinitionSummary,
} from '@canopy/protocol/canopy-core';
import {
  isRemoteControlPipelineInputPicker,
  type RemoteControlPipelineInputDefinition,
} from '@canopy/protocol/remote-control/shell';
import type { CoreCoworkInvoker } from '../core-cowork/invoker';
import { requestCloud } from './request';

export const CLOUD_RUN_DEFINITION_SOURCES = ['curated', 'shared'] as const;

export function listCloudRunDefinitions(
  invoker: CoreCoworkInvoker,
  { cursor, query }: { readonly cursor?: string; readonly query?: string } = {},
): Promise<PipelineDefinitionListResult> {
  return requestCloud(
    invoker,
    'core.pipeline.definition.list',
    {
      sources: [...CLOUD_RUN_DEFINITION_SOURCES],
      ...(cursor === undefined ? {} : { cursor }),
      ...(query === undefined || query === '' ? {} : { query }),
    },
    PipelineDefinitionListResultSchema,
  );
}

export async function readCloudRunDefinition(
  invoker: CoreCoworkInvoker,
  definitionId: string,
): Promise<PipelineDefinition> {
  const result = await requestCloud(
    invoker,
    'core.pipeline.definition.get',
    { definitionId },
    PipelineDefinitionGetResultSchema,
  );
  return result.definition;
}

export function cloudRunEventName(
  definition: Pick<PipelineDefinitionSummary, 'triggerTypes'>,
): 'dispatch' | 'workflow' | null {
  if (definition.triggerTypes.includes('dispatch')) return 'dispatch';
  if (definition.triggerTypes.includes('workflow')) return 'workflow';
  return null;
}

const InputDefinitionSchema = z.looseObject({
  description: z.string().optional(),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  type: z.string().optional(),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  'hint-hide-ui-option': z.boolean().optional(),
  'hint-picker': z.unknown().optional(),
});

const TriggerInputsSchema = z.looseObject({
  trigger_inputs: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .optional(),
});

type FieldType = NonNullable<RemoteControlPipelineInputDefinition['type']>;
const FIELD_TYPES: readonly FieldType[] = [
  'string',
  'boolean',
  'number',
  'choice',
];

function fieldType(type: string | undefined): FieldType {
  return FIELD_TYPES.find((known) => known === type) ?? 'string';
}

function fieldDefault(
  type: string | undefined,
  value: unknown,
): RemoteControlPipelineInputDefinition['default'] {
  if (value === undefined) return undefined;
  if (type === 'json') return JSON.stringify(value);
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  return JSON.stringify(value);
}

export function cloudRunInputDefinitions(
  definition: Pick<PipelineDefinition, 'normalized' | 'triggerTypes'>,
): Record<string, RemoteControlPipelineInputDefinition> {
  const eventName = cloudRunEventName(definition);
  const parsed = TriggerInputsSchema.safeParse(definition.normalized);
  if (eventName === null || !parsed.success) return {};
  const inputs = parsed.data.trigger_inputs?.[eventName] ?? {};
  return Object.fromEntries(
    Object.entries(inputs).flatMap(([name, raw]) => {
      const read = InputDefinitionSchema.safeParse(raw);
      if (!read.success) return [];
      const input = read.data;
      const fallback = fieldDefault(input.type, input.default);
      const field: RemoteControlPipelineInputDefinition = {
        type: fieldType(input.type),
        ...(input.description === undefined
          ? {}
          : { description: input.description }),
        ...(input.required === undefined ? {} : { required: input.required }),
        ...(fallback === undefined ? {} : { default: fallback }),
        ...(input.options === undefined ? {} : { options: input.options }),
        ...(input.min === undefined ? {} : { min: input.min }),
        ...(input.max === undefined ? {} : { max: input.max }),
        ...(input['hint-hide-ui-option'] === undefined
          ? {}
          : { 'hint-hide-ui-option': input['hint-hide-ui-option'] }),
        ...((input.type === undefined || input.type === 'string') &&
        isRemoteControlPipelineInputPicker(input['hint-picker'])
          ? { 'hint-picker': input['hint-picker'] }
          : {}),
      };
      return [[name, field]];
    }),
  );
}
