import { APP_ADVISOR_BOT_ID } from '@canopy/agent-actions/families/bots/actions';
import {
  getTriggerInputDefs,
  getTriggerTypes,
  type Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import { scheduleRunEvent } from './schedule-run-event';
import { workflowBotInputs } from './shared-workflow-inputs';

export { SCHEDULE_BOT_GROUP_MESSAGE } from '@canopy/pipeline-interop/schedule-run-event';

function defaultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return '';
}

export function scheduleBotGroupConflict(
  pipeline: Pipeline | null | undefined,
  inputs: ReadonlyMap<string, string>,
): string | undefined {
  if (!pipeline) return undefined;
  const bots = workflowBotInputs(pipeline);
  if (![...bots.values()].some((input) => input.grouped)) return undefined;
  const event =
    scheduleRunEvent(getTriggerTypes(pipeline.on)) === 'workflow'
      ? 'workflow'
      : 'dispatch';
  const definitions = getTriggerInputDefs(pipeline.on, event) ?? {};
  for (const [key, input] of bots) {
    if (!input.grouped) continue;
    const value =
      inputs.get(key)?.trim() || defaultText(definitions[key]?.default).trim();
    if (value !== '' && value !== APP_ADVISOR_BOT_ID) return key;
  }
  return undefined;
}

export function pipelineGroupsBotEntries(
  pipeline: Pipeline | null | undefined,
): boolean {
  return [...workflowBotInputs(pipeline ?? null).values()].some(
    (input) => input.grouped,
  );
}
