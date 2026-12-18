'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  CloudSpeechFunding,
  VoiceAgentModelChoices,
  VoiceChoiceOption,
  VoiceFeaturesClient,
  VoicePreferences,
} from '@canopy/app-core/client';
import {
  CLOUD_SPEECH_MODELS,
  findCloudSpeechModel,
  snapCloudSpeechSpeed,
  type CloudSpeechModel,
  type CloudSpeechModelId,
  type VoiceModelStatus,
} from '@canopy/protocol/canopy-core';
import {
  Button,
  MODEL_REPLACED_CHOOSE_MODEL_LABEL,
  Notice,
  NoticeButton,
  ProgressBar,
  SegmentedControl,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsSelect,
  type SettingsSelectItem,
  StatusLabel,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { CreditsNotice } from '../credits/CreditsNotice';
import { useReadAloudTurnState, useVoiceFeatures } from './use-voice-features';

/** What Preview reads, under its own read aloud key. */
const PREVIEW_KEY = 'voice-settings-preview';
const PREVIEW_TEXT = 'Hi! This is how replies sound when you read them aloud.';

/** Speaking speeds Settings offers. */
const SPEEDS = ['0.75', '1', '1.25', '1.5', '2'] as const;
type SpeedValue = (typeof SPEEDS)[number];

/**
 * The step that shows `speed`: its nearest step, so a speed saved from the
 * paid voice's steps (1.2×) does not read as 1× on the Standard voice.
 */
function speedValue(speed: number): SpeedValue {
  let best: SpeedValue = '1';
  if (!Number.isFinite(speed)) return best;
  for (const value of SPEEDS) {
    if (Math.abs(Number(value) - speed) < Math.abs(Number(best) - speed))
      best = value;
  }
  return best;
}

/** The free voice's value in the voice model picker. */
const LOCAL_SPEECH_MODEL = 'local';
type SpeechModelValue = typeof LOCAL_SPEECH_MODEL | CloudSpeechModelId;

/** The voice model picker's choices: the free voice, then the paid ones. */
const SPEECH_MODEL_OPTIONS: readonly SettingsSelectItem<SpeechModelValue>[] = [
  { value: LOCAL_SPEECH_MODEL, label: 'Standard', description: 'Free' },
  ...CLOUD_SPEECH_MODELS.map((model) => ({
    value: model.id,
    label: model.label,
    description: 'Uses AI Credits',
  })),
];

/** A speed step's label: `1.2×`. */
function speedLabel(speed: number): string {
  return `${speed}×`;
}

/**
 * Whether the paid voice can speak now. False while the first answer is
 * still coming, and on hosts without it, so the tab never offers a voice
 * that would not speak. Read again when the host says it may have changed.
 */
function useCloudSpeechAvailable(voice: VoiceFeaturesClient): boolean {
  const cloud = voice.cloudSpeech;
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!cloud) {
      setAvailable(false);
      return undefined;
    }
    let cancelled = false;
    let latest = 0;
    const read = (): void => {
      // Only the newest read answers: one started before an account change
      // may settle after it, for the account that left.
      const mine = (latest += 1);
      const apply = (next: boolean): void => {
        if (!cancelled && mine === latest) setAvailable(next);
      };
      void cloud.status().then(
        (next) => apply(next.available),
        () => apply(false),
      );
    };
    read();
    // A change may be a sign-in change: offer no paid voice until it answers.
    const unsubscribe = cloud.subscribe(() => {
      setAvailable(false);
      read();
    });
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, [cloud]);
  return cloud ? available : false;
}

/**
 * The paid voice's funding while `active` (a paid voice speaks), or null.
 * Nothing reads the balance while the free voice is chosen; choosing it
 * drops the last answer at once.
 */
