import type {
  CloudSpeechModelId,
  VoiceChatTarget,
  VoiceModelStatus,
  VoiceSpeechUnavailableReason,
} from '@canopy/protocol/canopy-core';
import type {
  VoiceCallCapabilities,
  VoiceCallEvent,
  VoiceCallSignalRequest,
  VoiceCallStartResult,
  VoiceIceCandidate,
} from '@canopy/protocol/remote-control';
import type { Unsubscribe } from '../events/domain-events';

/**
 * One reply's read aloud, as its button shows it. `preparing`: the voices
 * are downloading (`percent`, or null before the first progress) or being
 * checked. `loading`: the speech engine is starting. `playing`: the reply
 * is being read. `failed`: the last try could not play; `message` says why.
 */
export type ReadAloudTurnState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'preparing'; readonly percent: number | null }
  | { readonly phase: 'loading' }
  | { readonly phase: 'playing' }
  | { readonly phase: 'failed'; readonly message: string };

/** What the host's read aloud is doing: at most one reply at a time. */
export interface ReadAloudSnapshot {
  /** The reply being read or getting ready, or the last one that failed. */
  readonly key: string | null;
  readonly state: ReadAloudTurnState;
}

/** Options for one read aloud. */
export interface ReadAloudOptions {
  /**
   * The chat the reply belongs to. A paid voice bills that chat's work
   * owner; without it (Settings' preview) it bills the personal wallet.
   */
  readonly chat?: VoiceChatTarget;
}

/**
 * Why a read aloud switched to the free voice. `unfunded`: no AI Credits.
 * `policy_blocked`: the organization's model policy doesn't allow the voice.
 * `unavailable`: anything else (the voice service failed or refused).
 */
export type CloudVoiceFallbackReason =
  | Extract<VoiceSpeechUnavailableReason, 'unfunded' | 'policy_blocked'>
  | 'unavailable';

/** Sent at most once per read aloud, when it switches to the free voice. */
export interface ReadAloudNotice {
  readonly notice: 'cloud_voice_fallback';
  readonly reason: CloudVoiceFallbackReason;
}

/**
 * Whether the paid voice's AI Credits are funded. `unknown` when the host
 * can't tell for every wallet that could pay (an organization pool it
 * can't see), so Settings never warns a person whose organization pays.
 */
export type CloudSpeechFunding = 'funded' | 'unfunded' | 'unknown';

/**
 * The paid cloud voice, for Settings. Present only on hosts that can speak
 * with it; without it Settings offers the free voice only.
 */
export interface CloudSpeechClient {
  /**
   * Whether the paid voice can speak now (signed in, offered by the
   * service). While false, speech uses the free voice whatever is saved.
   */
  status(): Promise<{ readonly available: boolean }>;
  /** Reads the AI Credits balance; call it only while a paid voice is chosen. */
  funding(): Promise<CloudSpeechFunding>;
  /** Calls `listener` when {@link status} or {@link funding} may change. */
  subscribe(listener: () => void): Unsubscribe;
}

/** The voice read aloud and voice mode speak with, and voice mode's settings. */
export interface VoicePreferences {
  /** A voice id from the voices' model, such as `af_heart`. */
  readonly voice: string;
  /** A multiple of the voice's normal pace, from 0.75 to 2. */
  readonly speed: number;
  /**
   * The saved speaking-voice model: `local` (the free voice) or a paid cloud
   * model. The host speaks with it only while the cloud voice is available.
   */
  readonly speechModel: 'local' | CloudSpeechModelId;
  /** The saved cloud voice, a catalog voice id such as `el_bella`. */
  readonly cloudVoice: string;
  /** The voice agent's model; null follows the small tasks model. */
  readonly agentModel: string | null;
  /** Whether the voice agent asks before handing work off. */
  readonly handoffAsksFirst: boolean;
  /** The microphone voice mode listens with; null is the system default. */
  readonly microphoneId: string | null;
}

/** A choice in Settings' pickers. */
export interface VoiceChoiceOption {
  readonly id: string;
  readonly label: string;
}

/** Choices under one heading in a Settings picker. */
export interface VoiceChoiceGroup {
  readonly label: string;
  readonly options: readonly VoiceChoiceOption[];
}

/**
 * The voice agent model picker's choices (CAN-8635): the models the host's
 * Small tasks model picker offers, by provider.
 */
export interface VoiceAgentModelChoices {
  readonly groups: readonly VoiceChoiceGroup[];
  /**
   * The saved model when no group offers it any more, so voice mode can't
   * answer with it. `localModel`: an Ollama model, back once Ollama runs.
   */
  readonly unavailable:
    | (VoiceChoiceOption & { readonly localModel: boolean })
    | null;
}

