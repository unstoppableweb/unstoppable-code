import { codexSpeedFastMode } from '@canopy/protocol/agent-model-config';
import {
  modelConfigForProviderSupportsFastMode,
  type AgentProviderType,
  type ResolvedAgentModelConfig,
} from '@canopy/desktop-shared/types';
import {
  quickTurnSpeed,
  quickTurnThinkingLevel,
} from '@canopy/core-runtime/node/chat/quick-turn';

export {
  applyQuickTurnModel,
  applyQuickTurnThinking,
} from '@canopy/core-runtime/node/chat/quick-turn';

export function quickTurnModelConfig(
  chat: ResolvedAgentModelConfig,
  provider: AgentProviderType,
): ResolvedAgentModelConfig {
  const thinkingLevel = quickTurnThinkingLevel(chat.thinkingLevel);
  const speed = modelConfigForProviderSupportsFastMode(provider)
    ? quickTurnSpeed(chat.speed)
    : chat.speed;
  return { ...chat, thinkingLevel, speed, fastMode: codexSpeedFastMode(speed) };
}