function useCloudSpeechFunding(
  voice: VoiceFeaturesClient,
  active: boolean,
): CloudSpeechFunding | null {
  const cloud = voice.cloudSpeech;
  const [funding, setFunding] = useState<CloudSpeechFunding | null>(null);
  useEffect(() => {
    setFunding(null);
    if (!cloud || !active) return undefined;
    let cancelled = false;
    const read = (): void => {
      void cloud.funding().then(
        (next) => {
          if (!cancelled) setFunding(next);
        },
        () => {
          if (!cancelled) setFunding('unknown');
        },
      );
    };
    read();
    const unsubscribe = cloud.subscribe(read);
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, [cloud, active]);
  return active ? funding : null;
}

/** A download size as the recognition model's row says it: `106 MB`. */
function formatSize(bytes: number): string {
  const megabytes = bytes / 1_000_000;
  return megabytes >= 10
    ? `${Math.round(megabytes)} MB`
    : `${megabytes.toFixed(1)} MB`;
}

/** How often the model's status is read while it downloads. */
const DOWNLOAD_POLL_MS = 500;

function percentOf(status: VoiceModelStatus): number {
  const total = status.progress?.totalBytes ?? 0;
  if (total <= 0) return 0;
  return Math.min(
    100,
    Math.floor(((status.progress?.receivedBytes ?? 0) / total) * 100),
  );
}

/**
 * The voices' status, read on mount and again every half second while they
 * download or are checked, and after each action.
 */
function useVoiceModelStatus(voice: VoiceFeaturesClient): {
  readonly status: VoiceModelStatus | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly act: (action: () => Promise<VoiceModelStatus>) => void;
} {
  const [status, setStatus] = useState<VoiceModelStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working =
    status?.state === 'downloading' || status?.state === 'verifying';

  useEffect(() => {
    let cancelled = false;
    const read = (): void => {
      void voice.model.status().then(
        (next) => {
          if (!cancelled) setStatus(next);
        },
        (failure: unknown) => {
          if (!cancelled)
            setError(
              failure instanceof Error
                ? failure.message
                : "Couldn't read the voices' status.",
            );
        },
      );
    };
    read();
    if (!working) {
      return (): void => {
        cancelled = true;
      };
    }
    const timer = setInterval(read, DOWNLOAD_POLL_MS);
    return (): void => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [voice, working]);

  const act = useCallback((action: () => Promise<VoiceModelStatus>): void => {
    setBusy(true);
    setError(null);
    void action()
      .then(setStatus, (failure: unknown) =>
        setError(
          failure instanceof Error ? failure.message : 'That didn’t work.',
        ),
      )
      .finally(() => setBusy(false));
  }, []);

  return { status, busy, error, act };
}

/** The voices' row: status, download progress, Download, Cancel, Remove. */
function VoiceModelRow({
  voice,
}: {
  readonly voice: VoiceFeaturesClient;
}): JSX.Element | null {
  const { status, busy, error, act } = useVoiceModelStatus(voice);
  if (!status?.model) return null;
  const size = formatSize(status.model.sizeBytes);
  const download = (
    <Button
      size="compact"
      variant="primary"
      onClick={() => act(() => voice.model.install())}
      disabled={busy || !status.sourceConfigured}
      data-testid="voice-model-download"
    >
      Download ({size})
    </Button>
  );
  let description: JSX.Element;
  let control: JSX.Element | null;
  switch (status.state) {
    case 'installed':
      description = (
        <span className="font-medium fg-success">
          Downloaded. Voice works offline.
        </span>
      );
      control = (
        <Button
          size="compact"
          variant="secondary"
          onClick={() => act(() => voice.model.remove())}
          disabled={busy}
          data-testid="voice-model-remove"
        >
          Remove voices
        </Button>
      );
      break;
    case 'downloading':
    case 'verifying': {
      const percent = percentOf(status);
      const label =
        status.state === 'verifying' ? 'Checking files' : 'Downloading';
      description = (
        <span className="flex flex-col gap-1.5">
          <span>
            {label}… {formatSize(status.progress?.receivedBytes ?? 0)} of {size}
          </span>
          <ProgressBar
            value={percent}
            label={`${label} the voices`}
            hideLabel
            size="compact"
            valueText={`${percent}%`}
            dataTestId="voice-model-progress"
          />
        </span>
      );
      control = (
        <Button
          size="compact"
          variant="secondary"
          onClick={() => act(() => voice.model.cancel())}
          disabled={busy}
          data-testid="voice-model-cancel"
        >
          Cancel download
        </Button>
      );
      break;
    }
    case 'failed':
      description = (
        <StatusLabel tone="attention">
          {status.failure?.code === 'sourceUnavailable'
            ? 'This build has no download location for the voices.'
            : `Download failed. ${status.failure?.message ?? ''}`.trim()}
        </StatusLabel>
      );
      control = status.sourceConfigured ? download : null;
      break;
    default:
      description = (
        <span>
          {status.sourceConfigured
            ? 'Not downloaded. Downloads the first time you use read aloud or voice mode.'
            : "Not downloaded. This build doesn't download them."}
        </span>
      );
      control = download;
  }
  return (
    <SettingsRowsRow
      label={status.model.displayName}
      dataTestId="voice-model-row"
      description={
        error ? (
          <StatusLabel tone="attention" data-testid="voice-model-error">
            {error}
          </StatusLabel>
        ) : (
          description
        )
      }
      control={control}
    />
  );
}

/**
 * The voice and speed. A change shows and saves at once; when its save
 * fails, the controls go back to what is stored and `saveFailed` is set
 * until the next change. `whenSaved` resolves once every change so far
 * settled: true when none of them failed meanwhile.
 */
function useSavedVoicePreferences(voice: VoiceFeaturesClient): {
  readonly preferences: VoicePreferences | null;
  readonly saveFailed: boolean;
  readonly save: (patch: Partial<VoicePreferences>) => void;
  readonly whenSaved: () => Promise<boolean>;
} {
  const [preferences, setPreferences] = useState<VoicePreferences | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const saves = useRef<Promise<void>>(Promise.resolve());
  const changes = useRef(0);
  const failures = useRef(0);
  /** A save failed while a later change was still saving. */
  const stale = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void voice.preferences.get().then((next) => {
      if (!cancelled) setPreferences(next);
    });
    return (): void => {
      cancelled = true;
    };
  }, [voice]);

  const save = useCallback(
    (patch: Partial<VoicePreferences>): void => {
      changes.current += 1;
      const change = changes.current;
      setPreferences((current) =>
        current ? { ...current, ...patch } : current,
      );
      setSaveFailed(false);
      /** Shows what is stored, once the last change settled. */
      const showStored = async (): Promise<void> => {
        if (change !== changes.current) return;
        stale.current = false;
        const stored = await voice.preferences.get().catch(() => null);
        if (stored && change === changes.current) setPreferences(stored);
      };
      const saved = voice.preferences.set(patch).then(
        async () => {
          if (stale.current) await showStored();
        },
        async () => {
          failures.current += 1;
          stale.current = true;
          setSaveFailed(true);
          await showStored();
        },
      );
      saves.current = Promise.all([saves.current, saved]).then(() => undefined);
    },
    [voice],
  );

  const whenSaved = useCallback(async (): Promise<boolean> => {
    const before = failures.current;
    await saves.current;
    return failures.current === before;
  }, []);

  return { preferences, saveFailed, save, whenSaved };
}

