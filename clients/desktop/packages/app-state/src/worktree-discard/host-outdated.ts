export function worktreeRecoveryHostOutdatedMessage(
  error: unknown,
): string | null {
  if (!(error instanceof Error)) return null;
  if (Reflect.get(error, 'hostOutdated') !== true) return null;
  const message = error.message.trim();
  return message === '' ? null : message;
}
