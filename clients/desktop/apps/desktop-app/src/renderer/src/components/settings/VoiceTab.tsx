import type { JSX } from 'react';
import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { VoiceSettingsSections } from '@canopy/ui-app/voice';
import { localPlatform } from '@/lib/local-platform';
import { DictationSettingRows } from './DictationSettingRows';
import { SpeechModelRow } from './SpeechModelSection';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

/**
 * Settings → Voice (CAN-8467), in the App group while voice features are
 * on: the shared read aloud and speech model sections, then Dictation,
 * which moved here from Shortcuts. Dictation's shortcut stays on
 * Shortcuts. Dictation is hidden where it does not run (Windows).
 */
export function VoiceTab(): JSX.Element {
  return (
    <SettingsPage title="Voice" dataTestId="settings-tab-voice">
      {/* The recognition model: under Dictation where dictation runs, since
          it loads the same model; elsewhere here, for voice mode
          (CAN-8468). */}
      <VoiceSettingsSections
        modelRows={
          isVoiceDictationPlatform(localPlatform()) ? null : (
            <SpeechModelRow feature="Voice mode" />
          )
        }
      />
      {isVoiceDictationPlatform(localPlatform()) ? (
        <SettingsSection title="Dictation">
          <SettingsGroup>
            <DictationSettingRows />
          </SettingsGroup>
        </SettingsSection>
      ) : null}
    </SettingsPage>
  );
}
