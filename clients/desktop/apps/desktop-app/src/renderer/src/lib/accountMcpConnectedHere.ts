const connectedHere = new Map<string, number>();

export function noteAccountMcpConnectedHere(
  connectionId: string,
  startedAt: number,
): void {
  connectedHere.set(connectionId, startedAt);
}

export function accountMcpConnectedHereSince(
  connectionId: string,
  since: number,
): boolean {
  const at = connectedHere.get(connectionId);
  return at !== undefined && at >= since;
}
