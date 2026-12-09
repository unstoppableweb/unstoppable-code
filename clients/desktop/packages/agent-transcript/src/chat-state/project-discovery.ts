export type RuntimeState =
  | 'idle'
  | 'running'
  | 'queued'
  | 'interrupted'
  | 'error'
  | 'unknown';

export type ProjectChatAddress = {
  projectId: string;
  taskId: string;
  chatId: string;
};
