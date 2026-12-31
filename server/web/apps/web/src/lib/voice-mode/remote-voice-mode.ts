import {
  IDLE_VOICE_MODE_SNAPSHOT,
  type Unsubscribe,
  type VoiceCallChannelClient,
  type VoiceModeComposer,
  type VoiceModeProposal,
  type VoiceModeSession,
  type VoiceModeSnapshot,
} from '@canopy/app-core';
import type {
  VoiceCallCapabilities,
  VoiceCallEndReason,
  VoiceCallEvent,
  VoiceIceCandidate,
  VoiceSpeechModels,
} from '@canopy/protocol/remote-control';
import { VOICE_CALL_LIMITS } from '@canopy/protocol/remote-control';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  createVoiceModeThinking,
  type VoiceModeCues,
} from '@canopy/ui-app/voice/voice-mode-cues';
import {
  VoiceMicrophoneUnavailableError,
  type VoiceCallPeer,
  type VoiceCallPeerEvents,
} from './voice-call-peer';
import type { VoiceCallPresence } from './voice-call-presence';

export interface RemoteVoiceMode extends VoiceModeSession {
  connectionLost(): void;
  concerns(target: VoiceChatTarget): boolean;
}

export interface RemoteVoiceModeDeps {
  calls(): VoiceCallChannelClient | null;
  createPeer(events: VoiceCallPeerEvents): VoiceCallPeer;
  newCallId(): string;
  reportError(error: unknown): void;
  readonly cues?: VoiceModeCues;
  readonly presence?: VoiceCallPresence;
  now?(): number;
  readonly timers?: {
    setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  };
  readonly detachGraceMs?: number;
  readonly downloadRecheckMs?: number;
}

export function remoteVoiceModeFailureMessage(reason: string): string {
  switch (reason) {
    case 'microphone_denied':
    case 'voice_call_microphone_denied':
      return 'Microphone access is off for this site. Allow it in your browser, then try again.';
    case 'busy':
    case 'voice_call_busy':
      return 'Voice is in use on another device. End it there, then try again.';
    case 'language_model_unavailable':
      return "Your computer's voice agent model can't answer right now. Check its Voice settings.";
    case 'speech_models_missing':
    case 'speech_models_unavailable':
      return "Your computer couldn't get voice ready. Try again.";
    case 'disabled':
    case 'voice_call_unavailable':
      return 'Voice mode is off on your computer.';
    case 'voice_call_chat_unavailable':
      return "Voice mode can't talk in this chat.";
    case 'connect_timeout':
      return "The call didn't connect in time. Try again.";
    case 'speech_failed':
      return 'The speech engine on your computer stopped. Try again.';
    case 'expired':
      return 'Voice mode reached its time limit.';
    case 'session_closed':
    case 'connection_lost':
      return 'The connection to your computer ended.';
    case 'media_failed':
      return 'The call lost its audio. Try again.';
    default:
      return "Voice mode can't start right now.";
  }
}

const QUIET_ENDS: ReadonlySet<VoiceCallEndReason> = new Set([
  'hangup',
  'replaced',
]);

function refusalReason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /voice_call_[a-z_]+/u.exec(message)?.[0] ?? 'unknown';
}

function sameTarget(a: VoiceChatTarget, b: VoiceChatTarget): boolean {
  return (
    a.projectId === b.projectId &&
    a.worktreeId === b.worktreeId &&
    a.chatId === b.chatId
  );
}

function downloadPercent(models: VoiceSpeechModels | undefined): number | null {
  if (!models || models.totalBytes <= 0) return null;
  return Math.min(
    100,
    Math.floor((models.receivedBytes / models.totalBytes) * 100),
  );
}

class Superseded extends Error {}

class Unavailable extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

interface Session {
  composer: VoiceModeComposer & { readonly target: VoiceChatTarget };
  calls: VoiceCallChannelClient | null;
  callId: string | null;
  peer: VoiceCallPeer | null;
  started: boolean;
  readonly localCandidates: VoiceIceCandidate[];
  readonly remoteCandidates: VoiceIceCandidate[];
  offEvents: Unsubscribe | null;
  settleDownload: ((models: VoiceSpeechModels) => void) | null;
  settledModels: VoiceSpeechModels | null;
  audible: boolean;
  connected: boolean;
  readonly working: Set<string>;
  readonly answered: Set<string>;
}

