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

export class VoiceReplyModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceReplyModelUnavailableError';
  }
}

const REPLY_FAILED_LINE = "Sorry, I couldn't come up with a reply.";

export const GREETING_CUE: VoiceDeliveryCue = 'warm';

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

export interface VoiceAgentTurn {
  readonly say: string;
  readonly delivery?: VoiceDeliveryCue;
  readonly handoff: {
    readonly handoffId: string;
    readonly title: string;
    readonly request: string;
    readonly status: VoiceHandoffStatus;
  } | null;
}

export interface VoiceAgentPort {
  reply(text: string, signal: AbortSignal): Promise<VoiceAgentTurn>;
  answer(
    handoffId: string,
    send: boolean,
    signal: AbortSignal,
    spoken?: string,
  ): Promise<VoiceAgentTurn>;
}

export interface ConversationPorts {
  readonly agent: VoiceAgentPort;
  speak(utteranceId: string, text: string, cue?: VoiceDeliveryCue): void;
  performsCues(): boolean;
  stopSpeaking(): void;
  emit(event: ConversationEvent): void;
  newId(): string;
  now(): number;
}

const MAX_PENDING_ANNOUNCEMENTS = 3;
const TALKING_WINDOW_MS = 1_200;

export function isBargeIn(partial: string): boolean {
  const letters = partial.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 6) return true;
  const words = partial
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length >= 2);
  return words.length >= 2;
}

const CUE_SOUNDS: Partial<Record<VoiceDeliveryCue, string>> = {
  amused: 'heh hehe',
};

interface Proposal {
  readonly handoffId: string;
}

export class VoiceConversation {
  private state: VoiceCallState = 'listening';
  private muted = false;
  private generation: AbortController | null = null;
  private readonly outstanding = new Set<string>();
  private spokenThisTurn = '';
  private proposal: Proposal | null = null;
  private readonly announcements: string[] = [];
  private inUtterance = false;
  private overSpeech = false;
  private lastPartialAt = Number.NEGATIVE_INFINITY;
  private ended = false;
  private readonly echo = new EchoGuard();

  constructor(private readonly ports: ConversationPorts) {}

  greet(text: string): void {
    this.say(text, undefined, GREETING_CUE);
  }

  greetPrepared(utteranceId: string, text: string): void {
    this.say(text, utteranceId, GREETING_CUE);
  }

  begin(): void {
    if (this.ended) return;
    this.ports.emit({ kind: 'state', state: this.state });
  }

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

  async final(text: string): Promise<void> {
    if (this.ended || this.muted) return;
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
      if (answer === 'yes')
        return this.confirmHandoff(proposal.handoffId, trimmed);
      if (answer === 'no')
        return this.declineHandoff(proposal.handoffId, true, trimmed);
      this.declineHandoff(proposal.handoffId, false);
    }
    await this.reply(trimmed);
  }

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

  stopSpeaking(): void {
    if (this.ended) return;
    this.interrupt();
  }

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
    if (acknowledge) void this.answer(handoffId, false, spoken);
  }

  announce(text: string): void {
    if (this.ended) return;
    const line = speakable(text);
    if (line.length === 0) return;
    if (this.quiet()) {
      this.say(line);
      return;
    }
    this.announcements.push(line);
    while (this.announcements.length > MAX_PENDING_ANNOUNCEMENTS)
      this.announcements.shift();
  }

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
    this.state = 'ended';
  }

  private quiet(): boolean {
    return (
      this.state === 'listening' &&
      this.ports.now() - this.lastPartialAt > TALKING_WINDOW_MS
    );
  }

  private reply(text: string): Promise<void> {
    return this.agentTurn((signal) => this.ports.agent.reply(text, signal));
  }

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

  private async agentTurn(
    run: (signal: AbortSignal) => Promise<VoiceAgentTurn>,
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
      if (handoff !== null && handoff.status !== 'proposed')
        this.emitHandoff(handoff);
      if (
        handoff?.status === 'failed' &&
        confirmed?.handoffId === handoff.handoffId
      )
        this.proposal = confirmed;
      return;
    }
    this.generation = null;
    const chunker = new PhraseChunker();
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

  private isOwnEcho(text: string, overSpeech: boolean): boolean {
    const now = this.ports.now();
    if (this.proposal !== null && classifyConfirmation(text) !== null)
      return overSpeech && this.echo.allOwnWords(text, now);
    return this.echo.isEcho(text, now);
  }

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
