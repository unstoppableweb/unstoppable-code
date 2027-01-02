export class WorkflowChatSendRefusedError extends Error {
  override readonly name = 'WorkflowChatSendRefusedError';
  readonly code = 'workflow_chat_send_refused';
}

export function workflowSendStopped(): WorkflowChatSendRefusedError {
  return new WorkflowChatSendRefusedError(
    'You stopped this message before it was sent.',
  );
}
