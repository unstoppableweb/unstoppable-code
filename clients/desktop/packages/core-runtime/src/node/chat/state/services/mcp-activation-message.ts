import type { PersistedChatMessage } from '@canopy/agent-transcript/types';

export function isMcpActivationMessage(message: PersistedChatMessage): boolean {
  return (
    /^mcp-activation-[a-f0-9]{24}$/.test(message.id) ||
    message.blocks.some((block) => block.type === 'mcp_activation')
  );
}
