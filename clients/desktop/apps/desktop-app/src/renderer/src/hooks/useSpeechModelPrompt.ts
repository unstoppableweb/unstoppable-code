import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  clearSpeechModelAutostart,
  getSpeechModelAutostartOwner,
  hasOtherSpeechModelAutostartOwner,
  isSpeechModelAutostartOwner,
  subscribeSpeechModelAutostart,
  tryClaimSpeechModelAutostart,
} from '../lib/voice/speech-model-autostart';
import {
  speechModelCheckFailedGuidance,
  speechModelDownloadFailedGuidance,
  speechModelLoadFailedGuidance,
} from '../lib/voice/voice-error';
import {
  percentOf,
  useSpeechModelStatus,
  type SpeechModelResult,
} from './useSpeechModelStatus';
import type { UseVoiceTranscriptionResult } from './useVoiceTranscription';

/**
 * `pending`: this composer started the download and owns the automatic
 * start. `starting`: the model verified and the automatic start runs.
 * `waiting`: another composer owns the download; this one only shows its
 * mic as preparing.
 */
type Phase = 'idle' | 'pending' | 'starting' | 'waiting';

/** Failed status reads in a row, while pending, before giving up. */
const MAX_READ_FAILURES = 3;

/**
 * `notInstalled` answers in a row, while pending, before treating the
 * download as cancelled or removed in Settings. A read taken while the
 * install finishes can briefly answer `notInstalled`.
 */
const MAX_NOT_INSTALLED_READS = 3;
/** How long to wait before reading again after a `notInstalled` answer. */
const NOT_INSTALLED_RECHECK_MS = 500;

export interface UseSpeechModelPromptInput {
  readonly voice: UseVoiceTranscriptionResult;
  /** The host's full mic-available condition. */
  readonly enabled: boolean;
  /** The destination; `null` means there is none, and nothing is offered. */
  readonly resetKey: string | null;
}

export interface UseSpeechModelPromptResult {
  /**
   * This composer is downloading the speech model for its take: the
   * recording row shows the download's progress in place of the words.
   */
  readonly downloading: boolean;
  /** The download's progress while `downloading`; null before the first read. */
  readonly percent: number | null;
  /** The mic shows "Downloading the speech model…" and takes no starts. */
  readonly preparing: boolean;
  /**
   * No take starts, and a download this composer started stops (one it
   * joined goes on). Partial files stay, so the next download picks up
   * where it stopped.
   */
  readonly cancel: () => void;
  /**
   * Call before a mic or shortcut start. True when another composer owns the
   * download: this one shows the preparing mic instead, and must not start.
   */
  readonly interceptStart: () => boolean;
}

/**
 * The speech model download from the composer's microphone, as voice mode
 * gets ready on first use: a mic click with no model starts the download
 * at once, the recording row shows its progress, and the first composer to
 * start it starts dictation once the model verifies (CAN-7341). Every
 * asynchronous result is applied only in the phase it was started in.
 */