/**
 * The voice model (only while the paid voice can speak), the voice picker
 * with Preview, and the speaking speed. A change saves at once, and Preview
 * waits for it: main reads the voice when a session starts, so Preview plays
 * what the next read aloud will (a billed read with the paid voice).
 *
 * The voice and speed rows follow the voice that speaks now: with the paid
 * voice unavailable they show the free voice's choices, whatever is saved,
 * and the saved choice comes back once it is available again.
 */
function SpeakingVoiceRows({
  voice,
  cloudModel,
  available,
  preferences,
  saveFailed,
  save,
  whenSaved,
}: {
  readonly voice: VoiceFeaturesClient;
  /** The paid model that speaks now, or null for the free voice. */
  readonly cloudModel: CloudSpeechModel | null;
  readonly available: boolean;
  readonly preferences: VoicePreferences | null;
  readonly saveFailed: boolean;
  readonly save: (patch: Partial<VoicePreferences>) => void;
  readonly whenSaved: () => Promise<boolean>;
}): JSX.Element {
  const [localVoices, setLocalVoices] = useState<
    readonly { readonly id: string; readonly label: string }[]
  >([]);
  const preview = useReadAloudTurnState(voice, PREVIEW_KEY);

  useEffect(() => {
    let cancelled = false;
    void voice.model.status().then((status) => {
      if (!cancelled && status.model) setLocalVoices(status.model.voices);
    });
    return (): void => {
      cancelled = true;
    };
  }, [voice]);

  const previewing = preview.phase !== 'idle' && preview.phase !== 'failed';
  const togglePreview = (): void => {
    if (previewing) {
      voice.readAloud.toggle(PREVIEW_KEY, PREVIEW_TEXT);
      return;
    }
    // A failed save shows its message instead of playing the old voice.
    void whenSaved().then((saved) => {
      if (saved) voice.readAloud.toggle(PREVIEW_KEY, PREVIEW_TEXT);
    });
  };

  const voices = cloudModel ? cloudModel.voices : localVoices;
  const savedVoice = cloudModel ? preferences?.cloudVoice : preferences?.voice;
  // Main speaks with the default voice when the saved one isn't offered (a
  // local voice not installed, a cloud voice no longer listed); show it.
  const shownVoice =
    preferences === null
      ? null
      : voices.some(({ id }) => id === savedVoice)
        ? (savedVoice ?? null)
        : cloudModel
          ? cloudModel.defaultVoiceId
          : (voices[0]?.id ?? null);
  const speeds: readonly string[] = cloudModel
    ? cloudModel.speeds.map(String)
    : SPEEDS;
  // Each voice model shows the stored speed as its nearest step, and keeps
  // the stored speed until the person picks a step.
  const shownSpeed =
    preferences === null
      ? null
      : cloudModel
        ? String(snapCloudSpeechSpeed(cloudModel, preferences.speed))
        : speedValue(preferences.speed);

  return (
    <>
      {available ? (
        <SettingsRowsRow
          label="Voice model"
          htmlFor="settings-voice-model"
          dataTestId="voice-model-picker-row"
          control={
            <SettingsSelect<SpeechModelValue>
              id="settings-voice-model"
              aria-label="Voice model"
              options={SPEECH_MODEL_OPTIONS}
              value={preferences?.speechModel ?? null}
              onValueChange={(next) => save({ speechModel: next })}
              disabled={preferences === null}
              data-testid="voice-model-picker"
            />
          }
        />
      ) : null}
      <SettingsRowsRow
        label="Voice"
        htmlFor="settings-voice-picker"
        dataTestId="voice-picker-row"
        description={
          saveFailed ? (
            <StatusLabel tone="attention" data-testid="voice-save-error">
              Couldn't save that change. Choose it again.
            </StatusLabel>
          ) : preview.phase === 'failed' ? (
            <StatusLabel tone="attention">{preview.message}</StatusLabel>
          ) : preview.phase === 'preparing' ? (
            preview.percent === null ? (
              'Getting voice ready…'
            ) : (
              `Getting voice ready, ${preview.percent}%`
            )
          ) : (
            'Reads replies aloud and speaks in voice mode.'
          )
        }
        control={
          <>
            <Button
              size="compact"
              variant="secondary"
              onClick={togglePreview}
              disabled={preferences === null}
              data-testid="voice-preview"
            >
              {previewing ? 'Stop' : 'Preview'}
            </Button>
            <SettingsSelect
              id="settings-voice-picker"
              aria-label="Voice"
              options={voices.map(({ id, label }) => ({ value: id, label }))}
              value={shownVoice}
              onValueChange={(next) =>
                save(cloudModel ? { cloudVoice: next } : { voice: next })
              }
              disabled={preferences === null || voices.length === 0}
              data-testid="voice-picker"
            />
          </>
        }
      />
      <SettingsRowsRow
        label="Speaking speed"
        dataTestId="voice-speed-row"
        control={
          <SegmentedControl
            label="Speaking speed"
            value={shownSpeed}
            options={speeds.map((value) => ({
              value,
              label: speedLabel(Number(value)),
              dataTestId: `voice-speed-${value}`,
            }))}
            onChange={(next) => save({ speed: Number(next) })}
            disabled={preferences === null}
            dataTestId="voice-speed"
          />
        }
      />
    </>
  );
}

