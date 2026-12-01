import { isDeviceId } from '@canopy/protocol/device-relay';

export interface ChatPushDataInput {
  type: string;
  /** Server worktree `externalId`. */
  worktreeId: string;
  clientChatId: string;
  /** Relay device id of the computer that uploaded the worktree, if known. */
  computerId?: string | null;
}

/**
 * Builds the FCM/APNs `data` map for a chat push. `computerId` lets the phone
 * open the chat on its computer; it is omitted unless it is a valid relay
 * device id, because data values must be strings and an empty or null value
 * would read as a computer the phone cannot match.
 */
export function chatPushData(input: ChatPushDataInput): Record<string, string> {
  return {
    type: input.type,
    worktreeId: input.worktreeId,
    clientChatId: input.clientChatId,
    ...(isDeviceId(input.computerId) ? { computerId: input.computerId } : {}),
  };
}
