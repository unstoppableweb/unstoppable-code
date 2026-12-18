import type { VoiceDeliveryCue } from '@canopy/protocol/canopy-core';
import type {
  VoiceCallState,
  VoiceHandoffStatus,
} from '@canopy/protocol/remote-control';
import { EchoGuard } from './echo-guard';
import {
  PhraseChunker,
  classifyConfirmation,
  speakable,
} from '@canopy/core-runtime/voice';

/**
 * The voice agent model cannot run at all (its provider is signed out with no
 * other billing source, or policy refuses it), so every turn would fail the
 * same way. The call names where to fix it instead of the line for one bad
 * turn.
 */
export class VoiceReplyModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceReplyModelUnavailableError';
  }
}

const REPLY_FAILED_LINE = "Sorry, I couldn't come up with a reply.";

/** How every greeting is delivered by a cloud voice that can. */
export const GREETING_CUE: VoiceDeliveryCue = 'warm';

/** Events the conversation sends the phone, without the call ID. */
export type ConversationEvent =
  | { kind: 'state'; state: VoiceCallState }
  | {
      kind: 'caption';
      role: 'user' | 'assistant';
      text: string;
      final: boolean;
    }
  | {
      kind: 'handoff';
      handoffId: string;
      status: VoiceHandoffStatus;
      title: string;
      request?: string;
    };

/**
 * A voice agent turn (CAN-8468): what core's voice agent said, and the
 * handoff it made or proposed. Core already saved both sides in the chat.
 */
export interface VoiceAgentTurn {
  readonly say: string;
  /** How `say` opens, for the cloud voice: given with its first phrase. */
  readonly delivery?: VoiceDeliveryCue;
  readonly handoff: {
    readonly handoffId: string;
    readonly title: string;
    readonly request: string;
    readonly status: VoiceHandoffStatus;
  } | null;
}

/**
 * The voice agent, which runs in core (`core.voice.agent.reply`,
 * `core.voice.handoff.answer`) for desktop voice mode and phone calls alike
 * (CAN-8781).
 */
export interface VoiceAgentPort {
  reply(text: string, signal: AbortSignal): Promise<VoiceAgentTurn>;
  /** `spoken`: what the person said, when they answered aloud. */
  answer(
    handoffId: string,
    send: boolean,
    signal: AbortSignal,
    spoken?: string,
  ): Promise<VoiceAgentTurn>;
}

export interface ConversationPorts {
  readonly agent: VoiceAgentPort;
  /**
   * Queues one phrase for speech; `utteranceId` comes back on its end.
   * `cue` colors the cloud voice's delivery; `text` stays the words.
   */
  speak(utteranceId: string, text: string, cue?: VoiceDeliveryCue): void;
  /** Whether the voice speaking now performs cues (the cloud voice). */
  performsCues(): boolean;
  /** Cancels synthesis and drops every queued and playing phrase. */
  stopSpeaking(): void;
  emit(event: ConversationEvent): void;
  newId(): string;
  now(): number;
}

export interface ConversationLimits {
  /** Progress lines waiting for a pause. */
  readonly pendingAnnouncements: number;
  /** A partial this recent means the person is talking. */
  readonly talkingWindowMs: number;
}

export const DEFAULT_CONVERSATION_LIMITS: ConversationLimits = {
  pendingAnnouncements: 3,
  talkingWindowMs: 1_200,
};

/**
 * Whether a partial transcript, heard while the call speaks, should
 * interrupt it. Echo cancellation and the echo guard remove our own voice;
 * a stray syllable left over must not cut the reply off.
 */
export function isBargeIn(partial: string): boolean {
  const letters = partial.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 6) return true;
  const words = partial
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length >= 2);
  return words.length >= 2;
}

/**
 * What the recognizer may hear of a cue's own sound (a chuckle), added to
 * the echo guard's words while a voice that performs it speaks, so the
 * call's laugh never becomes the person's turn or interrupts the call. Kept
 * narrow: the person's own "haha" right after a joke is still theirs.
 */
const CUE_SOUNDS: Partial<Record<VoiceDeliveryCue, string>> = {
  amused: 'heh hehe',
};

