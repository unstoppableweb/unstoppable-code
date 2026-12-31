import {
  IDLE_VOICE_MODE_SNAPSHOT,
  type VoiceFeaturesClient,
  type VoiceModeComposer,
  type VoiceModeProposal,
  type VoiceModeSnapshot,
} from '@canopy/app-core/client';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import type {
  VoiceCallEndReason,
  VoiceCallEvent,
} from '@canopy/protocol/remote-control';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import type { VoiceCallApi } from '@canopy/desktop-shared/types';
import { VOICE_MODE_HOME_HANDOVER_MS } from '@canopy/desktop-shared/voice-call/local-call';
import { LocalVoiceMedia } from '@/lib/voice-call/local-voice-media';
import { voiceModeFailureReason } from '@/lib/voice-call/voice-mode-state';
import {
  createVoiceModeThinking,
  type VoiceModeCues,
} from '@canopy/ui-app/voice/voice-mode-cues';

type VoiceMode = VoiceFeaturesClient['voiceMode'];

interface SpeechModelStatus {
  readonly state:
    | 'unsupported'
    | 'notInstalled'
    | 'downloading'
    | 'verifying'
    | 'installed'
    | 'failed';
  readonly model: { readonly sizeBytes: number } | null;
  readonly progress: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
  } | null;
  readonly failure: { readonly message: string } | null;
}

interface SpeechModelApi {
  status(): Promise<SpeechModelStatus>;
  install(): Promise<SpeechModelStatus>;
}

interface VoiceMedia {
  outputLevel(): number;
  dispose(): void;
}

export interface DesktopVoiceModeDeps {
  readonly api: VoiceCallApi;
  readonly models: {
    readonly speechModel: SpeechModelApi;
    readonly voiceModel: SpeechModelApi;
  };
  microphoneId(): Promise<string | null>;
  createMedia?(onLevel: (level: number) => void): VoiceMedia;
  readonly cues?: VoiceModeCues;
  readonly timers?: {
    setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  };
  readonly pollMs?: number;
  now?(): number;
  readonly detachGraceMs?: number;
  readonly homeHandoverMs?: number;
}

const MICROPHONE_OFF =
  'Microphone access is off for this app. Turn it on in System Settings, then try again.';
const SPEAKERS_FAILED = 'The microphone or speakers stopped working.';

export function voiceModeFailureMessage(reason: string): string {
  switch (reason) {
    case 'voice_call_microphone_denied':
    case 'microphone_denied':
      return MICROPHONE_OFF;
    case 'voice_call_busy':
    case 'busy':
      return 'Voice is in use on another device. End it there, then try again.';
    case 'language_model_unavailable':
      return "Your voice agent model can't answer right now. Check Settings, Voice.";
    case 'speech_models_missing':
      return "Couldn't get voice ready. Try again.";
    case 'disabled':
      return 'Voice mode is off.';
    case 'voice_call_media_timeout':
    case 'connect_timeout':
      return "The microphone didn't open in time. Try again.";
    case 'speech_failed':
      return 'The speech engine stopped. Try again.';
    case 'expired':
      return 'Voice mode reached its time limit.';
    case 'voice_call_media_failed':
    case 'media_failed':
      return SPEAKERS_FAILED;
    case 'voice_call_not_found':
    case 'connection_lost':
      return 'The call ended unexpectedly.';
    default:
      return "Voice mode can't start right now.";
  }
}

const QUIET_ENDS: ReadonlySet<VoiceCallEndReason> = new Set([
  'hangup',
  'replaced',
  'session_closed',
]);

interface DownloadPlan {
  readonly sizes: readonly number[];
  readonly totalBytes: number | null;
  doneBytes: number;
}

function sizeOf(status: SpeechModelStatus): number {
  return status.model?.sizeBytes ?? status.progress?.totalBytes ?? 0;
}

function downloadPlan(statuses: readonly SpeechModelStatus[]): DownloadPlan {
  const sizes = statuses.map((status) =>
    status.state === 'installed' ? 0 : sizeOf(status),
  );
  const missing = sizes.filter(
    (_, index) => statuses[index]?.state !== 'installed',
  );
  return {
    sizes,
    totalBytes: missing.every((size) => size > 0)
      ? missing.reduce((sum, size) => sum + size, 0)
      : null,
    doneBytes: 0,
  };
}

