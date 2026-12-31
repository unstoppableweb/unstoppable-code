/**
 * Whether a started turn ends a usage-limit notice (CAN-8555 I3): the one
 * rule every writer of notice state applies, main's saved tab and every
 * renderer window alike. Main's acceptance of turn `startedTurnId` (or a
 * window's own send of it) ends every notice except one raised by that same
 * turn, which is the started turn's own limit: the limit event and the
 * acceptance travel separately, so the limit can be committed first. A
 * notice that names no interrupted turn (one saved before main stamped it)
 * ends on any started turn, as before.
 */
export function usageLimitInterruptionEndedByTurn(
  interruptedTurnId: string | undefined,
  startedTurnId: string | undefined,
): boolean {
  return interruptedTurnId === undefined || interruptedTurnId !== startedTurnId;
}
