// ---------------------------------------------------------------------------
// Telemetry secret encryption (CAN-401) — Node-only.
//
// The generic AES-256-GCM envelope core now lives in
// `@/lib/crypto/envelope-encryption`; this module keeps the telemetry-specific
// AAD builder and re-exports the shared primitives for back-compat so existing
// telemetry importers keep working unchanged.
//
// The "one-way trust door" requires sensitive transcript/plan free-text never
// land in plaintext server-side, so the ingest service encrypts the `body`
// tier via `encryptSecret` before persisting.
//
// Server-only: the shared core imports `node:crypto`. MUST NOT be imported by
// the protocol package or the renderer.
// ---------------------------------------------------------------------------

import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
  getActiveKeyVersion,
  isEncryptionConfigured,
  type EncryptionEnv,
  type EncryptSecretResult,
} from '@/lib/crypto/envelope-encryption';

export {
  decryptSecret,
  encryptSecret,
  getActiveKeyVersion as getActiveSecretKeyVersion,
  isEncryptionConfigured as isSecretEncryptionConfigured,
};
export type { EncryptSecretResult };

/** Back-compat alias for the shared encryption env type. */
export type TelemetryEnv = EncryptionEnv;

const AAD_SEPARATOR = AAD_FIELD_SEPARATOR;

/**
 * Identity and legacy owner-scope fields used by telemetry encryption.
 */
export interface TelemetryAadInput {
  externalId: string;
  ownerType: string;
  ownerUserId?: number | null;
  ownerOrganizationTeamId?: number | null;
  ownerOrganizationId?: number | null;
}

/**
 * Build the additional-authenticated-data string bound to an encrypted row.
 * The external id is immutable for the lifetime of both transcript turns and
 * plans. Keep this AAD intentionally limited to that identity: owner scope is
 * mutable during guest merge and must never be added here again.
 */
export function buildTelemetryAad(input: TelemetryAadInput): string {
  return input.externalId;
}

/** Build the owner-bound AAD used before CAN-2622, for compatibility reads. */
export function buildLegacyTelemetryAad(input: TelemetryAadInput): string {
  return [
    input.externalId,
    input.ownerType,
    input.ownerUserId ?? '',
    input.ownerOrganizationTeamId ?? '',
    input.ownerOrganizationId ?? '',
  ].join(AAD_SEPARATOR);
}

/**
 * Decrypt a telemetry body written with either the immutable AAD or the
 * historical owner-bound AAD. New writes must always use buildTelemetryAad.
 */
export function decryptTelemetryBody(
  envelope: string,
  keyVersion: string,
  input: TelemetryAadInput,
  env: TelemetryEnv = process.env,
): string {
  try {
    return decryptSecret(envelope, keyVersion, buildTelemetryAad(input), env);
  } catch {
    return decryptSecret(
      envelope,
      keyVersion,
      buildLegacyTelemetryAad(input),
      env,
    );
  }
}
