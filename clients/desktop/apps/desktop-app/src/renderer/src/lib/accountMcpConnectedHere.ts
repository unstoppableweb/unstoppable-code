/**
 * Account connections this window's own sign-in connected, by connection id,
 * with when that sign-in started (CAN-8460 phase 04d). Needs you finishes a Connect's setup only
 * for an account recorded here after the Connect: a sign-in finished on
 * another device or window never counts.
 */
const connectedHere = new Map<string, number>();

/**
 * Records that this window's account sign-in, started at `startedAt`,
 * connected `connectionId`.
 */
export function noteAccountMcpConnectedHere(
  connectionId: string,
  startedAt: number,
): void {
  connectedHere.set(connectionId, startedAt);
}

/**
 * Whether a sign-in this window started at or after `since` connected
 * `connectionId`: one started before a Connect never counts for it.
 */
export function accountMcpConnectedHereSince(
  connectionId: string,
  since: number,
): boolean {
  const at = connectedHere.get(connectionId);
  return at !== undefined && at >= since;
}
