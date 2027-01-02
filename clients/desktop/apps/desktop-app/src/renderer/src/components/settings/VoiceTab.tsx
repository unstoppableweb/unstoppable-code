import type { JSX } from 'react';
import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { VoiceSettingsSections } from '@canopy/ui-app/voice';
import { localPlatform } from '@/lib/local-platform';
import { DictationSettingRows } from './DictationSettingRows';
import { SpeechModelRow } from './SpeechModelSection';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

export function VoiceTab(): JSX.Element {
  return (
    <SettingsPage title="Voice" dataTestId="settings-tab-voice">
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