/**
 * Where voice mode stands in its composer (CAN-8468). `preparing`: the
 * speech models are downloading (`percent`, or null before progress).
 * `starting`: the engines and the microphone are opening. Then
 * `listening`, `thinking` (the voice agent is replying), `speaking` or
 * `muted`.
 */
export type VoiceModePhase =
  | 'idle'
  | 'preparing'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted';

export interface VoiceModeSnapshot {
  /** The composer voice mode runs in, or null when it is off. */
  readonly key: string | null;
  readonly phase: VoiceModePhase;
  /** Download progress while `preparing`. */
  readonly percent: number | null;
  /** What the person is saying now, before it becomes a turn. */
  readonly liveText: string;
  /**
   * Why voice mode last ended early or couldn't start, for the composer
   * named by `failureKey`; null otherwise.
   */
  readonly failure: string | null;
  readonly failureKey: string | null;
  /**
   * What the voice agent is saying: its caption in progress, or its last
   * final one. Cleared when the person starts talking again (their first
   * caption of a turn that isn't final) and when the session ends.
   */
  readonly agentText: string;
  /**
   * When the call first connected, in epoch ms; null before that. A
   * reconnect keeps it, so the timer never restarts mid-call.
   */
  readonly startedAt: number | null;
  /**
   * The handoff the voice agent is asking about now, waiting for a yes or
   * no; a newer proposal replaces it. Null when none waits.
   */
  readonly proposal: VoiceModeProposal | null;
  /** Whether any handoff the person agreed to is still being worked on. */
  readonly handoffWorking: boolean;
}

/** A handoff the voice agent proposed, for the person to send or not. */
export interface VoiceModeProposal {
  readonly handoffId: string;
  readonly title: string;
  readonly request?: string;
}

/**
 * Voice mode when it's off. Frozen and shared: producers copy it and never
 * change it.
 */
export const IDLE_VOICE_MODE_SNAPSHOT: VoiceModeSnapshot = Object.freeze({
  key: null,
  phase: 'idle',
  percent: null,
  liveText: '',
  failure: null,
  failureKey: null,
  agentText: '',
  startedAt: null,
  proposal: null,
  handoffWorking: false,
});

/**
 * A composer that offers voice mode: its stable key and the chat it sends
 * to (null on Home, which has no chat until its first turn starts one).
 */
export interface VoiceModeComposer {
  readonly key: string;
  readonly target: VoiceChatTarget | null;
}

/**
 * Voice mode in the chat composers (CAN-8468): one session at a time across
 * the app. It ends when its composer goes away for good (the person left
 * the chat or closed the window), on Esc, or on `stop`.
 */
export interface VoiceModeSession {
  snapshot(): VoiceModeSnapshot;
  subscribe(listener: () => void): Unsubscribe;
  /** The microphone's level now, from 0 to 1 (meters poll it). */
  level(): number;
  /** The voice agent's playback level now, from 0 to 1; 0 when silent. */
  outputLevel(): number;
  /**
   * Answers the current {@link VoiceModeSnapshot.proposal} by tap: `true`
   * sends the handoff, `false` declines it. Ignored with no proposal or
   * while an answer for it is in flight. A refusal (already answered by
   * voice, or an older computer) keeps the call running.
   *
   * Resolves `false` when the tap didn't go through and the proposal can be
   * answered again (nothing to answer, or the computer refused it), so a
   * view that held its buttons while the answer was on its way lets go of
   * them; `true` otherwise. Never rejects.
   */
  answerProposal(send: boolean): Promise<boolean>;
  /** Clears the last failure; ignored while a call runs. */
  dismissFailure(): void;
  /**
   * A composer is showing: keeps its session alive while any composer
   * with its key shows, and lets one Home handed a turn to adopt it.
   */
  attach(composer: VoiceModeComposer): Unsubscribe;
  /** Starts voice mode in `composer`, downloading what is missing first. */
  start(composer: VoiceModeComposer): void;
  stop(): void;
  setMuted(muted: boolean): void;
  /** Stops the voice agent's reply; listening goes on. */
  interrupt(): void;
  /**
   * Home only: each finished turn before a chat exists. Home calls
   * {@link continueInNextChat}, sends the first one as it sends typed
   * text, then reports how that went with {@link reportHomeSend}.
   */
  onHomeTurn(listener: (text: string) => void): Unsubscribe;
  /** The next chat composer that shows takes over Home's session. */
  continueInNextChat(): void;
  /**
   * Home only: whether Home's send of that turn started, or was blocked
   * (refused, or failed before a chat opened). The voice agent waits for
   * this before it promises an answer, and a blocked send hears the next
   * turn as Home's first again.
   */
  reportHomeSend(outcome: 'started' | 'blocked'): void;
}

