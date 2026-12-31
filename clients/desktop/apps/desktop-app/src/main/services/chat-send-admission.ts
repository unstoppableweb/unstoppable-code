import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { TerminalDrivenChatTab } from '../lib/terminal-driven-chat';

export type ChatSendAdmissionTab = TerminalDrivenChatTab &
  Pick<
    PersistedChatTab,
    'approvalMode' | 'sessionApprovalRules' | 'selectedRepoId'
  >;

export type ChatSendAdmissionCheck = (
  tab: ChatSendAdmissionTab,
) => string | undefined;

export interface ChatSendAdmissionTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
}

const checks = new Map<string, ChatSendAdmissionCheck>();

function admissionKey(target: ChatSendAdmissionTarget): string {
  return [
    target.projectId,
    target.worktreeId,
    target.chatId,
    target.userMessageId,
  ].join('\u0000');
}

export async function withChatSendAdmission<T>(
  target: ChatSendAdmissionTarget,
  check: ChatSendAdmissionCheck,
  send: () => Promise<T>,
): Promise<T> {
  const key = admissionKey(target);
  checks.set(key, check);
  try {
    return await send();
  } finally {
    if (checks.get(key) === check) checks.delete(key);
  }
}

export class ChatSendAdmissionRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ChatSendAdmissionRefusedError';
  }
}

export function chatSendAdmissionCheck(
  target: ChatSendAdmissionTarget,
): ChatSendAdmissionCheck | undefined {
  return checks.get(admissionKey(target));
}
