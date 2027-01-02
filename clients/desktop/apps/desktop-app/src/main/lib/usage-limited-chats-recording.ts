import type { UsageLimitedChatEntry } from '@canopy/desktop-shared/types';

export function withPausedAccount<T extends UsageLimitedChatEntry>(
  entry: T,
  accountOf: (provider: 'claude' | 'codex') => string | undefined,
): T {
  const { provider } = entry;
  if (
    entry.resumeReason !== 'provider_sign_in' ||
    entry.usageResumeAccountEmail !== undefined ||
    (provider !== 'claude' && provider !== 'codex')
  )
    return entry;
  const account = accountOf(provider);
  return account === undefined
    ? entry
    : { ...entry, usageResumeAccountEmail: account };
}