/**
 * Voice mode for the shared composers (CAN-8468, CAN-8620). Present only on
 * hosts that report `capabilities.voiceMode`: the desktop runs it with this
 * computer's microphone and speakers; web Remote Control places a voice call
 * to the paired computer, which runs the conversation. Shared UI asks
 * {@link offers} per composer, so a host can offer it in some chats only.
 */
export interface VoiceModeClient extends VoiceModeSession {
  /**
   * Whether a composer for `target` (null on Home) offers voice mode now.
   * Follows the host's flags and connections as they change.
   */
  offers(target: VoiceChatTarget | null): boolean;
  /** Calls `listener` whenever {@link offers} may answer differently. */
  subscribeOffers(listener: () => void): Unsubscribe;
}

/**
 * A paired computer's voice calls (CAN-8620): the phone's call protocol
 * (`voice-call:signal`, `voice-call:event`, version 2), for a Remote Control
 * client whose device is the microphone and speaker. The computer runs the
 * conversation; this only carries its signaling. Replies are validated.
 * Every request rejects with the computer's refusal (its message is the
 * `voice_call_*` reason where the computer sends one).
 */
export interface VoiceCallChannelClient {
  /** Whether the computer's open session announces voice calls now. */
  supported(): boolean;
  capabilities(): Promise<VoiceCallCapabilities>;
  start(
    request: Omit<Extract<VoiceCallSignalRequest, { op: 'start' }>, 'op'>,
  ): Promise<VoiceCallStartResult>;
  /** This side's ICE candidates, at most 32 at a time. */
  addIce(
    callId: string,
    candidates: readonly VoiceIceCandidate[],
  ): Promise<void>;
  control(
    callId: string,
    action: Extract<VoiceCallSignalRequest, { op: 'control' }>['action'],
  ): Promise<void>;
  /**
   * A tap answering a handoff the voice agent proposed, instead of saying
   * yes or no. Rejects with the computer's refusal, for example when the
   * handoff was already answered by voice or the computer is older.
   */
  handoff(
    callId: string,
    handoffId: string,
    action: Extract<VoiceCallSignalRequest, { op: 'handoff' }>['action'],
  ): Promise<void>;
  hangup(callId: string): Promise<void>;
  /** The computer's call events for this session; malformed ones are dropped. */
  onEvent(listener: (event: VoiceCallEvent) => void): Unsubscribe;
}

/**
 * Desktop voice features (CAN-8466): read aloud and voice mode.
 * Present only on hosts that report `capabilities.voiceFeatures`; shared UI
 * also hides everything while {@link enabled} is false (the host's voice
 * flag), which can change while the app runs.
 */
export interface VoiceFeaturesClient {
  enabled(): boolean;
  subscribeEnabled(listener: () => void): Unsubscribe;
  readonly readAloud: {
    snapshot(): ReadAloudSnapshot;
    subscribe(listener: () => void): Unsubscribe;
    /**
     * Reads `text` (a reply's Markdown, or several messages' Markdown read
     * one after another, each parsed on its own) aloud under `key`, stopping
     * any other reply first; or stops `key` when it is getting ready or
     * playing. A first read downloads the voices, reporting progress.
     */
    toggle(
      key: string,
      text: string | readonly string[],
      options?: ReadAloudOptions,
    ): void;
    /**
     * A read aloud's notices, such as its switch to the free voice. Absent
     * on hosts whose read aloud never sends one.
     */
    onNotice?(listener: (notice: ReadAloudNotice) => void): Unsubscribe;
  };
  /** The paid cloud voice; absent on hosts that offer the free voice only. */
  readonly cloudSpeech?: CloudSpeechClient;
  /**
   * Voice mode's session. Read aloud and voice mode share the speakers, so
   * the host stops one when the other starts. Composers reach it through
   * `CanopyClient.voiceMode`.
   */
  readonly voiceMode: VoiceModeSession;
  /** This computer's microphones, for Settings. */
  microphones(): Promise<readonly VoiceChoiceOption[]>;
  /**
   * Models the voice agent can use, for Settings, and whether `saved` (the
   * saved voice agent model, null for the Small tasks model) is one of them.
   */
  agentModels(saved: string | null): Promise<VoiceAgentModelChoices>;
  /** The voices' download, as Settings shows it (`core.voice.model.*`). */
  readonly model: {
    status(): Promise<VoiceModelStatus>;
    install(): Promise<VoiceModelStatus>;
    cancel(): Promise<VoiceModelStatus>;
    remove(): Promise<VoiceModelStatus>;
  };
  readonly preferences: {
    get(): Promise<VoicePreferences>;
    set(patch: Partial<VoicePreferences>): Promise<void>;
  };
}
