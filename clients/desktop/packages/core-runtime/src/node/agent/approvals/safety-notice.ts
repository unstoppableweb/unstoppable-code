import { createHash } from 'node:crypto';
import {
  SAFETY_DENIED_COMMAND_MAX_CHARS,
  type ApprovalSafetyDeniedInfo,
  type SafetyDenyReason,
  safetyDeniedMessage,
} from '@canopy/protocol/approvals';
import { redactSecrets } from '@canopy/protocol/secret-redaction';

const TRUNCATED = '\n[truncated]';
const REDACTION_ROOM = 64;

export const SAFETY_NOTICE_COMMAND_NOT_SHOWN = '[command not shown]';

export interface ApprovalSafetyNotice {
  readonly id: string;
  readonly role: 'system';
  readonly timestamp: number;
  readonly blocks: readonly [ApprovalSafetyDeniedInfo];
}

const SAFETY_LABELS: Readonly<Record<SafetyDenyReason, string>> = {
  'force-push': 'force-push',
  'destructive-delete': 'destructive delete',
  'disk-write': 'disk write',
  'unverifiable-command': 'unverifiable command',
};

export const safetyDenialMessage = (reason: SafetyDenyReason): string =>
  safetyDeniedMessage(SAFETY_LABELS[reason]);

export function safetyNoticeId(blocked: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly turn: string;
  readonly toolUseId: string;
  readonly subagentId?: string;
  readonly continuation?: boolean;
}): string {
  const { projectId, worktreeId, chatId, turn, toolUseId } = blocked;
  const hash = createHash('sha256').update(
    JSON.stringify([
      projectId,
      worktreeId,
      chatId,
      turn,
      blocked.subagentId ?? '',
      toolUseId,
      ...(blocked.continuation ? ['continuation'] : []),
    ]),
  );
  return `approval-safety-${hash.digest('hex')}`;
}

export function stableNoticeCommand(command: string): string {
  if (
    command.length <= SAFETY_DENIED_COMMAND_MAX_CHARS &&
    redactSecrets(command) === command
  )
    return command;
  let body = command.endsWith(TRUNCATED)
    ? command.slice(0, -TRUNCATED.length)
    : command;
  for (let pass = 0; pass < 4; pass += 1) {
    body = redactSecrets(body).slice(
      0,
      SAFETY_DENIED_COMMAND_MAX_CHARS - TRUNCATED.length - REDACTION_ROOM,
    );
    const text = body + TRUNCATED;
    if (redactSecrets(text) === text) return text;
  }
  return SAFETY_NOTICE_COMMAND_NOT_SHOWN;
}
