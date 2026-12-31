import type { DomainPreferencesData } from '../domain-preferences';
import type { PreferencesCodec } from '../codec';
import { DESKTOP_PREFERENCES_CODEC } from './desktop-preferences-codec';

const recordOf = (value: object): Record<string, unknown> => ({ ...value });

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
