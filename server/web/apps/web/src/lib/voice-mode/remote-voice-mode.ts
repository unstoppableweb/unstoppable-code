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

/**
 * Web Remote Control's voice mode (CAN-8620): the browser is the microphone
 * and speaker of a voice call to the paired computer, which runs the
 * conversation with its own voice agent in the composer's chat. It follows
 * the phone's call client (CAN-8470) step for step: capabilities first,
 * waiting while the computer downloads its speech models; then a WebRTC
 * offer with the ICE servers (TURN credentials included) the computer
 * returned; the answer; ICE both ways; and a hang up on Stop. Captions
 * arrive as events: the live words show in the composer, and finished turns
 * are saved in the chat by the computer and arrive with it.
 */
export interface RemoteVoiceMode extends VoiceModeSession {
  /** The computer's session went away: any call on it has ended. */
  connectionLost(): void;
  /**
   * Whether voice mode runs in `target`'s composer, or last ended there with
   * a failure the composer should still explain. Its composer keeps the
   * voice mode controls while the computer's link is down.
   */
  concerns(target: VoiceChatTarget): boolean;
}

export interface RemoteVoiceModeDeps {
  /** The paired computer's call signaling now, or null when it takes none. */
  calls(): VoiceCallChannelClient | null;
  /** This browser's media side of one call. */
  createPeer(events: VoiceCallPeerEvents): VoiceCallPeer;
  /** A fresh call id, 16 to 64 URL-safe characters. */
  newCallId(): string;
  /** Report a failure the composer explains on its own. */
  reportError(error: unknown): void;
  /** The connecting, connected, thinking and end sounds desktop voice mode plays. */
  readonly cues?: VoiceModeCues;
  /**
   * Keeps the screen on and names the call in the browser's media controls
   * while it is live; nothing when omitted.
   */
  readonly presence?: VoiceCallPresence;
  /** The time now, in epoch ms; `Date.now` when omitted. */
  now?(): number;
  readonly timers?: {
    setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  };
  /** How long a session outlives its last composer (a remount). */
  readonly detachGraceMs?: number;
  /**
   * How long the speech model wait goes without an event before it asks the
   * computer again, in case an event was lost.
   */
  readonly downloadRecheckMs?: number;
}

/**
 * What the composer says when voice mode couldn't start or ended early.
 * `reason` is a capabilities reason, a call's end reason or a refusal's
 * `voice_call_*` reason.
 */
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

/** Ends that need no explanation: the person stopped, or a new start replaced it. */
const QUIET_ENDS: ReadonlySet<VoiceCallEndReason> = new Set([
  'hangup',
  'replaced',
]);

/** The computer's `voice_call_*` reason in a refusal, when it sent one. */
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

/** Ends the run quietly: the session it served is gone. */
class Superseded extends Error {}

/** Ends the run with this reason for the composer. */
class Unavailable extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

interface Session {
  composer: VoiceModeComposer & { readonly target: VoiceChatTarget };
  /** The signaling the call started on; its later requests go there. */
  calls: VoiceCallChannelClient | null;
  callId: string | null;
  peer: VoiceCallPeer | null;
  /** The computer's answer is applied: candidates go straight through. */
  started: boolean;
  /** This side's candidates waiting for the call to start. */
  readonly localCandidates: VoiceIceCandidate[];
  /** The computer's candidates waiting for its answer. */
  readonly remoteCandidates: VoiceIceCandidate[];
  offEvents: Unsubscribe | null;
  /** Settles the speech model wait with the download's last event. */
  settleDownload: ((models: VoiceSpeechModels) => void) | null;
  /** The download's last event, which can arrive before the wait starts. */
  settledModels: VoiceSpeechModels | null;
  /** It played the connecting sound, so its end plays one too. */
  audible: boolean;
  /** The computer reported the call live: its connected sound played. */
  connected: boolean;
  /** Handoffs the person agreed to that are being worked on. */
  readonly working: Set<string>;
  /** Handoffs answered by tap, or with an answer on its way. */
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
  /** The chat whose session last ended with a failure, while it shows. */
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

