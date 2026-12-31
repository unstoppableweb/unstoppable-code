import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { AppleSpeechBridgeProvider } from '../lib/voice/apple-speech-bridge';
import {
  VoiceMicrophoneError,
  VoicePermissionError,
  VoiceUnsupportedError,
  type VoiceSessionState,
  type VoiceTranscriptionProvider,
} from '../lib/voice/voice-types';
import {
  classifyVoiceError,
  guidanceForMicrophoneFailure,
  speechModelMissingGuidance,
  unknownMicrophoneFailureGuidance,
  type VoiceErrorGuidance,
} from '../lib/voice/voice-error';
import type { VoiceTarget } from '../lib/voice/voice-target';
import {
  createVoiceModeCues,
  type VoiceModeCues,
} from '@canopy/ui-app/voice/voice-mode-cues';
import {
  beginDictationSession,
  dictationFailureReasonForStartError,
  type DictationFailureReason,
  type DictationSessionTelemetry,
  type DictationSurface,
} from '../lib/voice/dictationSessionTelemetry';

export interface UseVoiceTranscriptionOptions {
  target: VoiceTarget | null;
  cues?: VoiceModeCues | null;
  destinationKey?: string | null;
  onFinalCommitted?: (text: string) => void;
  provider?: VoiceTranscriptionProvider;
  telemetrySurface?: DictationSurface | null;
  speechModelOffer?: { readonly destinationKey: string };
}

export interface VoiceStopOptions {
  send?: boolean;
}

export type VoiceStartOutcome =
  | 'started'
  | 'speech-model-missing'
  | 'failed'
  | 'cancelled';

export interface SpeechModelRequest {
  readonly seq: number;
  readonly destinationKey: string;
}

export interface UseVoiceTranscriptionResult {
  state: VoiceSessionState;
  finishing: boolean;
  error: string | null;
  errorGuidance: VoiceErrorGuidance | null;
  dismissError: () => void;
  start: (options?: {
    readonly origin?: 'user' | 'auto';
  }) => Promise<VoiceStartOutcome>;
  stop: (options?: VoiceStopOptions) => Promise<void>;
  cancel: () => Promise<void>;
  readLevel: () => number;
  speechModelRequest: SpeechModelRequest | null;
  reportError: (guidance: VoiceErrorGuidance) => void;
}

interface OfferRequest {
  readonly id: number;
  readonly destinationGeneration: number;
  published: boolean;
}

function guidanceForStartError(error: unknown): VoiceTakeFailure {
  const reason = dictationFailureReasonForStartError(error);
  if (error instanceof VoiceMicrophoneError) {
    const guidance = guidanceForMicrophoneFailure(error.reason);
    return { guidance, message: guidance.title, reason };
  }
  if (error instanceof VoicePermissionError) {
    const guidance = unknownMicrophoneFailureGuidance(error.message || null);
    return { guidance, message: guidance.title, reason };
  }
  if (
    error instanceof VoiceUnsupportedError &&
    error.code === 'model-missing'
  ) {
    const guidance = speechModelMissingGuidance();
    return { guidance, message: error.message || guidance.title, reason };
  }
  if (error instanceof VoiceUnsupportedError) {
    const message =
      error.message || 'Voice input is not supported on this device.';
    return { guidance: classifyVoiceError(message), message, reason };
  }
  const message =
    error instanceof Error && error.message
      ? error.message
      : 'Voice input failed to start';
  return { guidance: classifyVoiceError(message), message, reason };
}

interface VoiceTakeFailure {
  message: string;
  guidance: VoiceErrorGuidance;
  reason: DictationFailureReason;
}

function failureFromMessage(
  message: string,
  reason: DictationFailureReason,
): VoiceTakeFailure {
  return { message, guidance: classifyVoiceError(message), reason };
}

interface VoiceTake {
  readonly owner: number;
  readonly version: number;
  readonly target: VoiceTarget | null;
  transcript: string;
  terminal: boolean;
  sendRequested: boolean;
  listening: boolean;
  readonly telemetry: DictationSessionTelemetry | null;
}

const DICTATION_CUES = createVoiceModeCues(reportClientAppError);

