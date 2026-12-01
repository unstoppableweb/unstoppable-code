import { AAD_FIELD_SEPARATOR } from '@/lib/crypto/envelope-encryption';

/**
 * Additional authenticated data for a turn-feedback comment envelope.
 *
 * **Bound to `externalId` only — deliberately NOT to owner scope.**
 *
 * `buildTelemetryAad` binds the owner quartet, which is sound *for telemetry*
 * only because owner scope is frozen at create time
 * (`assertOwnerScopeUnchanged` rejects a change with a 409). `TurnFeedback` has
 * no such guarantee: `TurnFeedback.userId` is rewritten by the guest merge when
 * a signed-out user who rated as a guest later signs in
 * (`mergeGuestIntoUser`). An owner-bound AAD would make every pre-sign-in
 * comment permanently undecryptable — silently, with the failure surfacing
 * weeks later when someone first tries to read one.
 *
 * `externalId` is minted before the first `encryptSecret` call and is never
 * rewritten, so it is the only safe binding. Do not add fields to this AAD
 * unless they are equally immutable.
 */
export function buildTurnFeedbackAad(externalId: string): string {
  return ['turn-feedback', externalId].join(AAD_FIELD_SEPARATOR);
}
