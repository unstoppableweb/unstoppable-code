import type {
  VoiceCallState,
  VoiceHandoffStatus,
} from '@canopy/protocol/remote-control';
import { EchoGuard } from './echo-guard';
import {
  PhraseChunker,
  classifyConfirmation,
  handoffTitle,
  mayBeHandoff,
  parseHandoff,
  speakable,
  withoutClosingPunctuation,
} from './voice-prompt';

/** A message the text model sees. */
export interface ChatTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

/** Where replies come from: the configured reply model, as text only. */
export interface VoiceLanguageModel {
  /** The reply to the conversation so far, in one or more pieces. */
  generate(
    turns: readonly ChatTurn[],
    signal: AbortSignal,
  ): AsyncIterable<string>;
  /** A spoken summary of a finished task's reply. */
  summarize(text: string, signal: AbortSignal): Promise<string>;
}

/**
 * The reply model cannot run at all (its provider is signed out with no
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
/** Matches the voice panel's `language_model_unavailable` line. */
const REPLY_MODEL_UNAVAILABLE_LINE =
  "Your model for quick tasks can't answer right now. Check Settings, Models.";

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
      chatId?: string;
    };

/**
 * Voice mode's agent turn (CAN-8468): what core's voice agent said, and the
 * handoff it made or proposed. Core already saved both sides in the chat.
 */
export interface VoiceAgentTurn {
  readonly say: string;
  readonly handoff: {
    readonly handoffId: string;
    readonly title: string;
    readonly request: string;
    readonly status: VoiceHandoffStatus;
  } | null;
}

/**
 * Voice mode's voice agent, which runs in core (`core.voice.agent.reply`,
 * `core.voice.handoff.answer`). Phone calls have none: their replies come
 * from {@link ConversationPorts.generate} and their handoffs from the phone.
 */
export interface VoiceAgentPort {
  reply(text: string, signal: AbortSignal): Promise<VoiceAgentTurn>;
  answer(
    handoffId: string,
    send: boolean,
    signal: AbortSignal,
  ): Promise<VoiceAgentTurn>;
}

export interface ConversationPorts {
  /** Voice mode: the voice agent in core, used instead of `generate`. */
  readonly agent?: VoiceAgentPort;
  /** Streams the reply's text. Aborting `signal` must stop it. */
  generate(
    turns: readonly ChatTurn[],
    signal: AbortSignal,
  ): AsyncIterable<string>;
  /** Queues one phrase for speech; `utteranceId` comes back on its end. */
  speak(utteranceId: string, text: string): void;
  /** Cancels synthesis and drops every queued and playing phrase. */
  stopSpeaking(): void;
  emit(event: ConversationEvent): void;
  newId(): string;
  now(): number;
}

export interface ConversationLimits {
  /** Turns kept for the model (user and assistant messages). */
  readonly historyTurns: number;
  /** Characters kept across those turns. */
  readonly historyChars: number;
  /** Progress lines waiting for a pause. */
  readonly pendingAnnouncements: number;
  /** A partial this recent means the person is talking. */
  readonly talkingWindowMs: number;
}

export const DEFAULT_CONVERSATION_LIMITS: ConversationLimits = {
  historyTurns: 12,
  historyChars: 6_000,
  pendingAnnouncements: 3,
  talkingWindowMs: 1_200,
};

/** A proposed task up to this many words is read back in full. */
const SPOKEN_TASK_WORDS = 30;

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

interface Proposal {
  readonly handoffId: string;
  readonly task: string;
  readonly title: string;
}

/**
 * One call's conversation: the person's endpointed turns in, streamed
 * speech out. It holds no audio and keeps only a bounded text history in
 * memory for the length of the call.
 */
export class VoiceConversation {
  private state: VoiceCallState = 'listening';
  private muted = false;
  private history: ChatTurn[] = [];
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

