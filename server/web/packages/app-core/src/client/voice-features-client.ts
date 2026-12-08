import type {
  VoiceChatTarget,
  VoiceModelStatus,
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

/** The voice read aloud and voice mode speak with, and voice mode's settings. */
export interface VoicePreferences {
  /** A voice id from the voices' model, such as `af_heart`. */
  readonly voice: string;
  /** A multiple of the voice's normal pace, from 0.75 to 2. */
  readonly speed: number;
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
}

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
    toggle(key: string, text: string | readonly string[]): void;
  };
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
