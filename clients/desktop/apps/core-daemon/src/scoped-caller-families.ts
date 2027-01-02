import { APPROVAL_PENDING_SCOPED_FAMILIES } from '@canopy/core-runtime/node/agent/approvals/daemon-approval-pending-module';

export const SCOPED_CALLER_FAMILIES = {
  send: 'core.chat.scoped.send',
  launch: 'core.chat.scoped.launch',
  stop: 'core.chat.scoped.stop',
  answer: 'core.chat.scoped.answer',
  events: 'core.chat.scoped.events',
  history: 'core.chat.scoped.history',
  approvalRead: APPROVAL_PENDING_SCOPED_FAMILIES.read,
  approvalRespond: APPROVAL_PENDING_SCOPED_FAMILIES.respond,
} as const;

const REVOKE_NOTICE_SUFFIX = '-revoke-error';

export function revokeNoticeId(messageId: string): string {
  return `${messageId}${REVOKE_NOTICE_SUFFIX}`;
}

export function isRevokeNoticeId(messageId: string): boolean {
  return messageId.endsWith(REVOKE_NOTICE_SUFFIX);
}

export type ScopedCallerFamily =
  (typeof SCOPED_CALLER_FAMILIES)[keyof typeof SCOPED_CALLER_FAMILIES];

export const SCOPED_CALLER_MAX_UNLAUNCHED = 4;

export function sentByScopedCaller(
  messages:
    | readonly { readonly id: string; readonly scopedCaller?: true }[]
    | undefined,
  messageId: string,
): boolean {
  return (
    messages?.some(
      ({ id, scopedCaller }) => id === messageId && scopedCaller === true,
    ) === true
  );
}
