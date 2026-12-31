export interface StoredSecretValue {
  kind: 'stored-secret';
  ref: string;
}

export type SecretValueInput = string | StoredSecretValue;

export const STORED_SECRET_ERROR_CODES = [
  'stored_secret_unknown',
  'stored_secret_reveal',
  'stored_secret_destination_changed',
] as const;
export type StoredSecretErrorCode = (typeof STORED_SECRET_ERROR_CODES)[number];

export function isStoredSecretValue(
  value: unknown,
): value is StoredSecretValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'stored-secret' &&
    'ref' in value &&
    typeof value.ref === 'string'
  );
}

export function hasSecretValue(value: SecretValueInput | undefined): boolean {
  return (
    isStoredSecretValue(value) ||
    (typeof value === 'string' && value.length > 0)
  );
}
