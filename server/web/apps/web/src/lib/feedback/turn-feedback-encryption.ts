import { AAD_FIELD_SEPARATOR } from '@/lib/crypto/envelope-encryption';

export function buildTurnFeedbackAad(externalId: string): string {
  return ['turn-feedback', externalId].join(AAD_FIELD_SEPARATOR);
}
