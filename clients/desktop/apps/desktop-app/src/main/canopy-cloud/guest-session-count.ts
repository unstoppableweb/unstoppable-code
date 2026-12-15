export interface GuestSessionCountDeps<TAccount = unknown> {
  loadAccount: () => Promise<TAccount>;
  isGuestAccount: (account: TAccount) => boolean;
  updatePreferences: (
    updater: (existing: { guestSessionCount?: number }) => {
      guestSessionCount: number;
    },
  ) => Promise<unknown>;
}

/**
 * Increment the persisted guest-session counter once per app launch when the
 * saved cloud credential is a guest credential (CAN-936, WS3). Runs in the main
 * process so renderer double-mounts cannot double-count. Best-effort: any
 * failure is logged and swallowed so it never blocks startup.
 */
export async function incrementGuestSessionCountOnLaunchWithDeps<
  TAccount = unknown,
>(deps: GuestSessionCountDeps<TAccount>): Promise<void> {
  try {
    const account = await deps.loadAccount();
    if (!deps.isGuestAccount(account)) {
      return;
    }
    await deps.updatePreferences((existing) => ({
      guestSessionCount: (existing.guestSessionCount ?? 0) + 1,
    }));
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to increment guest session count:', error);
  }
}
