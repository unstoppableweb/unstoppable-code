import { useEffect, useState } from 'react';
import { DEFAULT_VOICE_DICTATION_ENABLED } from '@canopy/desktop-shared/constants/preferences';
import { readDisplayPreferences } from '@/lib/mountReads';
import { localPlatform } from '@/lib/local-platform';
import {
  shouldProbeVoiceSupport,
  showsVoiceAffordance,
} from '@/lib/voice/voice-platform';
import { onVoiceDictationEnabledChanged } from '@/lib/voice/voice-dictation-pref';

/**
 * The chat, Home and configuration composers share the same platform and
 * preference checks. Unsupported platforms skip both requests on mount.
 */
export function useVoiceDictationGate(): {
  voiceSupported: boolean;
  voiceEnabledPref: boolean;
} {
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [voiceEnabledPref, setVoiceEnabledPref] = useState(
    DEFAULT_VOICE_DICTATION_ENABLED,
  );

  useEffect(() => {
    if (!shouldProbeVoiceSupport(localPlatform())) {
      setVoiceSupported(false);
      return;
    }
    let cancelled = false;
    const voiceApi = window.api.voice;
    if (!voiceApi) return;
    void voiceApi
      .isSupported()
      .then((result) => {
        if (!cancelled) setVoiceSupported(showsVoiceAffordance(result));
      })
      .catch(() => {
        if (!cancelled) setVoiceSupported(false);
      });
    // A settings change can arrive while the initial read is in flight.
    let preferenceChanged = false;
    void readDisplayPreferences('mount')
      .then((prefs) => {
        if (!cancelled && !preferenceChanged) {
          setVoiceEnabledPref(prefs.voiceDictationEnabled);
        }
      })
      .catch(() => {
        // Leave the default in place so the mic stays visible if the
        // preference file is unreadable.
      });
    const unsubscribe = onVoiceDictationEnabledChanged((enabled) => {
      preferenceChanged = true;
      if (!cancelled) setVoiceEnabledPref(enabled);
    });
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return { voiceSupported, voiceEnabledPref };
}