export function useVoiceTranscription(
  options: UseVoiceTranscriptionOptions,
): UseVoiceTranscriptionResult {
  const {
    target,
    destinationKey,
    onFinalCommitted,
    provider,
    telemetrySurface,
    speechModelOffer,
    cues = DICTATION_CUES,
  } = options;
  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const offerKey = speechModelOffer?.destinationKey;
  const [state, setState] = useState<VoiceSessionState>('idle');
  const [stopRequested, setStopRequested] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guidance, setGuidance] = useState<VoiceErrorGuidance | null>(null);
  const [guidanceDismissed, setGuidanceDismissed] = useState(false);
  const providerRef = useRef<VoiceTranscriptionProvider | null>(null);
  const targetRef = useRef<VoiceTarget | null>(target);
  const destinationKeyRef = useRef(destinationKey);
  const onFinalCommittedRef = useRef<typeof onFinalCommitted>(onFinalCommitted);
  const telemetrySurfaceRef = useRef(telemetrySurface);
  const requestVersionRef = useRef(0);
  const takeRef = useRef<VoiceTake | null>(null);
  const peakLevelRef = useRef(0);
  const offerKeyRef = useRef(offerKey);
  offerKeyRef.current = offerKey;
  const destinationGenerationRef = useRef(0);
  const offerRequestRef = useRef<OfferRequest | null>(null);
  const requestSeqRef = useRef(0);
  const [speechModelRequest, setSpeechModelRequest] =
    useState<SpeechModelRequest | null>(null);

  const offerTargetRef = useRef({ target, offerKey });
  useEffect(() => {
    const previous = offerTargetRef.current;
    if (previous.target === target && previous.offerKey === offerKey) return;
    offerTargetRef.current = { target, offerKey };
    destinationGenerationRef.current += 1;
    offerRequestRef.current = null;
  }, [target, offerKey]);

  useEffect(() => {
    onFinalCommittedRef.current = onFinalCommitted;
  }, [onFinalCommitted]);

  useEffect(() => {
    telemetrySurfaceRef.current = telemetrySurface;
  }, [telemetrySurface]);

  const discardTake = useCallback((): void => {
    requestVersionRef.current += 1;
    const take = takeRef.current;
    if (take) {
      take.terminal = true;
      take.target?.preview('');
      take.telemetry?.end({ outcome: 'discarded' });
      if (take.listening) cuesRef.current?.ended();
    }
    takeRef.current = null;
  }, []);

  useLayoutEffect(
    () =>
      useWorkspaceContextStore.subscribe((next, previous) => {
        if (next.accountEpoch === previous.accountEpoch) return;
        offerRequestRef.current = null;
        setSpeechModelRequest(null);
        if (!takeRef.current) return;
        discardTake();
        void providerRef.current?.cancel();
        setState('idle');
      }),
    [discardTake],
  );

  useLayoutEffect(() => {
    if (
      targetRef.current === target &&
      destinationKeyRef.current === destinationKey
    )
      return;
    targetRef.current = target;
    destinationKeyRef.current = destinationKey;
    if (!takeRef.current) return;
    discardTake();
    void providerRef.current?.cancel();
    setState('idle');
  }, [target, destinationKey, discardTake]);

  useEffect(() => {
    providerRef.current = provider ?? new AppleSpeechBridgeProvider();
    return (): void => {
      offerRequestRef.current = null;
      discardTake();
      void providerRef.current?.cancel();
      providerRef.current = null;
    };
  }, [provider, discardTake]);

  const isLive = useCallback(
    (take: VoiceTake): boolean =>
      !take.terminal &&
      take.version === requestVersionRef.current &&
      take.owner === useWorkspaceContextStore.getState().accountEpoch,
    [],
  );

  const finishTake = useCallback(
    (
      take: VoiceTake,
      finalText: string | null,
      failure: VoiceTakeFailure | null,
    ): void => {
      if (!isLive(take)) return;
      take.terminal = true;
      const transcript =
        finalText !== null && finalText.trim() ? finalText : take.transcript;
      take.transcript = '';
      take.target?.preview('');
      if (take.listening) cuesRef.current?.ended();
      if (takeRef.current === take) takeRef.current = null;
      let outcome = failure;
      let inserted = false;
      const destination = targetRef.current;
      if (transcript.trim() && destination && destination === take.target) {
        try {
          destination.commitFinal(transcript);
          inserted = true;
        } catch {
          outcome ??= failureFromMessage(
            "Couldn't insert the dictated text",
            'insert_failed',
          );
        }
        if (inserted) onFinalCommittedRef.current?.(transcript);
      }
      if (outcome) {
        take.telemetry?.end({
          outcome: 'failed',
          failureReason: outcome.reason,
        });
        setError(outcome.message);
        setGuidance(outcome.guidance);
        setGuidanceDismissed(false);
        setState('error');
        return;
      }
      take.telemetry?.end({
        outcome: inserted
          ? take.sendRequested
            ? 'sent'
            : 'inserted'
          : 'discarded',
      });
      setState('idle');
    },
    [isLive],
  );

  const start = useCallback(
    async (
      startOptions: { readonly origin?: 'user' | 'auto' } = {},
    ): Promise<VoiceStartOutcome> => {
      const activeProvider = providerRef.current;
      if (!activeProvider) return 'cancelled';
      if (state === 'connecting' || state === 'listening') return 'cancelled';
      if (takeRef.current) discardTake();
      const requestVersion = requestVersionRef.current + 1;
      requestVersionRef.current = requestVersion;
      const surface = telemetrySurfaceRef.current;
      const take: VoiceTake = {
        owner: useWorkspaceContextStore.getState().accountEpoch,
        version: requestVersion,
        target: targetRef.current,
        transcript: '',
        terminal: false,
        sendRequested: false,
        listening: false,
        telemetry: surface ? beginDictationSession(surface) : null,
      };
      takeRef.current = take;
      const offerRequest: OfferRequest | null =
        startOptions.origin === 'auto'
          ? null
          : {
              id: requestVersion,
              destinationGeneration: destinationGenerationRef.current,
              published: false,
            };
      offerRequestRef.current = offerRequest;
      setError(null);
      setGuidance(null);
      setGuidanceDismissed(false);
      setStopRequested(false);
      setState('connecting');
      peakLevelRef.current = 0;
      try {
        await activeProvider.start({
          onInterim: (text) => {
            if (!isLive(take)) return;
            if (text.trim()) {
              take.transcript = text;
              take.target?.preview(text);
            }
            setState('listening');
          },
          onFinal: (text) => {
            finishTake(take, text, null);
          },
          onStopped: () => {
            finishTake(take, null, null);
          },
          onLevel: (level) => {
            if (!isLive(take)) return;
            peakLevelRef.current = Math.max(peakLevelRef.current, level);
          },
          onError: (message) => {
            finishTake(take, null, failureFromMessage(message, 'helper_error'));
          },
          onSpeechModelMissing: () => {
            const current = offerRequestRef.current;
            const key = offerKeyRef.current;
            if (
              key === undefined ||
              current === null ||
              current !== offerRequest ||
              current.destinationGeneration !==
                destinationGenerationRef.current ||
              current.published
            ) {
              return;
            }
            current.published = true;
            requestSeqRef.current += 1;
            setSpeechModelRequest({
              seq: requestSeqRef.current,
              destinationKey: key,
            });
          },
        });
        if (!isLive(take)) return 'cancelled';
        take.listening = true;
        cuesRef.current?.connected();
        setState('listening');
        return 'started';
      } catch (err) {
        if (
          err instanceof VoiceUnsupportedError &&
          err.code === 'model-missing'
        ) {
          if (offerKeyRef.current === undefined) {
            finishTake(take, null, guidanceForStartError(err));
          } else {
            if (isLive(take)) {
              take.telemetry?.end({
                outcome: 'failed',
                failureReason: dictationFailureReasonForStartError(err),
              });
            }
            finishTake(take, null, null);
          }
          return 'speech-model-missing';
        }
        const live = isLive(take);
        finishTake(take, null, guidanceForStartError(err));
        return live ? 'failed' : 'cancelled';
      }
    },
    [state, isLive, finishTake, discardTake],
  );

  const stop = useCallback(
    async (stopOptions?: VoiceStopOptions): Promise<void> => {
      const activeProvider = providerRef.current;
      if (!activeProvider) return;
      if (state === 'idle') return;
      const take = takeRef.current;
      if (take && stopOptions?.send) take.sendRequested = true;
      if (state === 'connecting') {
        if (take) finishTake(take, null, null);
        discardTake();
        await activeProvider.cancel();
        return;
      }
      setStopRequested(true);
      try {
        await activeProvider.stop();
      } catch (err) {
        if (!take) return;
        finishTake(
          take,
          null,
          failureFromMessage(
            err instanceof Error && err.message
              ? err.message
              : 'Voice input failed to stop',
            'stop_failed',
          ),
        );
      }
    },
    [state, finishTake, discardTake],
  );

  const cancel = useCallback(async (): Promise<void> => {
    const activeProvider = providerRef.current;
    if (!activeProvider) return;
    offerRequestRef.current = null;
    discardTake();
    await activeProvider.cancel();
    setState('idle');
    setError(null);
    setGuidance(null);
  }, [discardTake]);

  const reportError = useCallback((next: VoiceErrorGuidance): void => {
    const take = takeRef.current;
    if (take && !take.terminal) return;
    setError(next.title);
    setGuidance(next);
    setGuidanceDismissed(false);
    setState('error');
  }, []);

  const dismissError = useCallback((): void => {
    setGuidanceDismissed(true);
  }, []);

  const readLevel = useCallback((): number => {
    const level = peakLevelRef.current;
    peakLevelRef.current = 0;
    return level;
  }, []);

  return {
    state,
    finishing: stopRequested && state === 'listening',
    error,
    errorGuidance: guidanceDismissed ? null : guidance,
    dismissError,
    start,
    stop,
    cancel,
    readLevel,
    speechModelRequest: offerKey === undefined ? null : speechModelRequest,
    reportError,
  };
}

export function useDictationSend(
  voice: UseVoiceTranscriptionResult,
  destination: string | null,
  send: () => void,
): () => void {
  const pending = useRef<{ owner: number; destination: string | null } | null>(
    null,
  );
  useLayoutEffect(() => {
    pending.current = null;
  }, [destination]);
  useEffect(() => {
    const press = pending.current;
    if (!press || (voice.state !== 'error' && voice.state !== 'idle')) return;
    pending.current = null;
    if (
      voice.state === 'idle' &&
      press.destination === destination &&
      press.owner === useWorkspaceContextStore.getState().accountEpoch
    )
      send();
  }, [voice.state, destination, send]);
  return useCallback(() => {
    pending.current = {
      owner: useWorkspaceContextStore.getState().accountEpoch,
      destination,
    };
    void voice.stop({ send: true });
  }, [voice, destination]);
}
