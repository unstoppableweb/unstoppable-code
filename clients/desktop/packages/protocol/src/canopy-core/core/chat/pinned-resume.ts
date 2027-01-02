export const CORE_CHAT_PINNED_RESUME_REFUSALS = [
  'billing_pinned_connection_unavailable',
  'billing_pinned_connection_ai_credits',
  'billing_pinned_connection_own_login',
  'billing_pinned_connection_elsewhere',
  'billing_pinned_connection_unserved',
] as const;
export type CoreChatPinnedResumeRefusal =
  (typeof CORE_CHAT_PINNED_RESUME_REFUSALS)[number];

export const CORE_CHAT_PINNED_RESUME_MESSAGES: Readonly<
  Record<CoreChatPinnedResumeRefusal, string>
> = {
  billing_pinned_connection_unavailable:
    'The account proxy connection for this continuation is unavailable.',
  billing_pinned_connection_ai_credits:
    'AI Credits are chosen over the account proxy, so this paused reply was not continued on its account proxy connection. Nothing was sent.',
  billing_pinned_connection_own_login:
    'This chat now uses your Claude login, so its paused reply on the account proxy was not continued. Nothing was sent. Send the message again to continue on your Claude login, or choose a proxy account from the usage indicator below the message box.',
  billing_pinned_connection_elsewhere:
    'This chat is pinned to an account on another account proxy, so its paused reply was not continued. Nothing was sent to another account. Choose an account or Automatic from the usage indicator below the message box.',
  billing_pinned_connection_unserved:
    'This resume runs on an account proxy connection, which this chat cannot use here yet.',
};

export const CORE_CHAT_PINNED_RESUME_BUSY_MESSAGE =
  'This chat is running a turn. Resume it again once that turn ends.';

export function pinnedResumeRefusalNamed(
  reason: unknown,
): CoreChatPinnedResumeRefusal | undefined {
  return CORE_CHAT_PINNED_RESUME_REFUSALS.find((each) => each === reason);
}

export function pinnedResumeRefusalSaying(
  message: string,
): CoreChatPinnedResumeRefusal | undefined {
  return CORE_CHAT_PINNED_RESUME_REFUSALS.find(
    (each) => CORE_CHAT_PINNED_RESUME_MESSAGES[each] === message,
  );
}
