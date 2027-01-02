export function w5DaemonReceiptCaller(
  principalId: string,
  source: string,
): string {
  return `daemon:${principalId}:${source}`;
}