  /** The greeting that opens a call. */
  greet(text: string): void {
    this.say(text);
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
      if (answer === 'yes') return this.confirmHandoff(proposal.handoffId);
      if (answer === 'no') return this.declineHandoff(proposal.handoffId);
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

  /** The phone's button for a proposal. */
  confirmHandoff(handoffId: string): void {
    const proposal = this.proposal;
    if (proposal === null || proposal.handoffId !== handoffId) return;
    this.proposal = null;
    if (this.ports.agent) {
      void this.answer(handoffId, true, proposal);
      return;
    }
    this.ports.emit({
      kind: 'handoff',
      handoffId,
      status: 'confirmed',
      title: proposal.title,
      request: proposal.task,
    });
    this.say('Sending it to the Orchestrator now.');
  }

  declineHandoff(handoffId: string, acknowledge = true): void {
    const proposal = this.proposal;
    if (proposal === null || proposal.handoffId !== handoffId) return;
    this.proposal = null;
    // Voice mode: core lets a proposal lapse on the next turn by itself.
    if (this.ports.agent) {
      if (acknowledge) void this.answer(handoffId, false);
      return;
    }
    this.ports.emit({
      kind: 'handoff',
      handoffId,
      status: 'declined',
      title: proposal.title,
    });
    if (acknowledge) this.say("Okay, I won't send it.");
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
    this.history = [];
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

  private async reply(text: string): Promise<void> {
    if (this.ports.agent)
      return this.agentTurn((signal) =>
        this.ports.agent
          ? this.ports.agent.reply(text, signal)
          : Promise.reject(new Error('no agent')),
      );
    this.interrupt();
    this.remember({ role: 'user', content: text });
    const controller = new AbortController();
    this.generation = controller;
    this.spokenThisTurn = '';
    this.setState('thinking');
    const chunker = new PhraseChunker();
    let raw = '';
    let holding = true;
    try {
      for await (const delta of this.ports.generate(
        this.history,
        controller.signal,
      )) {
        if (controller.signal.aborted) return;
        raw += delta;
        // A handoff reply is never spoken; hold speech until it can't be one.
        if (holding && mayBeHandoff(raw)) continue;
        if (holding) {
          holding = false;
          this.sayAll(chunker.take(raw));
        } else {
          this.sayAll(chunker.take(delta));
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (this.generation === controller) this.generation = null;
      this.say(
        error instanceof VoiceReplyModelUnavailableError
          ? REPLY_MODEL_UNAVAILABLE_LINE
          : REPLY_FAILED_LINE,
      );
      throw error;
    }
    if (controller.signal.aborted) return;
    this.generation = null;
    const task = parseHandoff(raw);
    if (task !== null) {
      this.propose(task);
      return;
    }
    if (holding) this.sayAll(chunker.take(raw));
    this.sayAll(chunker.flush());
    this.remember({
      role: 'assistant',
      content: this.spokenThisTurn || speakable(raw),
    });
    this.ports.emit({
      kind: 'caption',
      role: 'assistant',
      text: this.spokenThisTurn.slice(0, 2_000),
      final: true,
    });
    this.settleIfIdle();
  }

  /** The person's yes or no to the voice agent's proposal, through core. */
  private async answer(
    handoffId: string,
    send: boolean,
    proposal?: Proposal,
  ): Promise<void> {
    await this.agentTurn(
      (signal) =>
        this.ports.agent
          ? this.ports.agent.answer(handoffId, send, signal)
          : Promise.reject(new Error('no agent')),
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
    this.sayAll(chunker.take(turn.say));
    this.sayAll(chunker.flush());
    if (handoff !== null) {
      if (handoff.status === 'proposed')
        this.proposal = {
          handoffId: handoff.handoffId,
          task: handoff.request,
          title: handoff.title,
        };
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

  private propose(task: string): void {
    const proposal: Proposal = {
      handoffId: this.ports.newId(),
      task,
      title: handoffTitle(task),
    };
    this.proposal = proposal;
    this.remember({
      role: 'assistant',
      content: `(Proposed handing off: ${task})`,
    });
    this.ports.emit({
      kind: 'handoff',
      handoffId: proposal.handoffId,
      status: 'proposed',
      title: proposal.title,
      request: task,
    });
    // The person confirms what they heard: a short plain task is read in
    // full. One that is long, or that speech would change (code, links,
    // markup), is shown in full on the phone's or this computer's screen.
    const spokenTask = speakable(task);
    const readInFull =
      spokenTask === task.replace(/\s+/gu, ' ').trim() &&
      spokenTask.split(' ').length <= SPOKEN_TASK_WORDS;
    const spoken = readInFull
      ? withoutClosingPunctuation(spokenTask)
      : `${speakable(proposal.title)}. The whole request is on your screen`;
    this.say(
      `I can hand that to the Orchestrator: ${spoken}. Should I send it?`,
    );
  }

  /**
   * Speech that is mostly the call's own recent words. A yes or no to a
   * proposal is the person's, even when it repeats the question, unless it
   * began while the call spoke or within its echo tail (recognition lags
   * playback) and every word is the call's own: the question ends "Should I
   * send it?", and its echo must never answer it. "Yes, send it" is still
   * the person's; a bare "send it" right after the question needs saying
   * again, or the Send button.
   */
  private isOwnEcho(text: string, overSpeech: boolean): boolean {
    const now = this.ports.now();
    if (this.proposal !== null && classifyConfirmation(text) !== null)
      return overSpeech && this.echo.allOwnWords(text, now);
    return this.echo.isEcho(text, now);
  }

  private sayAll(phrases: readonly string[]): void {
    for (const phrase of phrases) this.say(phrase);
  }

  private say(text: string): void {
    if (this.ended || this.muted) return;
    const id = this.ports.newId();
    this.outstanding.add(id);
    this.spokenThisTurn = this.spokenThisTurn
      ? `${this.spokenThisTurn} ${text}`
      : text;
    this.echo.spoke(text, this.ports.now());
    this.ports.speak(id, text);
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
      if (this.spokenThisTurn)
        this.remember({
          role: 'assistant',
          content: `${this.spokenThisTurn} (interrupted)`,
        });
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

  private remember(turn: ChatTurn): void {
    this.history.push(turn);
    while (this.history.length > this.limits.historyTurns) this.history.shift();
    let total = this.history.reduce((sum, t) => sum + t.content.length, 0);
    while (total > this.limits.historyChars && this.history.length > 1) {
      total -= this.history.shift()?.content.length ?? 0;
    }
  }

  private setState(state: VoiceCallState): void {
    if (this.state === state) return;
    this.state = state;
    this.ports.emit({ kind: 'state', state });
  }
}
