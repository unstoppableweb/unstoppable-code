import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
  type EncryptSecretResult,
} from '@/lib/crypto/envelope-encryption';

export function digestAad(
  externalId: string,
  subjectType: string,
  subjectId: number,
): string {
  return ['work-digest', externalId, subjectType, subjectId].join(
    AAD_FIELD_SEPARATOR,
  );
}

export function encryptDigestBody(
  body: string,
  externalId: string,
  subjectType: string,
  subjectId: number,
): EncryptSecretResult {
  return encryptSecret(body, digestAad(externalId, subjectType, subjectId));
}

export function decryptDigestBody(
  envelope: string,
  keyVersion: string,
  externalId: string,
  subjectType: string,
  subjectId: number,
): string {
  return decryptSecret(
    envelope,
    keyVersion,
    digestAad(externalId, subjectType, subjectId),
  );
}
