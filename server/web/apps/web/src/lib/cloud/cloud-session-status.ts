export const TERMINAL_CHAT_SESSION_STATUS_VALUES = [
  'TIMED_OUT',
  'CANCELLED',
  'CANCELED',
  'COMPLETED',
  'FAILED',
  'STALE',
  'EXPIRED',
  'TERMINATED',
] as const;

export type TerminalChatSessionStatus =
  (typeof TERMINAL_CHAT_SESSION_STATUS_VALUES)[number];

export function terminalChatSessionStatus(
  status: string | null,
): TerminalChatSessionStatus | null {
  if (status === null) return null;
  const upper = status.toUpperCase();
  return (
    TERMINAL_CHAT_SESSION_STATUS_VALUES.find((value) => value === upper) ?? null
  );
}

export function isTerminalChatSessionStatus(status: string | null): boolean {
  return terminalChatSessionStatus(status) !== null;
}
