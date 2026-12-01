import { decryptSecret, encryptSecret } from '@/lib/crypto/envelope-encryption';

/**
 * Envelope encryption for feedback-derived `memory_eval_pairs.query_text`.
 *
 * Mined rows copy a user's search query out of `memory_search_logs`, which
 * stores it envelope-encrypted with an org+user AAD, sweeps it on a 90-day
 * TTL, and cascades on user delete. The derived copy must not weaken those
 * protections, so it is re-encrypted under its own AAD domain bound to the
 * same organization and originating user. Curated/synthetic rows stay
 * plaintext and are distinguished by a null `query_key_version`.
 */

/** AAD domain binding an encrypted eval-pair query to its org and source user. */
export function buildEvalPairAad(
  organizationId: number,
  userId: number,
): string {
  return `memory-eval-pair:v1:${organizationId}:${userId}`;
}

export interface EncryptedEvalPairQuery {
  /** Base64 envelope to store in `query_text`. */
  queryText: string;
  /** Integer master-key version to store in `query_key_version`. */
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

/**
 * Decrypt a derived row's query text. Throws on a rotated-away key version or
 * tampered row; readers of derived slices catch, log, and skip the row so one
 * undecryptable pair never aborts a calibration or evaluation run.
 */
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
