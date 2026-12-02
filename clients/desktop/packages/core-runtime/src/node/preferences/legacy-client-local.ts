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

/**
 * The client-local values `served` keeps a frozen copy of, by that read's own
 * outcome, as Electron main's seed source reads them. `pending` serves this
 * session only: a latched recovery, or a restore served before it may be
 * written (CAN-8592), proves nothing. Nothing is probed again, so
 * `core.config.document.get` never pairs a document with another read's
 * verdict.
 */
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

/** `core.config.legacyClientLocal.get` (CAN-7956): `legacyClientLocalOf` on a read of its own. */
export async function readLegacyClientLocal<T extends object>(
  repository: Pick<PreferencesRepository<T>, 'readServed'>,
): Promise<ConfigLegacyClientLocalGetResult> {
  return legacyClientLocalOf(await repository.readServed('persisted'));
}