export function useSpeechModelPrompt({
  voice,
  enabled,
  resetKey,
}: UseSpeechModelPromptInput): UseSpeechModelPromptResult {
  const ownerId = useId();
  const [phase, setPhaseState] = useState<Phase>('idle');
  const phaseRef = useRef<Phase>('idle');
  const phaseEpochRef = useRef(0);
  const [percent, setPercent] = useState<number | null>(null);
  /** This composer's install started the download (rather than joining one). */
  const startedDownloadRef = useRef(false);
  const readFailuresRef = useRef(0);
  const notInstalledReadsRef = useRef(0);
  const recheckTimerRef = useRef<number | null>(null);
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const onResultRef = useRef<(result: SpeechModelResult) => void>(() => {});

  const { refresh, act, reset } = useSpeechModelStatus({
    fetchOnMount: false,
    poll: phase === 'pending',
    onResult: (result) => onResultRef.current(result),
  });

  const setPhase = useCallback(
    (next: Phase): void => {
      phaseEpochRef.current += 1;
      if (recheckTimerRef.current !== null) {
        window.clearTimeout(recheckTimerRef.current);
        recheckTimerRef.current = null;
      }
      phaseRef.current = next;
      // Every phase starts with a fresh status: nothing read for an earlier
      // phase can drive this one.
      reset();
      setPercent(null);
      setPhaseState(next);
    },
    [reset],
  );

  /** Back to idle; the owner gives up its claim on the automatic start. */
  const leave = useCallback((): void => {
    clearSpeechModelAutostart(ownerId);
    setPhase('idle');
  }, [ownerId, setPhase]);

  const startAutomatically = useCallback((): void => {
    setPhase('starting');
    const epoch = phaseEpochRef.current;
    void voiceRef.current.start({ origin: 'auto' }).then((outcome) => {
      if (epoch !== phaseEpochRef.current) return;
      if (outcome === 'speech-model-missing') {
        voiceRef.current.reportError(speechModelLoadFailedGuidance());
      }
      leave();
    });
  }, [leave, setPhase]);

  onResultRef.current = (result: SpeechModelResult): void => {
    if (phaseRef.current !== 'pending') return;
    if ('error' in result) {
      if (result.kind === 'action') {
        voiceRef.current.reportError(speechModelDownloadFailedGuidance());
        leave();
        return;
      }
      readFailuresRef.current += 1;
      if (readFailuresRef.current >= MAX_READ_FAILURES) {
        voiceRef.current.reportError(speechModelCheckFailedGuidance());
        leave();
      }
      return;
    }
    readFailuresRef.current = 0;
    const { status } = result;
    const afterNotInstalled = notInstalledReadsRef.current > 0;
    if (status.state !== 'notInstalled') notInstalledReadsRef.current = 0;
    if (!status.sourceConfigured) {
      voiceRef.current.reportError(speechModelDownloadFailedGuidance());
      leave();
      return;
    }
    if (status.progress) setPercent(percentOf(status));
    switch (status.state) {
      case 'downloading':
        // Downloading again after `notInstalled` is a new attempt: the one
        // this composer chose was cancelled in Settings and someone started
        // another. That one doesn't start dictation here.
        if (afterNotInstalled) leave();
        return;
      case 'verifying':
        // Straight to verifying (or installed) after `notInstalled` is the
        // same install finishing; keep the claim.
        return;
      case 'installed':
        if (isSpeechModelAutostartOwner(ownerId)) startAutomatically();
        else leave();
        return;
      case 'failed':
        voiceRef.current.reportError(speechModelDownloadFailedGuidance());
        leave();
        return;
      case 'notInstalled': {
        // Cancelled or removed in Settings, unless the install is finishing:
        // read again a few times before going back to idle, with no error.
        notInstalledReadsRef.current += 1;
        if (notInstalledReadsRef.current >= MAX_NOT_INSTALLED_READS) {
          leave();
          return;
        }
        const epoch = phaseEpochRef.current;
        recheckTimerRef.current = window.setTimeout(() => {
          recheckTimerRef.current = null;
          if (epoch === phaseEpochRef.current) void refresh();
        }, NOT_INSTALLED_RECHECK_MS);
        return;
      }
      case 'unsupported':
        leave();
        return;
    }
  };

  // A request from this destination starts the download, or waits behind
  // the composer that owns it.
  const request = voice.speechModelRequest;
  const handledSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (request === null || handledSeqRef.current === request.seq) return;
    handledSeqRef.current = request.seq;
    if (!enabled || resetKey === null || request.destinationKey !== resetKey)
      return;
    if (phaseRef.current !== 'idle') return;
    if (!tryClaimSpeechModelAutostart(ownerId)) {
      setPhase('waiting');
      return;
    }
    readFailuresRef.current = 0;
    notInstalledReadsRef.current = 0;
    startedDownloadRef.current = false;
    setPhase('pending');
    const epoch = phaseEpochRef.current;
    void act(async () => {
      // Joining a download Settings already started: discarding here must
      // not stop it.
      const before = await window.api.voice.speechModel.status();
      // Discarded while the status was read: start nothing.
      if (epoch !== phaseEpochRef.current) return before;
      startedDownloadRef.current =
        before.state !== 'downloading' && before.state !== 'verifying';
      return window.api.voice.speechModel.install();
    });
  }, [request, enabled, resetKey, ownerId, act, setPhase]);

  // A destination change, or a mic that becomes unavailable, ends everything
  // this composer started; a start in flight is cancelled first.
  const previousKeyRef = useRef(resetKey);
  useEffect(() => {
    const keyChanged = previousKeyRef.current !== resetKey;
    previousKeyRef.current = resetKey;
    if (!keyChanged && enabled && resetKey !== null) return;
    const current = phaseRef.current;
    if (current === 'starting') void voiceRef.current.cancel();
    if (current === 'idle') {
      phaseEpochRef.current += 1;
      return;
    }
    leave();
  }, [resetKey, enabled, leave]);

  // On unmount, give up the claim; the voice hook cancels its own take.
  useEffect(
    () => (): void => {
      phaseEpochRef.current += 1;
      if (recheckTimerRef.current !== null) {
        window.clearTimeout(recheckTimerRef.current);
      }
      clearSpeechModelAutostart(ownerId);
    },
    [ownerId],
  );

  // A composer waiting behind another returns to idle once nobody owns the
  // download.
  const owner = useSyncExternalStore(
    subscribeSpeechModelAutostart,
    getSpeechModelAutostartOwner,
  );
  useEffect(() => {
    if (phaseRef.current === 'waiting' && owner === null) setPhase('idle');
  }, [owner, phase, setPhase]);

  // A mic click starts the download without asking, as voice mode does, so
  // discarding it right away stops it again.
  const cancel = useCallback((): void => {
    if (phaseRef.current !== 'pending') return;
    leave();
    if (!startedDownloadRef.current) return;
    // Nothing waits on it any more: a failed cancel only goes to the error
    // reports, and Settings still shows the download.
    void window.api.voice.speechModel.cancel().catch(reportClientAppError);
  }, [leave]);

  // The first composer to start the download starts dictation; until it
  // has, a mic or shortcut start anywhere else only shows the download
  // (AC 8).
  const interceptStart = useCallback((): boolean => {
    if (!hasOtherSpeechModelAutostartOwner(ownerId)) return false;
    if (phaseRef.current === 'idle') setPhase('waiting');
    return true;
  }, [ownerId, setPhase]);

  return {
    downloading: phase === 'pending',
    percent,
    preparing:
      phase === 'pending' || phase === 'starting' || phase === 'waiting',
    cancel,
    interceptStart,
  };
}
