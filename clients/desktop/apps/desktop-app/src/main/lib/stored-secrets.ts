import {
  storedSecretRef,
  type StoredSecretFamily,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  isStoredSecretValue,
  type SecretValueInput,
  type StoredSecretErrorCode,
  type StoredSecretValue,
} from '@canopy/execution-engine/types/stored-secrets';

export { storedSecretRef, type StoredSecretFamily };

export class StoredSecretError extends Error {
  constructor(
    readonly code: StoredSecretErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StoredSecretError';
  }
}

export function isStoredSecretError(
  error: unknown,
): error is StoredSecretError {
  return error instanceof StoredSecretError;
}

export function toStoredSecretValue(
  family: StoredSecretFamily,
  record: string,
  slot: string,
  value: string,
): string | StoredSecretValue {
  if (value.length === 0) return '';
  return { kind: 'stored-secret', ref: storedSecretRef(family, record, slot) };
}

export interface StoredSecretResolver {
  resolve(input: SecretValueInput, destination?: string): string;
}

export interface StoredSecretSlot {
  slot: string;
  value: string;
  destination?: string;
}

export function createStoredSecretResolver(
  family: StoredSecretFamily,
  record: string,
  slots: Iterable<StoredSecretSlot>,
): StoredSecretResolver {
  const byRef = new Map<string, StoredSecretSlot>();
  for (const stored of slots) {
    if (stored.value.length > 0)
      byRef.set(storedSecretRef(family, record, stored.slot), stored);
  }
  return {
    resolve(input, destination) {
      if (typeof input === 'string') return input;
      if (!isStoredSecretValue(input)) {
        throw new StoredSecretError(
          'stored_secret_unknown',
          'A saved secret could not be found. Reload and try again.',
        );
      }
      const stored = byRef.get(input.ref);
      if (stored === undefined) {
        throw new StoredSecretError(
          'stored_secret_unknown',
          'A saved secret changed or was removed. Reload and try again.',
        );
      }
      if (
        stored.destination !== undefined &&
        stored.destination !== destination
      ) {
        throw new StoredSecretError(
          'stored_secret_destination_changed',
          'Re-enter saved secrets after changing where this server connects or what it runs.',
        );
      }
      return stored.value;
    },
  };
}
