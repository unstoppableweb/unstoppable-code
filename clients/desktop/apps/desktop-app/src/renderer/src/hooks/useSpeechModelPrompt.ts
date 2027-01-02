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

type Phase = 'idle' | 'pending' | 'starting' | 'waiting';

const MAX_READ_FAILURES = 3;

const MAX_NOT_INSTALLED_READS = 3;
const NOT_INSTALLED_RECHECK_MS = 500;

export interface UseSpeechModelPromptInput {
  readonly voice: UseVoiceTranscriptionResult;
  readonly enabled: boolean;
  readonly resetKey: string | null;
}

export interface UseSpeechModelPromptResult {
  readonly downloading: boolean;
  readonly percent: number | null;
  readonly preparing: boolean;
  readonly cancel: () => void;
  readonly interceptStart: () => boolean;
}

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
      reset();
      setPercent(null);
      setPhaseState(next);
    },
    [reset],
  );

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
        if (afterNotInstalled) leave();
        return;
      case 'verifying':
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
      const before = await window.api.voice.speechModel.status();
      if (epoch !== phaseEpochRef.current) return before;
      startedDownloadRef.current =
        before.state !== 'downloading' && before.state !== 'verifying';
      return window.api.voice.speechModel.install();
    });
  }, [request, enabled, resetKey, ownerId, act, setPhase]);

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

  const owner = useSyncExternalStore(
    subscribeSpeechModelAutostart,
    getSpeechModelAutostartOwner,
  );
  useEffect(() => {
    if (phaseRef.current === 'waiting' && owner === null) setPhase('idle');
  }, [owner, phase, setPhase]);

  const cancel = useCallback((): void => {
    if (phaseRef.current !== 'pending') return;
    leave();
    if (!startedDownloadRef.current) return;
    void window.api.voice.speechModel.cancel().catch(reportClientAppError);
  }, [leave]);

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
