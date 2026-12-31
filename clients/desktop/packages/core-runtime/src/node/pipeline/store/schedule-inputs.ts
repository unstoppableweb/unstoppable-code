import type {
  Pipeline,
  PipelineInputDef,
} from '@canopy/pipeline-interop/document';
import {
  pipelineFixedIds,
  pipelineInputUses,
} from '@canopy/pipeline-interop/input-pickers';
import { normalizePipeline } from '@canopy/pipeline-interop/normalize-pipeline';
import { getNormalizedTriggerInputDefs } from '@canopy/pipeline-interop/pipeline-inputs';
import type { ServedSchedulableWorkflowInput } from '@canopy/protocol/automations/schedule-manage';
import type { PickedInput } from '../../automation/paired-schedule';

function defaultValue({
  type,
  default: value,
}: PipelineInputDef): ServedSchedulableWorkflowInput['default'] {
  if (value === undefined) return undefined;
  if (type === 'json') return JSON.stringify(value);
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
    ? value
    : undefined;
}

function scheduleInput(
  name: string,
  definition: PipelineInputDef,
): ServedSchedulableWorkflowInput {
  const { description, options, min, max } = definition;
  const value = defaultValue(definition);
  const hidden = definition['hint-hide-ui-option'];
  const picker = definition['hint-picker'];
  return {
    name,
    type: definition.type ?? 'string',
    required: definition.required === true && definition.default === undefined,
    ...(typeof description === 'string' && { description }),
    ...(value !== undefined && { default: value }),
    ...(options !== undefined && { options }),
    ...(min !== undefined && { min }),
    ...(max !== undefined && { max }),
    ...(hidden !== undefined && { 'hint-hide-ui-option': hidden }),
    ...(picker !== undefined && { 'hint-picker': picker }),
  };
}

export function scheduleInputs(
  content: Pipeline,
): ServedSchedulableWorkflowInput[] {
  const definitions = getNormalizedTriggerInputDefs(
    normalizePipeline(content),
    'dispatch',
  );
  return Object.entries(definitions ?? {}).map(([name, definition]) =>
    scheduleInput(name, definition),
  );
}

export function pickedInputs(content: Pipeline): readonly PickedInput[] {
  const inputs = scheduleInputs(content);
  const defaults = new Map(
    inputs.map(({ name, default: value }) => [name, value]),
  );
  const pick = (input: string, picker: PickedInput['picker']): PickedInput => {
    const value = picker === 'unknown' ? undefined : defaults.get(input);
    return { picker, input, ...(typeof value === 'string' && { value }) };
  };
  return [
    ...inputs.flatMap(({ name, 'hint-picker': picker }) =>
      picker === undefined ? [] : [pick(name, picker)],
    ),
    ...pipelineInputUses(
      content,
      inputs.map(({ name }) => name),
    ).map(([input, use]) => pick(input, use)),
    ...pipelineFixedIds(content).map(([value, picker]) => ({ picker, value })),
  ];
}
