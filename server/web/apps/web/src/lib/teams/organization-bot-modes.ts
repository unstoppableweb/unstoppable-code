import {
  orgBotModePolicyFromConfig,
  type BotMode,
} from '@canopy/protocol/bots';

export interface OrganizationBotModes {
  botDefaultMode: BotMode | null;
  botMaxMode: BotMode | null;
}

export function organizationBotModes(
  config: { botDefaultMode: string | null; botMaxMode: string | null } | null,
): OrganizationBotModes {
  const { defaultMode, maxMode } = orgBotModePolicyFromConfig(config ?? {});
  return { botDefaultMode: defaultMode, botMaxMode: maxMode };
}
