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

/**
 * The `data-testid` of the Dictation row: the target a request for the old
 * Dictation section scrolls to (`catalog/aliases-app.ts`).
 */
const DICTATION_SETTING_ROW_ID = 'settings-dictation';

type SupportState =
  | { readonly status: 'checking' }
  | {
      readonly status: 'resolved';
      readonly response: VoiceIsSupportedResponse;
    };

/**
 * Why dictation can't work right now, said in the row's subtitle, and the
 * one action that fixes it when there is one.
 */
interface DictationProblem {
  readonly text: string;
  readonly fix: { readonly label: string; readonly run: () => void } | null;
}

function openPrivacyPane(url: string): void {
  void window.api.voice.openSettings({ url });
}

/**
 * The first thing that stops dictation from working, or `null` when nothing
 * known does. A microphone macOS has not asked about yet is not a problem:
 * the first dictation asks. A missing speech model is shown by the Speech
 * model row under this one, with its download.
 */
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

/**
 * Shortcuts → Dictation: one switch. What dictation needs (the speech
 * model, and on macOS the microphone permission) only matters when it
 * can't work, so then the row's subtitle says why with the one button that
 * fixes it. The microphone is read again when the window regains focus,
 * after a change in System Settings. The Speech model row follows it.
 *
 * Hidden where dictation does not run (Windows).
 */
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

  // The newest check wins, so an earlier one that answers late changes nothing.
  const supportCheck = useRef(0);
  const readSupport = useCallback(async (recheck: boolean): Promise<void> => {
    const check = ++supportCheck.current;
    // A check after the first keeps the last answer on the row until the new
    // one arrives: the subtitle and its button stay as they are instead of
    // leaving for the moment the check takes.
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

  // A permission granted in System Settings shows when the person comes back.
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
      // After a lost reply the row rechecks storage. Stay off until the
      // host confirms the outcome of the latest toggle.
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
