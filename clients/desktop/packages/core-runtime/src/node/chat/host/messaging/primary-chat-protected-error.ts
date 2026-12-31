import {
  PRIMARY_CHAT_PROTECTED_CODE,
  type PrimaryChatProtectedOperation,
  type PrimaryChatRefusal,
} from '@canopy/protocol/chat-targets';

/**
 * Thrown by chat paths outside `ChatStateService.command()` (copies, moves,
 * compatibility writes, Work Entry archive) when they would remove, archive,
 * fork, close, move or auto-archive a Primary chat. Commands answer with
 * `outcome: 'rejected'` and the same `refusal` instead.
 */
export class PrimaryChatProtectedError extends Error {
  readonly code = PRIMARY_CHAT_PROTECTED_CODE;
  readonly refusal: PrimaryChatRefusal;

  constructor(
    readonly operation: PrimaryChatProtectedOperation,
    message: string = primaryChatProtectedMessage(operation),
  ) {
    super(message);
    this.name = 'PrimaryChatProtectedError';
    this.refusal = { code: PRIMARY_CHAT_PROTECTED_CODE, operation };
  }
}

const OPERATION_LABEL: Record<PrimaryChatProtectedOperation, string> = {
  delete: 'deleted',
  archive: 'archived',
  fork: 'forked',
  close: 'closed',
  move: 'moved',
  auto_archive: 'auto-archived',
};

/** One sentence for the free-text `reason` beside the typed refusal. */
export function primaryChatProtectedMessage(
  operation: PrimaryChatProtectedOperation,
): string {
  return `A Bot's Primary chat cannot be ${OPERATION_LABEL[operation]}.`;
}
