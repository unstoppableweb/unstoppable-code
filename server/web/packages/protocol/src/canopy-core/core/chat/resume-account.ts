import { z } from 'zod';
import type { AutoResumeReason } from '../../../remote-control/shell/transcript-metadata';

export const CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE =
  "It isn't known which account this reply was paused on, or which one is signed in now, so it was not continued. Nothing was sent. Send a message in the chat to continue.";
export const CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE =
  'This reply was paused on another account than the one signed in now, so it was not continued. Nothing was sent. Sign in to that account, or send a message in the chat to continue.';
export const CORE_CHAT_RESUME_PAYER_CHANGED_MESSAGE =
  'What pays for this chat changed after this reply was paused, so it was not continued. Nothing was sent. Switch back to your own sign-in and the model you used, or send a message in the chat to continue.';

export const CORE_CHAT_RESUME_BUSY_REASON = 'resume_chat_busy';

const SIGN_IN_RESUMES: ReadonlySet<AutoResumeReason | undefined> = new Set([
  'authentication',
  'provider_sign_in',
  'auth_recovery',
]);

export const resumesAfterSignIn = (
  reason: AutoResumeReason | undefined,
): boolean => SIGN_IN_RESUMES.has(reason);

export const CoreChatExpectedAccountSchema = z
  .string()
  .max(512)
  .regex(/^(?:claude|codex):\S+$/);

export function coreChatAccountKey(
  provider: 'claude' | 'codex',
  email: string | null | undefined,
): string | undefined {
  const key = `${provider}:${email?.trim().toLowerCase() ?? ''}`;
  return CoreChatExpectedAccountSchema.safeParse(key).success ? key : undefined;
}
