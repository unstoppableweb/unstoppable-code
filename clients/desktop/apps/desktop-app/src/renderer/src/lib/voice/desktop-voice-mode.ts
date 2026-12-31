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

/** A speech model's status, as `core.dictation.model.*` and `core.voice.model.*` report it. */
interface SpeechModelStatus {
  readonly state:
    | 'unsupported'
    | 'notInstalled'
    | 'downloading'
    | 'verifying'
    | 'installed'
    | 'failed';
  /** The model this build uses; null when unsupported. */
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

/** The window's microphone and speakers for a session. */
interface VoiceMedia {
  /** The call's speech playing now, from 0 to 1. */
  outputLevel(): number;
  dispose(): void;
}

export interface DesktopVoiceModeDeps {
  readonly api: VoiceCallApi;
  /** The recognition model, then the voices: both download on first use. */
  readonly models: {
    readonly speechModel: SpeechModelApi;
    readonly voiceModel: SpeechModelApi;
  };
  /** The microphone the person chose, or null for the default. */
  microphoneId(): Promise<string | null>;
  /** Opens this window's media side; injected in tests. */
  createMedia?(onLevel: (level: number) => void): VoiceMedia;
  /** Sounds as a session connects, thinks and ends; none when omitted. */
  readonly cues?: VoiceModeCues;
  readonly timers?: {
    setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  };
  readonly pollMs?: number;
  /** The time now, in epoch ms; `Date.now` when omitted. */
  now?(): number;
  /** How long a session outlives its last composer (a remount). */
  readonly detachGraceMs?: number;
  /** How long Home's session waits for the chat its turn started. */
  readonly homeHandoverMs?: number;
}

const MICROPHONE_OFF =
  'Microphone access is off for this app. Turn it on in System Settings, then try again.';
const SPEAKERS_FAILED = 'The microphone or speakers stopped working.';

/** What the composer says when voice mode couldn't start or ended early. */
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

/** Ends that need no explanation: the person stopped, or a new start replaced it. */
const QUIET_ENDS: ReadonlySet<VoiceCallEndReason> = new Set([
  'hangup',
  'replaced',
  'session_closed',
]);

/**
 * The models' downloads as one, so the composer counts to 100% once across
 * them instead of once per model.
 */
interface DownloadPlan {
  /** Each model's bytes, in order; 0 for a model already installed. */
  readonly sizes: readonly number[];
  /**
   * What the missing models add up to. Null when one's size is unknown:
   * each download then counts on its own.
   */
  readonly totalBytes: number | null;
  /** The bytes of the models downloaded so far. */
  doneBytes: number;
}

/** As main's `SpeechModelPreparer` sizes a model, so both count alike. */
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

/** `sizeBytes` is the model's share of `plan`: 0 when the plan didn't count it. */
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

/** A stop main couldn't take; the call still ends when the window's media closes. */
function reportStopFailure(error: unknown): void {
  reportClientAppError(error);
}

interface Session {
  composer: VoiceModeComposer;
  callId: string | null;
  /** The connecting sound played, so the session ends with a sound. */
  audible: boolean;
  /** The call reported its first state: it is listening (or muted). */
  connected: boolean;
  /** Handoffs the person agreed to that are being worked on. */
  readonly working: Set<string>;
  /** Handoffs answered by tap, or with an answer on its way. */
  readonly answered: Set<string>;
}

/**
 * Desktop voice mode (CAN-8468): one session in the app at a time, run by
 * main (`voice-call:local`) with this window's microphone and speakers.
 * Starting downloads the recognition model and the voices when missing,
 * showing progress in the composer. Captions arrive as events: the live
 * text shows in the composer; finished turns are saved in the chat by
 * core and arrive with it.
 */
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

  /** Home stops waiting for a chat to open (one did, or none will). */
  const stopAdopting = (): void => {
    adoptNext = false;
    if (adoptTimer !== null) timers.clearTimeout(adoptTimer);
    adoptTimer = null;
  };

  const thinking = deps.cues ? createVoiceModeThinking(deps.cues) : null;

