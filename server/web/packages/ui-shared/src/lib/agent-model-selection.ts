import {
  isValidSharedAgentModelId,
  parseAgentRouteModelId,
} from '@canopy/protocol/agents';

export function selectedAgentId(
  selection: string | undefined,
): string | undefined {
  if (!selection) return undefined;
  return (
    parseAgentRouteModelId(selection)?.agentId ??
    (isValidSharedAgentModelId(selection) ? selection : undefined)
  );
}

export const UNAVAILABLE_MODEL_PRESET_REASON =
  "This model preset is unavailable because its base model isn't registered on the desktop app.";
