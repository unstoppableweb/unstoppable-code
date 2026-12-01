import type { DomainPreferencesData } from '../domain-preferences';
import type { PreferencesCodec } from '../codec';
import { DESKTOP_PREFERENCES_CODEC } from './desktop-preferences-codec';

const recordOf = (value: object): Record<string, unknown> => ({ ...value });

/**
 * The domain codec over the daemon document's opaque records (CAN-8106):
 * what `createDaemonPreferences` merges with.
 */
export const DOMAIN_PREFERENCES_RECORD_CODEC: PreferencesCodec<
  Record<string, unknown>
> = {
  defaults: recordOf(DESKTOP_PREFERENCES_CODEC.defaults),
  normalize: (payload, view) =>
    recordOf(DESKTOP_PREFERENCES_CODEC.normalize(payload, view)),
  project: (value) =>
    recordOf(DESKTOP_PREFERENCES_CODEC.normalize(value, 'runtime')),
  inspect: (payload) => DESKTOP_PREFERENCES_CODEC.inspect(payload),
  merge: (existing, patch, context) => {
    // The patch as sent, as `preferences:save` hands it over: merge reads its
    // values only through guards and normalizes the merged record itself.
    // Normalizing the patch first would let a projection between keys
    // rewrite a key the caller set (CAN-5722 r7 finding 3). A spread copies
    // own keys only, so a `__proto__` key stays data.
    const sent: Partial<DomainPreferencesData> = { ...patch };
    return recordOf(
      DESKTOP_PREFERENCES_CODEC.merge(
        DESKTOP_PREFERENCES_CODEC.normalize(existing, 'persisted'),
        sent,
        context,
      ),
    );
  },
};