/** A handoff the voice agent proposed, waiting for the person's answer. */
interface Proposal {
  readonly handoffId: string;
}

/**
 * One call's conversation: the person's endpointed turns in, the voice
 * agent's replies spoken out. It holds no audio; core saves the turns in the
 * call's chat.
 */
export class VoiceConversation {
  private state: VoiceCallState = 'listening';
  private muted = false;
  private generation: AbortController | null = null;
  private readonly outstanding = new Set<string>();
  private spokenThisTurn = '';
  private proposal: Proposal | null = null;
  private readonly announcements: string[] = [];
  /** An utterance is being recognized (partials arrived, no final yet). */
  private inUtterance = false;
  /** The current utterance began while the call spoke (or just after). */
  private overSpeech = false;
  private lastPartialAt = Number.NEGATIVE_INFINITY;
  private ended = false;
  private readonly echo = new EchoGuard();

  constructor(
    private readonly ports: ConversationPorts,
    private readonly limits: ConversationLimits = DEFAULT_CONVERSATION_LIMITS,
  ) {}

  get currentState(): VoiceCallState {
    return this.state;
  }

  /** The greeting that opens a call, said warmly. */
  greet(text: string): void {
    this.say(text, undefined, GREETING_CUE);
  }

  /**
   * A greeting whose audio was synthesized ahead as `utteranceId` (with
   * {@link GREETING_CUE}) and starts playing now: reported and guarded
   * against its echo as a spoken phrase, without asking for its speech
   * again.
   */
  greetPrepared(utteranceId: string, text: string): void {
    this.say(text, utteranceId, GREETING_CUE);
  }

  /**
   * Opens a call without a greeting: reports where the conversation stands
   * (listening, or muted), so the window leaves its starting state.
   */
  begin(): void {
    if (this.ended) return;
    this.ports.emit({ kind: 'state', state: this.state });
  }

  /** A partial transcript of what the person is saying. */
  partial(text: string): void {
    if (this.ended || this.muted) return;
    if (!this.inUtterance) {
      this.inUtterance = true;
      this.overSpeech = this.echo.active(this.ports.now());
    }
    const trimmed = text.trim();
    if (trimmed.length === 0 || this.isOwnEcho(trimmed, this.overSpeech))
      return;
    this.lastPartialAt = this.ports.now();
    this.ports.emit({
      kind: 'caption',
      role: 'user',
      text: trimmed,
      final: false,
    });
    if (
      (this.state === 'speaking' || this.state === 'thinking') &&
      isBargeIn(trimmed)
    )
      this.interrupt();
  }

  /** An endpointed utterance: the person's turn. */
  async final(text: string): Promise<void> {
    if (this.ended || this.muted) return;
    // An utterance that began over the call's voice starts with its echo,
    // even when it ends well after the call went quiet.
    const overSpeech =
      this.overSpeech ||
      (!this.inUtterance && this.echo.active(this.ports.now()));
    this.inUtterance = false;
    this.overSpeech = false;
    const answersProposal =
      this.proposal !== null && classifyConfirmation(text) !== null;
    const trimmed =
      overSpeech && !answersProposal
        ? this.echo.withoutLeadingEcho(text)
        : text.trim();
    if (trimmed.replace(/[^\p{L}\p{N}]/gu, '').length < 2) return;
    // The call's own voice from the speaker is never the person's turn.
    if (this.isOwnEcho(trimmed, overSpeech)) return;
    this.lastPartialAt = Number.NEGATIVE_INFINITY;
    this.ports.emit({
      kind: 'caption',
      role: 'user',
      text: trimmed,
      final: true,
    });
    const proposal = this.proposal;
    if (proposal !== null) {
      const answer = classifyConfirmation(trimmed);
      // The answer core saves in the chat is what the person said.
      if (answer === 'yes')
        return this.confirmHandoff(proposal.handoffId, trimmed);
      if (answer === 'no')
        return this.declineHandoff(proposal.handoffId, true, trimmed);
      // Anything else moves on; the proposal lapses.
      this.declineHandoff(proposal.handoffId, false);
    }
    await this.reply(trimmed);
  }

