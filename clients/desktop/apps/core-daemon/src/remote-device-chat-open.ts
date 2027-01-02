import type { SCOPED_CALLER_FAMILIES } from './scoped-caller-families';

export type RemoteDeviceChatGroup =
  | 'create'
  | keyof typeof SCOPED_CALLER_FAMILIES;

export const REMOTE_DEVICE_OPEN_CHAT_GROUPS: ReadonlySet<RemoteDeviceChatGroup> =
  new Set(['stop', 'history', 'events', 'approvalRead']);
