import { holdsStoredPreferences } from '@/components/settings/stored-preference-reads';

const EVENT_NAME = 'canopy:voice-dictation-enabled-changed';

let pendingChange: symbol | undefined;

function notifyVoiceDictationEnabledChanged(enabled: boolean): void {
  window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: enabled }));
}

/** A successful Settings retry also updates composers that stayed open. */
export function syncVoiceDictationPreference(enabled: boolean): void {
  if (!pendingChange) notifyVoiceDictationEnabledChanged(enabled);
}

/**
 * Disable immediately, including while enabling from an off state. Never let
 * a pending model download start a take while the setting is being saved.
 * A later toggle can supersede this one even if Settings has remounted.
 */
export function beginVoiceDictationChange(): (enabled: boolean) => void {
  const change = Symbol();
  pendingChange = change;
  notifyVoiceDictationEnabledChanged(false);
  return (enabled) => {
    if (pendingChange !== change) return;
    pendingChange = undefined;
    notifyVoiceDictationEnabledChanged(enabled);
  };
}

export function onVoiceDictationEnabledChanged(
  callback: (enabled: boolean) => void,
): () => void {
  const handler = (event: Event): void => {
    if (event instanceof CustomEvent && typeof event.detail === 'boolean') {
      callback(event.detail);
    }
  };
  window.addEventListener(EVENT_NAME, handler);
  // The host can resync after a lost save reply, even after Settings closes.
  const unsubscribe = window.api.onPreferencesSynced?.((preferences) => {
    if (!pendingChange && holdsStoredPreferences(preferences)) {
      callback(preferences.voiceDictationEnabled);
    }
  });
  // A chat opened during the save can still read the old preference.
  if (pendingChange) callback(false);
  return (): void => {
    unsubscribe?.();
    window.removeEventListener(EVENT_NAME, handler);
  };
}