export function createRemoteVoiceMode(
  deps: RemoteVoiceModeDeps,
): RemoteVoiceMode {
  const timers = deps.timers ?? {
    setTimeout: (
      callback: () => void,
      ms: number,
    ): ReturnType<typeof setTimeout> => setTimeout(callback, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>): void =>
      clearTimeout(handle),
  };
  const listeners = new Set<() => void>();
  const attached = new Map<string, number>();
  let snapshot: VoiceModeSnapshot = { ...IDLE_VOICE_MODE_SNAPSHOT };
  let session: Session | null = null;
  let failedTarget: VoiceChatTarget | null = null;
  let detachTimer: ReturnType<typeof setTimeout> | null = null;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const publish = (patch: Partial<VoiceModeSnapshot>): void => {
    snapshot = { ...snapshot, ...patch };
    notify();
  };

  const cancelDetach = (): void => {
    if (detachTimer !== null) timers.clearTimeout(detachTimer);
    detachTimer = null;
  };

  const thinking = deps.cues ? createVoiceModeThinking(deps.cues) : null;

  const end = (reason: string | null, hangUp: boolean): void => {
    const ending = session;
    if (ending === null) return;
    session = null;
    cancelDetach();
    const { calls, callId, peer } = ending;
    if (hangUp && calls !== null && callId !== null)
      void calls.hangup(callId).catch((): void => undefined);
    ending.offEvents?.();
    ending.offEvents = null;
    ending.settleDownload?.({
      state: 'failed',
      receivedBytes: 0,
      totalBytes: 0,
    });
    peer?.close();
    deps.presence?.stop();
    ending.working.clear();
    ending.answered.clear();
    const failure =
      reason === null ? null : remoteVoiceModeFailureMessage(reason);
    failedTarget = failure === null ? null : ending.composer.target;
    snapshot = {
      ...IDLE_VOICE_MODE_SNAPSHOT,
      failure,
      failureKey: failure === null ? null : ending.composer.key,
    };
    notify();
    thinking?.reset();
    if (ending.audible) deps.cues?.ended();
  };

  const addRemoteCandidates = (
    current: Session,
    candidates: readonly VoiceIceCandidate[],
  ): void => {
    current.peer?.addRemoteCandidates(candidates).catch(deps.reportError);
  };

  const flushLocalCandidates = (current: Session): void => {
    const { calls, callId } = current;
    if (calls === null || callId === null || !current.started) return;
    while (current.localCandidates.length > 0) {
      const batch = current.localCandidates.splice(
        0,
        VOICE_CALL_LIMITS.candidatesPerMessage,
      );
      void calls.addIce(callId, batch).catch(deps.reportError);
    }
  };

  const onEvent = (current: Session, event: VoiceCallEvent): void => {
    if (session !== current) return;
    if (event.kind === 'speech-models') {
      if (snapshot.phase !== 'preparing') return;
      publish({ percent: downloadPercent(event) });
      if (event.state === 'installed' || event.state === 'failed') {
        const settle = current.settleDownload;
        current.settleDownload = null;
        if (settle) settle(event);
        else current.settledModels = event;
      }
      return;
    }
    if (current.callId === null || event.callId !== current.callId) return;
    switch (event.kind) {
      case 'ice':
        if (current.started) addRemoteCandidates(current, event.candidates);
        else current.remoteCandidates.push(...event.candidates);
        return;
      case 'state':
        if (event.state === 'ended') {
          const reason = event.reason;
          end(
            reason === undefined || QUIET_ENDS.has(reason) ? null : reason,
            false,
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
            deps.presence?.start({
              toggleMicrophone: () => {
                if (session === current) setMuted(snapshot.phase !== 'muted');
              },
              hangUp: () => {
                if (session === current) end(null, true);
              },
            });
          }
        }
        return;
      case 'caption':
        thinking?.caption(event.role, event.final);
        if (event.role === 'assistant') publish({ agentText: event.text });
        else if (!event.final) publish({ liveText: event.text, agentText: '' });
        else publish({ liveText: '' });
        return;
      case 'handoff':
        thinking?.handoff(event.handoffId, event.status);
        onHandoff(current, event);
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

  const refused = (current: Session, error: unknown): void => {
    const reason = refusalReason(error);
    if (reason === 'voice_call_not_found' && session === current)
      end('connection_lost', false);
    else if (reason === 'unknown') deps.reportError(error);
  };

  const awaitDownload = (current: Session): Promise<VoiceSpeechModels | null> =>
    new Promise((resolve) => {
      const timer = timers.setTimeout(() => {
        if (current.settleDownload === settle) current.settleDownload = null;
        resolve(null);
      }, deps.downloadRecheckMs ?? 30_000);
      const settle = (models: VoiceSpeechModels): void => {
        timers.clearTimeout(timer);
        resolve(models);
      };
      current.settleDownload = settle;
    });

  const ready = async (
    current: Session,
    calls: VoiceCallChannelClient,
  ): Promise<VoiceCallCapabilities> => {
    for (;;) {
      const capabilities = await calls.capabilities();
      if (session !== current) throw new Superseded();
      if (capabilities.available) return capabilities;
      const reason = capabilities.reason ?? 'disabled';
      if (reason !== 'speech_models_downloading') throw new Unavailable(reason);
      publish({ percent: downloadPercent(capabilities.speechModels) });
      const settled = current.settledModels ?? (await awaitDownload(current));
      current.settledModels = null;
      if (session !== current) throw new Superseded();
      if (settled?.state === 'failed')
        throw new Unavailable('speech_models_unavailable');
    }
  };

  const run = async (current: Session): Promise<void> => {
    const calls = deps.calls();
    if (calls === null) {
      end('connection_lost', false);
      return;
    }
    current.calls = calls;
    current.offEvents = calls.onEvent((event) => onEvent(current, event));
    try {
      const capabilities = await ready(current, calls);
      publish({ phase: 'starting', percent: null });
      current.audible = true;
      deps.cues?.connecting();
      const peer = deps.createPeer({
        onLocalCandidate: (candidate) => {
          if (session !== current) return;
          current.localCandidates.push(candidate);
          flushLocalCandidates(current);
        },
        onConnectionState: (state) => {
          if (session === current && (state === 'failed' || state === 'closed'))
            end('media_failed', true);
        },
      });
      current.peer = peer;
      const offer = await peer.offer({
        iceServers: capabilities.iceServers,
        relayOnly: capabilities.relayOnly,
      });
      if (session !== current) throw new Superseded();
      const callId = deps.newCallId();
      current.callId = callId;
      const started = await calls.start({
        callId,
        offer: { type: 'offer', sdp: offer },
        target: current.composer.target,
      });
      if (session !== current) {
        void calls.hangup(started.callId).catch((): void => undefined);
        return;
      }
      await peer.accept(started.answer.sdp);
      if (session !== current) return;
      current.started = true;
      addRemoteCandidates(current, current.remoteCandidates.splice(0));
      flushLocalCandidates(current);
    } catch (error) {
      if (session !== current || error instanceof Superseded) return;
      if (error instanceof Unavailable) {
        end(error.reason, false);
        return;
      }
      if (error instanceof VoiceMicrophoneUnavailableError) {
        end('microphone_denied', false);
        return;
      }
      const reason = refusalReason(error);
      if (reason === 'unknown') deps.reportError(error);
      end(reason === 'unknown' ? 'media_failed' : reason, true);
    }
  };

  const start = (composer: VoiceModeComposer): void => {
    const target = composer.target;
    if (target === null || session?.composer.key === composer.key) return;
    end(null, true);
    failedTarget = null;
    const current: Session = {
      composer: { key: composer.key, target },
      calls: null,
      callId: null,
      peer: null,
      started: false,
      localCandidates: [],
      remoteCandidates: [],
      offEvents: null,
      settleDownload: null,
      settledModels: null,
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
    notify();
    void run(current);
  };

  const scheduleDetach = (key: string): void => {
    cancelDetach();
    detachTimer = timers.setTimeout(() => {
      detachTimer = null;
      if (session?.composer.key === key && (attached.get(key) ?? 0) === 0)
        end(null, true);
    }, deps.detachGraceMs ?? 300);
  };

  const control = async (
    action: 'mute' | 'unmute' | 'stop-speaking',
  ): Promise<boolean> => {
    const current = session;
    if (!current?.started || current.calls === null || current.callId === null)
      return false;
    try {
      await current.calls.control(current.callId, action);
      return true;
    } catch (error) {
      refused(current, error);
      return false;
    }
  };

  const setMuted = (muted: boolean): void => {
    const peer = session?.started === true ? session.peer : null;
    if (!peer) return;
    peer.setMicrophoneEnabled(!muted);
    void control(muted ? 'mute' : 'unmute').then((applied) => {
      if (!applied && session?.peer === peer) peer.setMicrophoneEnabled(muted);
    });
  };

  const answerProposal = async (send: boolean): Promise<boolean> => {
    const current = session;
    const proposal = snapshot.proposal;
    if (
      current === null ||
      proposal === null ||
      !current.started ||
      current.calls === null ||
      current.callId === null
    )
      return false;
    const { handoffId } = proposal;
    if (current.answered.has(handoffId)) return true;
    current.answered.add(handoffId);
    try {
      await current.calls.handoff(
        current.callId,
        handoffId,
        send ? 'confirm' : 'decline',
      );
      return true;
    } catch (error) {
      current.answered.delete(handoffId);
      refused(current, error);
      return false;
    }
  };

  return {
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    level: () => session?.peer?.level() ?? 0,
    outputLevel: () => session?.peer?.outputLevel() ?? 0,
    answerProposal,
    dismissFailure() {
      if (session !== null || snapshot.failure === null) return;
      failedTarget = null;
      publish({ failure: null, failureKey: null });
    },
    attach(composer) {
      attached.set(composer.key, (attached.get(composer.key) ?? 0) + 1);
      if (session?.composer.key === composer.key) cancelDetach();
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
    stop: () => end(null, true),
    setMuted,
    interrupt() {
      void control('stop-speaking');
    },
    onHomeTurn: () => () => undefined,
    continueInNextChat: () => undefined,
    reportHomeSend: () => undefined,
    connectionLost() {
      if (session !== null) end('connection_lost', false);
    },
    concerns: (target) =>
      (session !== null && sameTarget(session.composer.target, target)) ||
      (failedTarget !== null &&
        snapshot.failure !== null &&
        sameTarget(failedTarget, target)),
  };
}
