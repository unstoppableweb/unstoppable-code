export function usageLimitInterruptionEndedByTurn(
  interruptedTurnId: string | undefined,
  startedTurnId: string | undefined,
): boolean {
  return interruptedTurnId === undefined || interruptedTurnId !== startedTurnId;
}