/**
 * Under the Speaking voice group while a paid voice speaks and a conclusive
 * read says no wallet that could pay has credits. Speech then uses the free
 * voice, so the notice says so and offers the purchase.
 */
function CloudSpeechCreditsNotice(): JSX.Element {
  return (
    <CreditsNotice
      condition="out_of_credits"
      outOfCredits
      owner={{ kind: 'personal' }}
      placement="card"
      title="No credits"
      data-testid="voice-cloud-credits-notice"
    >
      Speech uses the Standard voice until you add credits.
    </CreditsNotice>
  );
}

/**
 * The Speaking voice section: one voice for read aloud, voice mode and
 * calls. The paid model applies only while it can speak; the credits notice
 * shows only while it does.
 */
function SpeakingVoiceSection({
  voice,
}: {
  readonly voice: VoiceFeaturesClient;
}): JSX.Element {
  const { preferences, saveFailed, save, whenSaved } =
    useSavedVoicePreferences(voice);
  const available = useCloudSpeechAvailable(voice);
  const cloudModel =
    available && preferences && preferences.speechModel !== LOCAL_SPEECH_MODEL
      ? (findCloudSpeechModel(preferences.speechModel) ?? null)
      : null;
  const funding = useCloudSpeechFunding(voice, cloudModel !== null);
  return (
    <SettingsRowsSection
      title="Speaking voice"
      dataTestId="voice-speaking-voice"
    >
      <SettingsRowsGroup>
        <SpeakingVoiceRows
          voice={voice}
          cloudModel={cloudModel}
          available={available}
          preferences={preferences}
          saveFailed={saveFailed}
          save={save}
          whenSaved={whenSaved}
        />
      </SettingsRowsGroup>
      {funding === 'unfunded' ? <CloudSpeechCreditsNotice /> : null}
    </SettingsRowsSection>
  );
}