  /**
   * Ends the session; `reason` explains an early end to its composer.
   * `hangUp` tells the computer, unless the call already ended there.
   */
  const end = (reason: string | null, hangUp: boolean): void => {
    const ending = session;
    if (ending === null) return;
    session = null;
    cancelDetach();
    const { calls, callId, peer } = ending;
    // Tell the computer first, so it ends the call as a hang up rather than
    // lost media. Best effort, and every failure is ignored on purpose: over
    // a link that is down it fails and the computer ends the call when the
    // session closes; `voice_call_not_found` means the call already ended.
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
    // As on desktop: a session that made a sound ends with one; a start
    // abandoned while the computer downloads ends as quietly as it began.
    if (ending.audible) deps.cues?.ended();
  };

  const addRemoteCandidates = (
    current: Session,
    candidates: readonly VoiceIceCandidate[],
  ): void => {
    // One bad candidate leaves the others; the call fails on its own if no
    // path works.
    current.peer?.addRemoteCandidates(candidates).catch(deps.reportError);
  };

  /** Sends this side's waiting candidates, at most a message's worth at a time. */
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
          // The computer reports its state as a browser's call connects
          // (listening, or muted) instead of greeting it, so the first
          // state past connecting marks the call live. A reconnect keeps
          // the time it first did.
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
        // The person talking again (barge-in) clears the agent's words.
        else if (!event.final) publish({ liveText: event.text, agentText: '' });
        else publish({ liveText: '' });
        return;
      case 'handoff':
        // Work still running keeps the thinking pulse going.
        thinking?.handoff(event.handoffId, event.status);
        onHandoff(current, event);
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

  /**
   * A request the computer refused for the running call. One it no longer
   * knows ended with a session that didn't come back, and that end never
   * reached this one. Only an unexplained refusal is reported.
   */
  const refused = (current: Session, error: unknown): void => {
    const reason = refusalReason(error);
    if (reason === 'voice_call_not_found' && session === current)
      end('connection_lost', false);
    else if (reason === 'unknown') deps.reportError(error);
  };

  /** The download's settled event, or null once the recheck time passes. */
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

  /**
   * Capabilities once the computer can take the call, after any speech
   * model download it runs for this browser.
   */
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
      // Installed, or no word for a while: ask again.
    }
  };

  const run = async (current: Session): Promise<void> => {
    const calls = deps.calls();
    if (calls === null) {
      // Offered only while the computer takes calls, so its link went down.
      end('connection_lost', false);
      return;
    }
    current.calls = calls;
    // Listen first: download progress goes to the session that asked.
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
          // `disconnected` can recover; the computer ends a call whose media
          // stays gone and says so.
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
      // Known before `start` returns: the computer's first events name it.
      const callId = deps.newCallId();
      current.callId = callId;
      const started = await calls.start({
        callId,
        offer: { type: 'offer', sdp: offer },
        target: current.composer.target,
      });
      if (session !== current) {
        // Stopped while starting: the computer's call ends too. Best effort:
        // when the session itself went away, the computer already ended it.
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
      // A refusal the computer explained is the composer's to say; only an
      // unexpected failure is reported.
      if (reason === 'unknown') deps.reportError(error);
      end(reason === 'unknown' ? 'media_failed' : reason, true);
    }
  };

  const start = (composer: VoiceModeComposer): void => {
    const target = composer.target;
    // Web composers always name their chat; there is no Home session.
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

  /** A composer went away: end its session unless one shows again soon. */
  const scheduleDetach = (key: string): void => {
    cancelDetach();
    detachTimer = timers.setTimeout(() => {
      detachTimer = null;
      if (session?.composer.key === key && (attached.get(key) ?? 0) === 0)
        end(null, true);
    }, deps.detachGraceMs ?? 300);
  };

  /** Sends a control to the running call; whether the computer took it. */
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
    // The microphone follows at once; the computer's phase follows its
    // answer. One that didn't take it keeps the microphone as it was, so
    // it never goes silent behind "Listening".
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
    // A double tap, or a tap racing a spoken answer already sent from here.
    if (current.answered.has(handoffId)) return true;
    current.answered.add(handoffId);
    // The card clears with the handoff's next status, not before.
    try {
      await current.calls.handoff(
        current.callId,
        handoffId,
        send ? 'confirm' : 'decline',
      );
      return true;
    } catch (error) {
      current.answered.delete(handoffId);
      // Answered by voice already, or a computer that takes no taps: the
      // call goes on, and the card can be answered again.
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
    // Web composers always name their chat, so no Home turn is ever heard.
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
