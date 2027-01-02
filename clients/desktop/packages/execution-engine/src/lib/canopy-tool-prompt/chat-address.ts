export type AgentChatAddress =
  | {
      readonly projectId: string;
      readonly taskId: string;
      readonly chatId: string;
    }
  | {
      readonly botId: string;
      readonly taskId: string;
      readonly chatId: string;
    };

export function formatChatAddress(address: AgentChatAddress): string {
  const owner =
    'botId' in address
      ? `botId ${JSON.stringify(address.botId)}`
      : `projectId ${JSON.stringify(address.projectId)}`;
  return `${owner}, taskId ${JSON.stringify(address.taskId)}, chatId ${JSON.stringify(address.chatId)}`;
}

export function chatAddressPrompt(address: AgentChatAddress): string {
  return `This chat's own address: ${formatChatAddress(address)}. Use these IDs when an action needs this chat's project, task or chat. This address is current: it replaces any different address for this chat named earlier in the conversation.`;
}