/** The Default choice's value in Settings' voice mode pickers. */
const DEFAULT_CHOICE = 'default';

type UnavailableAgentModel = NonNullable<VoiceAgentModelChoices['unavailable']>;

/**
 * The voice agent model picker's items (CAN-8635): a saved model the host
 * no longer offers, shown as unavailable as Settings, Models shows one,
 * then the Small tasks model and the host's models by provider.
 */
function agentModelItems(
  choices: VoiceAgentModelChoices | null,
  unavailable: UnavailableAgentModel | null,
): SettingsSelectItem[] {
  return [
    ...(unavailable
      ? [{ value: unavailable.id, label: `${unavailable.label} (unavailable)` }]
      : []),
    // The same name Settings gives the model this follows.
    { value: DEFAULT_CHOICE, label: 'Small tasks' },
    ...(choices?.groups ?? []).map((group) => ({
      label: group.label,
      options: group.options.map(({ id, label }) => ({ value: id, label })),
    })),
  ];
}

/**
 * Under the voice agent model row while its saved model can't run. Voice
 * mode never answers with another model in its place, so the warning says
 * it can't answer, and Choose a model opens the picker.
 */
function UnavailableAgentModelNotice({
  model,
  onChooseModel,
}: {
  readonly model: UnavailableAgentModel;
  readonly onChooseModel: () => void;
}): JSX.Element {
  return (
    <Notice
      intent="attention"
      title={`${model.label} isn't available on this computer right now`}
      data-testid="voice-agent-model-unavailable"
      actions={
        <NoticeButton
          variant="secondary"
          onClick={onChooseModel}
          data-testid="voice-agent-model-unavailable-choose-model"
        >
          {MODEL_REPLACED_CHOOSE_MODEL_LABEL}
        </NoticeButton>
      }
    >
      {model.localModel
        ? "Voice mode can't answer until you start Ollama or choose another model."
        : "Voice mode can't answer until you choose another model."}
    </Notice>
  );
}

/**
 * Voice mode's settings (CAN-8468): the voice agent's model (the quick-tasks
 * model unless the person picks another), whether it asks before handing
 * work off, and the microphone it listens with. A change saves at once.
 */
