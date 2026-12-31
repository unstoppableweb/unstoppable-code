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

export type TelemetryEnv = EncryptionEnv;

const AAD_SEPARATOR = AAD_FIELD_SEPARATOR;

export interface TelemetryAadInput {
  externalId: string;
  ownerType: string;
  ownerUserId?: number | null;
  ownerOrganizationTeamId?: number | null;
  ownerOrganizationId?: number | null;
}

export function buildTelemetryAad(input: TelemetryAadInput): string {
  return input.externalId;
}

export function buildLegacyTelemetryAad(input: TelemetryAadInput): string {
  return [
    input.externalId,
    input.ownerType,
    input.ownerUserId ?? '',
    input.ownerOrganizationTeamId ?? '',
    input.ownerOrganizationId ?? '',
  ].join(AAD_SEPARATOR);
}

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
