import {
  ConfigLegacyClientLocalGetResultSchema,
  type ConfigLegacyClientLocalGetResult,
} from '@canopy/protocol/canopy-core/core';
import { CLIENT_LOCAL_PREFERENCE_KEYS } from './client-local-keys';
import { pickStoredKeys } from './preserve-stored-keys';
import type {
  PreferencesRepository,
  PreferencesServedRead,
} from './repository';

export function legacyClientLocalOf<T extends object>(
  served: PreferencesServedRead<T>,
): ConfigLegacyClientLocalGetResult {
  if (served.outcome === 'missing') return { kind: 'missing' };
  const values = pickStoredKeys(
    served.preferences,
    CLIENT_LOCAL_PREFERENCE_KEYS,
  );
  return ConfigLegacyClientLocalGetResultSchema.parse(
    served.outcome === 'pending'
      ? { kind: 'pending', served: values }
      : { kind: 'read', values },
  );
}

export async function readLegacyClientLocal<T extends object>(
  repository: Pick<PreferencesRepository<T>, 'readServed'>,
): Promise<ConfigLegacyClientLocalGetResult> {
  return legacyClientLocalOf(await repository.readServed('persisted'));
}
