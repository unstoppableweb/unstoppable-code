import { decryptSecret, encryptSecret } from '@/lib/crypto/envelope-encryption';

export function buildEvalPairAad(
  organizationId: number,
  userId: number,
): string {
  return `memory-eval-pair:v1:${organizationId}:${userId}`;
}

export interface EncryptedEvalPairQuery {
  queryText: string;
  queryKeyVersion: number;
}

function parseKeyVersion(value: string): number {
  const match = /^v(\d+)$/.exec(value);
  const parsed = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid eval-pair query key version: ${value}`);
  }
  return parsed;
}

export function encryptEvalPairQuery(
  plaintext: string,
  organizationId: number,
  userId: number,
): EncryptedEvalPairQuery {
  const encrypted = encryptSecret(
    plaintext,
    buildEvalPairAad(organizationId, userId),
  );
  return {
    queryText: encrypted.envelope,
    queryKeyVersion: parseKeyVersion(encrypted.keyVersion),
  };
}

export function decryptEvalPairQuery(
  envelope: string,
  queryKeyVersion: number,
  organizationId: number,
  userId: number,
): string {
  return decryptSecret(
    envelope,
    `v${queryKeyVersion}`,
    buildEvalPairAad(organizationId, userId),
  );
}
