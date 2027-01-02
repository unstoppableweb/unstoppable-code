export interface GuestSessionCountDeps<TAccount = unknown> {
  loadAccount: () => Promise<TAccount>;
  isGuestAccount: (account: TAccount) => boolean;
  updatePreferences: (
    updater: (existing: { guestSessionCount?: number }) => {
      guestSessionCount: number;
    },
  ) => Promise<unknown>;
}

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