  /** A queued phrase finished playing (or was dropped). */
  utteranceDone(utteranceId: string): void {
    if (!this.outstanding.delete(utteranceId)) return;
    this.settleIfIdle();
  }

  setMuted(muted: boolean): void {
    if (this.ended || this.muted === muted) return;
    this.muted = muted;
    if (muted) this.interrupt();
    this.setState(muted ? 'muted' : 'listening');
  }

  /** The person asked the call to stop talking. Tasks keep running. */
  stopSpeaking(): void {
    if (this.ended) return;
    this.interrupt();
  }

  /** A tap or spoken yes answering the voice agent's proposal: send it. */
  confirmHandoff(handoffId: string, spoken?: string): void {
    const proposal = this.proposal;
    if (proposal === null || proposal.handoffId !== handoffId) return;
    this.proposal = null;
    void this.answer(handoffId, true, spoken, proposal);
  }

  declineHandoff(handoffId: string, acknowledge = true, spoken?: string): void {
    const proposal = this.proposal;
    if (proposal === null || proposal.handoffId !== handoffId) return;
    this.proposal = null;
    // Core lets a proposal lapse on the next turn by itself.
    if (acknowledge) void this.answer(handoffId, false, spoken);
  }

  /**
   * A progress line about handed-off work. Spoken at once when the call is
   * quiet; otherwise it waits for the next pause (the oldest drop first).
   */
  announce(text: string): void {
    if (this.ended) return;
    const line = speakable(text);
    if (line.length === 0) return;
    if (this.quiet()) {
      this.say(line);
      return;
    }
    this.announcements.push(line);
    while (this.announcements.length > this.limits.pendingAnnouncements)
      this.announcements.shift();
  }

  /**
   * Speaks the oldest waiting progress line once the call is quiet. A line
   * queued while the person talked otherwise waits for the call's next
   * phrase to finish, which may never come.
   */
  speakPending(): void {
    if (
      this.ended ||
      this.announcements.length === 0 ||
      this.generation !== null ||
      this.outstanding.size > 0 ||
      !this.quiet()
    )
      return;
    const next = this.announcements.shift();
    if (next !== undefined) this.say(next);
  }

  end(): void {
    if (this.ended) return;
    this.interrupt();
    this.ended = true;
    this.announcements.length = 0;
    this.proposal = null;
    // The call reports the end, with its reason.
    this.state = 'ended';
  }

  private quiet(): boolean {
    return (
      this.state === 'listening' &&
      this.ports.now() - this.lastPartialAt > this.limits.talkingWindowMs
    );
  }

  private reply(text: string): Promise<void> {
    return this.agentTurn((signal) => this.ports.agent.reply(text, signal));
  }

  /** The person's yes or no to the voice agent's proposal, through core. */
  private async answer(
    handoffId: string,
    send: boolean,
    spoken: string | undefined,
    proposal?: Proposal,
  ): Promise<void> {
    await this.agentTurn(
      (signal) => this.ports.agent.answer(handoffId, send, signal, spoken),
      proposal,
    ).catch(() => undefined);
  }

