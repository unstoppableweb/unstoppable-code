import { holdsStoredPreferences } from '@/components/settings/stored-preference-reads';

const EVENT_NAME = 'canopy:voice-dictation-enabled-changed';

let pendingChange: symbol | undefined;

function notifyVoiceDictationEnabledChanged(enabled: boolean): void {
  window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: enabled }));
}

export function syncVoiceDictationPreference(enabled: boolean): void {
  if (!pendingChange) notifyVoiceDictationEnabledChanged(enabled);
}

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
  const unsubscribe = window.api.onPreferencesSynced?.((preferences) => {
    if (!pendingChange && holdsStoredPreferences(preferences)) {
      callback(preferences.voiceDictationEnabled);
    }
  });
  if (pendingChange) callback(false);
  return (): void => {
    unsubscribe?.();
    window.removeEventListener(EVENT_NAME, handler);
  };
}
