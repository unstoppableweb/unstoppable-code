export function isUserTurnBoundary(message: {
  role: string;
  blocks: readonly {
    type: string;
    asyncQuestionAnswer?: { startsTurn: boolean };
    steering?: { startsTurn: boolean };
  }[];
}): boolean {
  return (
    message.role === 'user' &&
    !(
      message.blocks.length > 0 &&
      message.blocks.every((block) => block.type === 'tool_result')
    ) &&
    !message.blocks.some(
      (block) =>
        block.type === 'text' &&
        (block.asyncQuestionAnswer?.startsTurn === false ||
          block.steering?.startsTurn === false),
    )
  );
}

export function unsentPromptErrorId(userMessageId: string): string {
  return `${userMessageId}-send-error`;
}

export function codexSettingsQuestionId(userMessageId: string): string {
  return `${userMessageId}:codex-settings`;
}

export function unacceptedTurnTimerId(userMessageId: string): string {
  return `${userMessageId}-turn-timer`;
}

export function isRootUserTurnBoundary(
  message: Parameters<typeof isUserTurnBoundary>[0] & {
    parentBlockId?: string;
    parentToolUseId?: string;
  },
): boolean {
  return (
    !message.parentBlockId &&
    !message.parentToolUseId &&
    isUserTurnBoundary(message)
  );
}
