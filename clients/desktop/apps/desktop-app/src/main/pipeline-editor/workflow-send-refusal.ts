/** A workflow send turned away before the prompt is written. */
export class WorkflowChatSendRefusedError extends Error {
  override readonly name = 'WorkflowChatSendRefusedError';
  readonly code = 'workflow_chat_send_refused';
}
