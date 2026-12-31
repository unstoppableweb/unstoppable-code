import { isDeviceId } from '@canopy/protocol/device-relay';

export interface ChatPushDataInput {
  type: string;
  worktreeId: string;
  clientChatId: string;
  computerId?: string | null;
}

export function chatPushData(input: ChatPushDataInput): Record<string, string> {
  return {
    type: input.type,
    worktreeId: input.worktreeId,
    clientChatId: input.clientChatId,
    ...(isDeviceId(input.computerId) ? { computerId: input.computerId } : {}),
  };
}