  /**
   * One voice agent turn: speaks what core's voice agent said and reports
   * its handoff. A proposal waits for the person's yes or no, which
   * {@link final} hears.
   */
  private async agentTurn(
    run: (signal: AbortSignal) => Promise<VoiceAgentTurn>,
    /** The proposal a "yes" answered: core keeps it when the send fails. */
    confirmed?: Proposal,
  ): Promise<void> {
    this.interrupt();
    const controller = new AbortController();
    this.generation = controller;
    this.spokenThisTurn = '';
    this.setState('thinking');
    let turn: VoiceAgentTurn;
    try {
      turn = await run(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (this.generation === controller) this.generation = null;
      this.say(
        error instanceof VoiceReplyModelUnavailableError
          ? error.message
          : REPLY_FAILED_LINE,
      );
      throw error;
    }
    const handoff = turn.handoff;
    if (controller.signal.aborted) {
      // The person spoke over the reply, but core may already have sent
      // the work to the chat's agent: report it so it is still followed.
      if (handoff !== null && handoff.status !== 'proposed')
        this.emitHandoff(handoff);
      // A confirmed send that failed stays open in core, so a yes retries.
      if (
        handoff?.status === 'failed' &&
        confirmed?.handoffId === handoff.handoffId
      )
        this.proposal = confirmed;
      return;
    }
    this.generation = null;
    const chunker = new PhraseChunker();
    // The cue opens the reply: only its first phrase carries it.
    this.sayAll([...chunker.take(turn.say), ...chunker.flush()], turn.delivery);
    if (handoff !== null) {
      if (handoff.status === 'proposed')
        this.proposal = { handoffId: handoff.handoffId };
      else if (
        handoff.status === 'failed' &&
        confirmed?.handoffId === handoff.handoffId
      )
        this.proposal = confirmed;
      this.emitHandoff(handoff);
    }
    this.ports.emit({
      kind: 'caption',
      role: 'assistant',
      text: this.spokenThisTurn.slice(0, 2_000),
      final: true,
    });
    this.settleIfIdle();
  }

  private emitHandoff(handoff: NonNullable<VoiceAgentTurn['handoff']>): void {
    this.ports.emit({
      kind: 'handoff',
      handoffId: handoff.handoffId,
      status: handoff.status,
      title: handoff.title,
      request: handoff.request,
    });
  }

  /**
   * Speech that is mostly the call's own recent words. A yes or no to a
   * proposal is the person's, even when it repeats the question, unless it
   * began while the call spoke or within its echo tail (recognition lags
   * playback) and every word is the call's own: the question ends "Should I
   * go ahead?", and its echo must never answer it. "Yes, go ahead" is still
   * the person's; a bare "go ahead" right after the question needs saying
   * again, or the Send button.
   */
  private isOwnEcho(text: string, overSpeech: boolean): boolean {
    const now = this.ports.now();
    if (this.proposal !== null && classifyConfirmation(text) !== null)
      return overSpeech && this.echo.allOwnWords(text, now);
    return this.echo.isEcho(text, now);
  }

  /** Speaks `phrases` in order, `cue` opening the first. */
  private sayAll(phrases: readonly string[], cue?: VoiceDeliveryCue): void {
    phrases.forEach((phrase, index) =>
      this.say(phrase, undefined, index === 0 ? cue : undefined),
    );
  }

  private say(text: string, prepared?: string, cue?: VoiceDeliveryCue): void {
    if (this.ended || this.muted) return;
    const id = prepared ?? this.ports.newId();
    this.outstanding.add(id);
    this.spokenThisTurn = this.spokenThisTurn
      ? `${this.spokenThisTurn} ${text}`
      : text;
    const sounds =
      cue === undefined || !this.ports.performsCues()
        ? undefined
        : CUE_SOUNDS[cue];
    this.echo.spoke(
      sounds === undefined ? text : `${sounds} ${text}`,
      this.ports.now(),
    );
    if (prepared === undefined) this.ports.speak(id, text, cue);
    this.ports.emit({
      kind: 'caption',
      role: 'assistant',
      text: this.spokenThisTurn.slice(0, 2_000),
      final: false,
    });
    this.setState('speaking');
  }

  /** Stops generation and speech now (barge-in, mute, stop, hangup). */
  private interrupt(): void {
    this.generation?.abort();
    this.generation = null;
    if (this.outstanding.size > 0) {
      this.ports.stopSpeaking();
      this.outstanding.clear();
      this.echo.quiet(this.ports.now());
    }
    this.spokenThisTurn = '';
    if (!this.muted && !this.ended && this.state !== 'listening')
      this.setState('listening');
  }

  private settleIfIdle(): void {
    if (this.generation !== null || this.outstanding.size > 0) return;
    this.echo.quiet(this.ports.now());
    this.spokenThisTurn = '';
    if (this.muted || this.ended) return;
    this.setState('listening');
    const next = this.announcements.shift();
    if (next !== undefined) this.say(next);
  }

  private setState(state: VoiceCallState): void {
    if (this.state === state) return;
    this.state = state;
    this.ports.emit({ kind: 'state', state });
  }
}