function percentOf(
  status: SpeechModelStatus,
  sizeBytes: number,
  plan: DownloadPlan,
): number | null {
  const progress = status.progress;
  if (!progress || progress.totalBytes <= 0) return null;
  const [received, total] =
    plan.totalBytes === null || sizeBytes === 0
      ? [progress.receivedBytes, progress.totalBytes]
      : [plan.doneBytes + progress.receivedBytes, plan.totalBytes];
  return Math.min(100, Math.floor((received / total) * 100));
}

class ModelUnavailableError extends Error {}

function reportStopFailure(error: unknown): void {
  reportClientAppError(error);
}

interface Session {
  composer: VoiceModeComposer;
  callId: string | null;
  audible: boolean;
  connected: boolean;
  readonly working: Set<string>;
  readonly answered: Set<string>;
}

export function createDesktopVoiceMode(deps: DesktopVoiceModeDeps): VoiceMode {
  const timers = deps.timers ?? {
    setTimeout: (
      callback: () => void,
      ms: number,
    ): ReturnType<typeof setTimeout> => setTimeout(callback, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>): void =>
      clearTimeout(handle),
  };
  const listeners = new Set<() => void>();
  const homeListeners = new Set<(text: string) => void>();
  const attached = new Map<string, number>();
  let snapshot: VoiceModeSnapshot = { ...IDLE_VOICE_MODE_SNAPSHOT };
  let session: Session | null = null;
  let level = 0;
  let media: VoiceMedia | null = null;
  let offEvents: (() => void) | null = null;
  let adoptNext = false;
  let adoptTimer: ReturnType<typeof setTimeout> | null = null;
  let detachTimer: ReturnType<typeof setTimeout> | null = null;

  const publish = (patch: Partial<VoiceModeSnapshot>): void => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };

  const setLevel = (next: number): void => {
    level = next;
  };

  const releaseMedia = (): void => {
    offEvents?.();
    offEvents = null;
    media?.dispose();
    media = null;
    setLevel(0);
  };

  const cancelDetach = (): void => {
    if (detachTimer !== null) timers.clearTimeout(detachTimer);
    detachTimer = null;
  };

  const stopAdopting = (): void => {
    adoptNext = false;
    if (adoptTimer !== null) timers.clearTimeout(adoptTimer);
    adoptTimer = null;
  };

  const thinking = deps.cues ? createVoiceModeThinking(deps.cues) : null;

  const end = (failure: string | null): void => {
    const ending = session;
    session = null;
    stopAdopting();
    cancelDetach();
    if (ending?.callId)
      void deps.api.stop(ending.callId).catch(reportStopFailure);
    releaseMedia();
    ending?.working.clear();
    ending?.answered.clear();
    snapshot = {
      ...IDLE_VOICE_MODE_SNAPSHOT,
      failure,
      failureKey: failure === null ? null : (ending?.composer.key ?? null),
    };
    for (const listener of listeners) listener();
    thinking?.reset();
    if (ending?.audible) deps.cues?.ended();
  };

  const onEvent = (event: VoiceCallEvent): void => {
    const current = session;
    if (!current || event.kind === 'speech-models') return;
    if (current.callId === null) {
      if (event.kind === 'state' && event.state === 'ended') return;
      current.callId = event.callId;
    }
    if (event.callId !== current.callId) return;
    switch (event.kind) {
      case 'state':
        if (event.state === 'ended') {
          const reason = event.reason;
          end(
            reason === undefined || QUIET_ENDS.has(reason)
              ? null
              : voiceModeFailureMessage(reason),
          );
          return;
        }
        {
          const goesLive = !current.connected && event.state !== 'connecting';
          publish({
            phase: event.state === 'connecting' ? 'starting' : event.state,
            ...(event.state === 'muted' ? { liveText: '' } : {}),
            ...(goesLive && snapshot.startedAt === null
              ? { startedAt: deps.now?.() ?? Date.now() }
              : {}),
          });
          thinking?.state(event.state);
          if (goesLive) {
            current.connected = true;
            deps.cues?.connected();
          }
        }
        return;
      case 'caption':
        thinking?.caption(event.role, event.final);
        if (event.role === 'assistant') {
          publish({ agentText: event.text });
          return;
        }
        if (!event.final) {
          publish({ liveText: event.text, agentText: '' });
          return;
        }
        publish({ liveText: '' });
        if (current.composer.target === null && !adoptNext)
          for (const listener of homeListeners) listener(event.text);
        return;
      case 'handoff':
        thinking?.handoff(event.handoffId, event.status);
        onHandoff(current, event);
        return;
      case 'ice':
        return;
    }
  };

  const onHandoff = (
    current: Session,
    event: Extract<VoiceCallEvent, { kind: 'handoff' }>,
  ): void => {
    const { handoffId, status } = event;
    const proposal: VoiceModeProposal | null =
      status === 'proposed'
        ? event.request === undefined
          ? { handoffId, title: event.title }
          : { handoffId, title: event.title, request: event.request }
        : snapshot.proposal?.handoffId === handoffId
          ? null
          : snapshot.proposal;
    if (status === 'sent' || status === 'working')
      current.working.add(handoffId);
    else current.working.delete(handoffId);
    const handoffWorking = current.working.size > 0;
    if (
      proposal !== snapshot.proposal ||
      handoffWorking !== snapshot.handoffWorking
    )
      publish({ proposal, handoffWorking });
  };

  const retarget = (
    current: Session,
    callId: string,
    target: VoiceChatTarget,
  ): void => {
    void deps.api.retarget(callId, target).catch((error: unknown) => {
      reportClientAppError(error);
      if (session === current) end(voiceModeFailureMessage('media_failed'));
    });
  };

  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => timers.setTimeout(resolve, ms));

  const ensureModel = async (
    api: SpeechModelApi,
    sizeBytes: number,
    plan: DownloadPlan,
    owns: () => boolean,
  ): Promise<void> => {
    let status = await api.status();
    if (status.state === 'installed') {
      plan.doneBytes += sizeBytes;
      return;
    }
    if (status.state === 'unsupported')
      throw new ModelUnavailableError('Voice mode is off.');
    if (status.state !== 'downloading' && status.state !== 'verifying')
      status = await api.install();
    for (;;) {
      if (!owns()) return;
      switch (status.state) {
        case 'installed':
          plan.doneBytes += sizeBytes;
          return;
        case 'downloading':
        case 'verifying':
          publish({ percent: percentOf(status, sizeBytes, plan) });
          break;
        case 'failed':
          throw new ModelUnavailableError(
            status.failure
              ? `Couldn't get voice ready. ${status.failure.message}`
              : "Couldn't get voice ready. Try again.",
          );
        case 'unsupported':
          throw new ModelUnavailableError('Voice mode is off.');
        case 'notInstalled':
          throw new ModelUnavailableError(
            'The voice download was cancelled. Try again.',
          );
      }
      await wait(deps.pollMs ?? 250);
      status = await api.status();
    }
  };

  const run = async (current: Session): Promise<void> => {
    const owns = (): boolean => session === current;
    try {
      publish({ phase: 'preparing', percent: null });
      const { speechModel, voiceModel } = deps.models;
      const plan = downloadPlan(
        await Promise.all([speechModel.status(), voiceModel.status()]),
      );
      if (!owns()) return;
      await ensureModel(speechModel, plan.sizes[0] ?? 0, plan, owns);
      if (!owns()) return;
      await ensureModel(voiceModel, plan.sizes[1] ?? 0, plan, owns);
      if (!owns()) return;
      publish({ phase: 'starting', percent: null });
      current.audible = true;
      deps.cues?.connecting();
      const capabilities = await deps.api.capabilities();
      if (!owns()) return;
      if (!capabilities.available) {
        end(voiceModeFailureMessage(capabilities.reason ?? 'disabled'));
        return;
      }
      offEvents ??= deps.api.onEvent(onEvent);
      media ??= deps.createMedia
        ? deps.createMedia(setLevel)
        : new LocalVoiceMedia({
            api: deps.api,
            microphoneId: (): Promise<string | null> => deps.microphoneId(),
            onLevel: setLevel,
          });
      const startedFor = current.composer.target;
      const { callId } = await deps.api.start(startedFor);
      if (!owns()) {
        void deps.api.stop(callId).catch(reportStopFailure);
        return;
      }
      current.callId = callId;
      const target = current.composer.target;
      if (startedFor === null && target !== null)
        retarget(current, callId, target);
    } catch (error) {
      if (!owns()) return;
      if (error instanceof ModelUnavailableError) {
        end(error.message);
        return;
      }
      reportClientAppError(error);
      end(voiceModeFailureMessage(voiceModeFailureReason(toAppError(error))));
    }
  };

  const start = (composer: VoiceModeComposer): void => {
    if (session?.composer.key === composer.key) return;
    if (session) end(null);
    const current: Session = {
      composer,
      callId: null,
      audible: false,
      connected: false,
      working: new Set(),
      answered: new Set(),
    };
    session = current;
    snapshot = {
      ...IDLE_VOICE_MODE_SNAPSHOT,
      key: composer.key,
      phase: 'preparing',
    };
    for (const listener of listeners) listener();
    void run(current);
  };

  const scheduleDetach = (key: string): void => {
    cancelDetach();
    const waitMs =
      adoptNext && session?.composer.target === null
        ? (deps.homeHandoverMs ?? VOICE_MODE_HOME_HANDOVER_MS)
        : (deps.detachGraceMs ?? 300);
    detachTimer = timers.setTimeout(() => {
      detachTimer = null;
      if (session?.composer.key === key && (attached.get(key) ?? 0) === 0)
        end(null);
    }, waitMs);
  };

  return {
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    level: () => level,
    outputLevel: () => media?.outputLevel() ?? 0,
    async answerProposal(send) {
      const current = session;
      const callId = current?.callId;
      const proposal = snapshot.proposal;
      if (!current || !callId || proposal === null) return false;
      const { handoffId } = proposal;
      if (current.answered.has(handoffId)) return true;
      current.answered.add(handoffId);
      try {
        await deps.api.answerHandoff(callId, handoffId, send);
        return true;
      } catch (error) {
        current.answered.delete(handoffId);
        const reason = voiceModeFailureReason(toAppError(error));
        if (reason === 'voice_call_not_found') {
          if (session === current)
            end(voiceModeFailureMessage('connection_lost'));
          return false;
        }
        if (!reason.startsWith('voice_call_')) reportClientAppError(error);
        return false;
      }
    },
    dismissFailure() {
      if (session !== null || snapshot.failure === null) return;
      publish({ failure: null, failureKey: null });
    },
    attach(composer) {
      attached.set(composer.key, (attached.get(composer.key) ?? 0) + 1);
      const current = session;
      if (
        current &&
        adoptNext &&
        current.composer.target === null &&
        composer.target !== null
      ) {
        stopAdopting();
        cancelDetach();
        current.composer = composer;
        publish({ key: composer.key });
        if (current.callId) retarget(current, current.callId, composer.target);
      } else if (current?.composer.key === composer.key) {
        cancelDetach();
      }
      let detached = false;
      return (): void => {
        if (detached) return;
        detached = true;
        const count = (attached.get(composer.key) ?? 1) - 1;
        if (count <= 0) attached.delete(composer.key);
        else attached.set(composer.key, count);
        if (count <= 0 && session?.composer.key === composer.key)
          scheduleDetach(composer.key);
      };
    },
    start,
    stop: () => {
      if (session) end(null);
    },
    setMuted(muted) {
      const callId = session?.callId;
      if (callId)
        void deps.api
          .control(callId, muted ? 'mute' : 'unmute')
          .catch(reportClientAppError);
    },
    interrupt() {
      const callId = session?.callId;
      if (callId)
        void deps.api
          .control(callId, 'stop-speaking')
          .catch(reportClientAppError);
    },
    onHomeTurn(listener) {
      homeListeners.add(listener);
      return (): void => {
        homeListeners.delete(listener);
      };
    },
    continueInNextChat() {
      const current = session;
      if (current === null || current.composer.target !== null) return;
      stopAdopting();
      adoptNext = true;
      adoptTimer = timers.setTimeout(() => {
        adoptTimer = null;
        if (session === current && current.composer.target === null)
          adoptNext = false;
      }, deps.homeHandoverMs ?? VOICE_MODE_HOME_HANDOVER_MS);
    },
    reportHomeSend(outcome) {
      const current = session;
      if (current === null || current.composer.target !== null) return;
      if (outcome === 'blocked') stopAdopting();
      const callId = current.callId;
      if (callId)
        void deps.api
          .reportHomeSend(callId, outcome)
          .catch(reportClientAppError);
    },
  };
}