function VoiceModeRows({
  voice,
}: {
  readonly voice: VoiceFeaturesClient;
}): JSX.Element {
  const [preferences, setPreferences] = useState<VoicePreferences | null>(null);
  const [models, setModels] = useState<VoiceAgentModelChoices | null>(null);
  const [microphones, setMicrophones] = useState<readonly VoiceChoiceOption[]>(
    [],
  );
  const modelPickerRef = useRef<HTMLButtonElement>(null);
  const savedModel = preferences?.agentModel ?? null;

  // Read again for each saved model: the host says whether it still offers it.
  useEffect(() => {
    let cancelled = false;
    void voice.agentModels(savedModel).then((next) => {
      if (!cancelled) setModels(next);
    });
    return (): void => {
      cancelled = true;
    };
  }, [voice, savedModel]);

  useEffect(() => {
    let cancelled = false;
    void voice.preferences.get().then((next) => {
      if (!cancelled) setPreferences(next);
    });
    void voice.microphones().then(
      (next) => {
        if (!cancelled) setMicrophones(next);
      },
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [voice]);

  const save = (patch: Partial<VoicePreferences>): void => {
    setPreferences((current) => (current ? { ...current, ...patch } : current));
    void voice.preferences.set(patch);
  };
  // Only the answer for the model saved now: a reply for the one before
  // may still be showing.
  const unavailable =
    models?.unavailable && models.unavailable.id === savedModel
      ? models.unavailable
      : null;

  return (
    <>
      <SettingsRowsRow
        label="Voice agent model"
        htmlFor="settings-voice-agent-model"
        dataTestId="voice-agent-model-row"
        description="Answers you in voice mode and reads the chat's recent messages to do it. Real work goes to the chat's own agent."
        control={
          <SettingsSelect
            ref={modelPickerRef}
            id="settings-voice-agent-model"
            aria-label="Voice agent model"
            options={agentModelItems(models, unavailable)}
            value={
              preferences === null
                ? null
                : (preferences.agentModel ?? DEFAULT_CHOICE)
            }
            onValueChange={(next) =>
              save({ agentModel: next === DEFAULT_CHOICE ? null : next })
            }
            disabled={preferences === null}
            data-testid="voice-agent-model"
          />
        }
      >
        {unavailable ? (
          <UnavailableAgentModelNotice
            model={unavailable}
            onChooseModel={(): void => {
              modelPickerRef.current?.focus();
              modelPickerRef.current?.click();
            }}
          />
        ) : null}
      </SettingsRowsRow>
      <SettingsRowsRow
        label="Ask before handing off"
        htmlFor="settings-voice-handoff-asks-first"
        dataTestId="voice-handoff-asks-first-row"
        description="The voice agent checks with you before it sends work to the chat's agent."
        control={
          <ToggleSwitch
            id="settings-voice-handoff-asks-first"
            label="Ask before handing off"
            checked={preferences?.handoffAsksFirst === true}
            disabled={preferences === null}
            onChange={(next) => save({ handoffAsksFirst: next })}
            dataTestId="voice-handoff-asks-first"
          />
        }
      />
      <SettingsRowsRow
        label="Microphone"
        htmlFor="settings-voice-microphone"
        dataTestId="voice-microphone-row"
        description="What voice mode listens with."
        control={
          <SettingsSelect
            id="settings-voice-microphone"
            aria-label="Microphone"
            options={[
              { value: DEFAULT_CHOICE, label: 'System default' },
              ...microphones.map(({ id, label }) => ({ value: id, label })),
            ]}
            value={
              preferences === null
                ? null
                : microphones.some(({ id }) => id === preferences.microphoneId)
                  ? (preferences.microphoneId ?? DEFAULT_CHOICE)
                  : DEFAULT_CHOICE
            }
            onValueChange={(next) =>
              save({ microphoneId: next === DEFAULT_CHOICE ? null : next })
            }
            disabled={preferences === null}
            data-testid="voice-microphone"
          />
        }
      />
    </>
  );
}

/**
 * The Voice settings tab's shared sections (CAN-8467, CAN-8468, CAN-9879):
 * the speaking voice (its model, voice and speed), voice mode's settings,
 * then the speech models voice features download. Renders nothing
 * where voice features are unavailable or off. Hosts add their own rows
 * after these (desktop's Dictation).
 */
export function VoiceSettingsSections({
  modelRows,
}: {
  /** Host rows after the voices' row, such as another speech model's. */
  readonly modelRows?: ReactNode;
} = {}): JSX.Element | null {
  const voice = useVoiceFeatures();
  if (voice === null) return null;
  return (
    <>
      <SpeakingVoiceSection voice={voice} />
      <SettingsRowsSection title="Voice mode" dataTestId="voice-mode-settings">
        <SettingsRowsGroup>
          <VoiceModeRows voice={voice} />
        </SettingsRowsGroup>
      </SettingsRowsSection>
      <SettingsRowsSection
        title="Speech models"
        description="The Standard voice and dictation run on this computer. These files download once."
        dataTestId="voice-speech-models"
      >
        <SettingsRowsGroup>
          <VoiceModelRow voice={voice} />
          {modelRows}
        </SettingsRowsGroup>
      </SettingsRowsSection>
    </>
  );
}
