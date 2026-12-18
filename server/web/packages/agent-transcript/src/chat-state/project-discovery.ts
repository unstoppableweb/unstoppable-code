export type RuntimeState =
  | 'idle'
  | 'running'
  | 'queued'
  | 'interrupted'
  | 'error'
  | 'unknown';

export type { ProjectChatAddress } from '@canopy/protocol/app-advisor-watchers/chat-watchers';
