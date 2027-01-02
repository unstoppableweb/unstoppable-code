import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  PreferencesData,
  VoiceIsSupportedResponse,
  VoiceMicrophoneAccess,
} from '@canopy/desktop-shared/types';
import {
  isVoiceDictationPlatform,
  isVoiceSystemAccessPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
import {
  Button,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  StatusLabel,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { MICROPHONE_PRIVACY_SETTINGS_URL } from '@/lib/voice/voice-error';
import {
  beginVoiceDictationChange,
  syncVoiceDictationPreference,
} from '@/lib/voice/voice-dictation-pref';
import { localPlatform } from '@/lib/local-platform';
import { SettingsRow } from './SettingsLayout';
import { SpeechModelRow } from './SpeechModelSection';
import { useStoredPreference } from './stored-preference-reads';

const ENABLE_TOGGLE_ID = 'settings-dictation-enabled-toggle';
const LABEL = 'Dictation';
const DESCRIPTION = 'Adds a microphone button to the chat input.';

const DICTATION_SETTING_ROW_ID = 'settings-dictation';

type SupportState =
  | { readonly status: 'checking' }
  | {
      readonly status: 'resolved';
      readonly response: VoiceIsSupportedResponse;
    };

interface DictationProblem {
  readonly text: string;
  readonly fix: { readonly label: string; readonly run: () => void } | null;
}

function openPrivacyPane(url: string): void {
  void window.api.voice.openSettings({ url });
}

function readinessProblem(
  support: SupportState,
  microphone: VoiceMicrophoneAccess | null,
  recheck: () => void,
): DictationProblem | null {
  if (
    support.status === 'resolved' &&
    !support.response.supported &&
    support.response.code !== 'model-missing'
  ) {
    const reason = support.response.reason?.trim();
    return {
      text: reason
        ? `Can't work on this computer. ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`
        : "Can't work on this computer.",
      fix: { label: 'Check again', run: recheck },
    };
  }
  if (microphone === 'denied') {
    return {
      text: "Can't work until you allow microphone access.",
      fix: {
        label: 'Fix',
        run: () => openPrivacyPane(MICROPHONE_PRIVACY_SETTINGS_URL),
      },
    };
  }
  if (microphone === 'restricted') {
    return {
      text: "Can't work: microphone access is restricted by system policy.",
      fix: null,
    };
  }
  return null;
}

export function DictationSettingRows(): JSX.Element | null {
  const platform = localPlatform();
  if (!isVoiceDictationPlatform(platform)) return null;
  return <DictationRows systemAccess={isVoiceSystemAccessPlatform(platform)} />;
}

function selectDictationEnabled(preferences: PreferencesData): boolean {
  return preferences.voiceDictationEnabled;
}

function DictationRows({
  systemAccess,
}: {
  readonly systemAccess: boolean;
}): JSX.Element {
  const {
    value: enabled,
    current,
    save,
    saving,
    loadFailure,
  } = useStoredPreference(selectDictationEnabled, 'settings-dictation-load', {
    recheckOnSaveFailure: true,
  });
  const [support, setSupport] = useState<SupportState>({ status: 'checking' });
  const [microphone, setMicrophone] = useState<VoiceMicrophoneAccess | null>(
    null,
  );

  const readMicrophone = useCallback(async (): Promise<void> => {
    if (!systemAccess) return;
    try {
      setMicrophone(await window.api.voice.getMicrophoneAccess());
    } catch (error: unknown) {
      reportClientAppError(error);
      setMicrophone('unavailable');
    }
  }, [systemAccess]);

  const supportCheck = useRef(0);
  const readSupport = useCallback(async (recheck: boolean): Promise<void> => {
    const check = ++supportCheck.current;
    setSupport((current) =>
      current.status === 'resolved' ? current : { status: 'checking' },
    );
    let response: VoiceIsSupportedResponse;
    try {
      response = recheck
        ? await window.api.voice.recheckSupported()
        : await window.api.voice.isSupported();
    } catch (error: unknown) {
      reportClientAppError(error);
      response = { supported: false, reason: 'The check failed.' };
    }
    if (check === supportCheck.current)
      setSupport({ status: 'resolved', response });
  }, []);

  useEffect(() => {
    void readSupport(false);
    void readMicrophone();
  }, [readMicrophone, readSupport]);

  useEffect(() => {
    const onFocus = (): void => {
      void readMicrophone();
    };
    window.addEventListener('focus', onFocus);
    return (): void => window.removeEventListener('focus', onFocus);
  }, [readMicrophone]);

  const recheck = useCallback((): void => {
    void readSupport(true);
    void readMicrophone();
  }, [readMicrophone, readSupport]);

  const handleToggle = useCallback(
    async (next: boolean): Promise<void> => {
      const finish = beginVoiceDictationChange();
      await save(next, { voiceDictationEnabled: next });
      finish(current() ?? false);
    },
    [current, save],
  );

  useEffect(() => {
    if (!saving && enabled !== null) syncVoiceDictationPreference(enabled);
  }, [enabled, saving]);

  const handleModelInstalledChange = useCallback((): void => {
    void readSupport(true);
  }, [readSupport]);

  const problem = enabled
    ? readinessProblem(support, microphone, recheck)
    : null;

  return (
    <>
      <SettingsRow
        label={LABEL}
        htmlFor={ENABLE_TOGGLE_ID}
        dataTestId={DICTATION_SETTING_ROW_ID}
        description={
          loadFailure ? (
            <SettingsRowFailureText failure={loadFailure} />
          ) : problem ? (
            <StatusLabel tone="attention" data-testid="dictation-readiness">
              {problem.text}
            </StatusLabel>
          ) : (
            DESCRIPTION
          )
        }
        control={
          <>
            {loadFailure ? (
              <SettingsRowFailureActions failure={loadFailure} />
            ) : null}
            {problem?.fix ? (
              <Button
                size="compact"
                variant="secondary"
                onClick={problem.fix.run}
                disabled={support.status === 'checking'}
                data-testid="dictation-fix"
              >
                {problem.fix.label}
              </Button>
            ) : null}
            <ToggleSwitch
              id={ENABLE_TOGGLE_ID}
              checked={enabled === true}
              busy={enabled === null && loadFailure === null}
              disabled={enabled === null}
              label={LABEL}
              onChange={handleToggle}
              dataTestId="dictation-enabled-toggle"
            />
          </>
        }
      />
      <SpeechModelRow onInstalledChange={handleModelInstalledChange} />
    </>
  );
}
