import type { AgentProviderType } from '@canopy/desktop-shared/types';

const AGENT_PROVIDER_TYPES: Record<AgentProviderType, true> = {
  claude: true,
  codex: true,
  ollama: true,
  cursor: true,
  opencode: true,
  copilot: true,
  antigravity: true,
};

const AGENT_PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(
  Object.keys(AGENT_PROVIDER_TYPES),
);

export function isAgentProviderType(value: string): value is AgentProviderType {
  return AGENT_PROVIDER_TYPE_SET.has(value);
}