  /** Ends the session; `failure` explains an early end to its composer. */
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
    // A session that made a sound ends with one; a start abandoned while
    // downloading ends as quietly as it began. Cues follow the state they
    // mark, so a sound never stands between voice mode and its composer.
    if (ending?.audible) deps.cues?.ended();
  };

  const onEvent = (event: VoiceCallEvent): void => {
    const current = session;
    // Phones' download progress; voice mode downloads the models itself.
    if (!current || event.kind === 'speech-models') return;
    if (current.callId === null) {
      // The call's greeting can arrive before `start` returns its ID; an
      // earlier call's late end must not name this one.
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
          // The first state past connecting marks the call live; a
          // reconnect keeps the time it first did.
          const goesLive = !current.connected && event.state !== 'connecting';
          publish({
            phase: event.state === 'connecting' ? 'starting' : event.state,
            ...(event.state === 'muted' ? { liveText: '' } : {}),
            ...(goesLive && snapshot.startedAt === null
              ? { startedAt: deps.now?.() ?? Date.now() }
              : {}),
          });
          // A soft pulse while the voice agent or work it handed off runs.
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
          // The person talking again (barge-in) clears the agent's words.
          publish({ liveText: event.text, agentText: '' });
          return;
        }
        publish({ liveText: '' });
        // Home's first turn starts a chat; later ones wait for it to open.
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

  /** A handoff's status: the proposal waiting for an answer, and work running. */
  const onHandoff = (
    current: Session,
    event: Extract<VoiceCallEvent, { kind: 'handoff' }>,
  ): void => {
    const { handoffId, status } = event;
    // A newer proposal replaces the one waiting; a status for another
    // handoff leaves it.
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

  /** Moves `current`'s call to the chat Home opened. */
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

  /**
   * Downloads `api`'s model when it is missing, reporting progress. Its
   * `sizeBytes` in `plan` count as done once it is installed.
   */
  const ensureModel = async (
    api: SpeechModelApi,
    sizeBytes: number,
    plan: DownloadPlan,
    owns: () => boolean,
  ): Promise<void> => {
    // Read now, not with the plan: the download before this one can take
    // minutes, and the model may have been removed or installed meanwhile.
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
      // Home's chat opened while the call was starting: move the call there.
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

  /** A composer went away: end its session unless one shows again soon. */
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
      // A double tap, or a tap racing a spoken answer already sent from here.
      if (current.answered.has(handoffId)) return true;
      current.answered.add(handoffId);
      // The card clears with the handoff's next status, not before.
      try {
        await deps.api.answerHandoff(callId, handoffId, send);
        return true;
      } catch (error) {
        current.answered.delete(handoffId);
        const reason = voiceModeFailureReason(toAppError(error));
        // Main no longer knows the call: it ended, and that end never
        // reached this window.
        if (reason === 'voice_call_not_found') {
          if (session === current)
            end(voiceModeFailureMessage('connection_lost'));
          return false;
        }
        // Answered by voice already, or refused: the call goes on, and the
        // card can be answered again. Only an unexplained failure is
        // reported.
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
        // Home's first turn opened this chat: voice mode carries on here.
        stopAdopting();
        cancelDetach();
        current.composer = composer;
        publish({ key: composer.key });
        // A call still starting moves once `start` returns its ID.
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
      // Home's send may open no chat (it failed, or was refused): Home then
      // hears turns again instead of dropping them.
      adoptTimer = timers.setTimeout(() => {
        adoptTimer = null;
        if (session === current && current.composer.target === null)
          adoptNext = false;
      }, deps.homeHandoverMs ?? VOICE_MODE_HOME_HANDOVER_MS);
    },
    reportHomeSend(outcome) {
      const current = session;
      if (current === null || current.composer.target !== null) return;
      // Blocked: no chat will open, so Home hears the next turn at once.
      if (outcome === 'blocked') stopAdopting();
      const callId = current.callId;
      if (callId)
        void deps.api
          .reportHomeSend(callId, outcome)
          .catch(reportClientAppError);
    },
  };
}
