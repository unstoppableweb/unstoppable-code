import {
  VOICE_CALL_LIMITS,
  type VoiceCallEndReason,
  type VoiceCallEvent,
  type VoiceHandoffStatus,
  type VoiceIceCandidate,
  type VoiceIceServer,
} from '@canopy/protocol/remote-control';
import type { VoiceMediaEvent } from '@canopy/desktop-shared/voice-call/media-channels';
import {
  VOICE_MODE_HOME_HANDOVER_MS,
  type VoiceHomeSendOutcome,
} from '@canopy/desktop-shared/voice-call/local-call';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import type { AsrModelFiles, TtsModelFiles } from './config';
import {
  VoiceConversation,
  type ConversationEvent,
  type VoiceAgentTurn,
  type VoiceLanguageModel,
} from './conversation';
import {
  HANDOFF_POLL_MS,
  HandoffTracker,
  type HandoffReads,
  type HandoffTarget,
  type HandoffTimers,
} from './handoff-progress';
import type { VoiceMediaWindow } from './media-window';
import type { SpeechEngines } from './speech-host';

/** The phone that owns a call: its Remote Control session's bridge. */
export interface CallOwner {
  readonly controllerDeviceId: string;
  readonly bridgeId: number;
  /** Sends to that phone's session only. */
  push(event: VoiceCallEvent): void;
  /** False once the session is gone or lost its pairing. */
  isAuthorized(): boolean;
  /** Calls `listener` once the owner is gone; returns its removal. */
  onGone(listener: () => void): () => void;
}

/**
 * Voice mode's voice agent and its handoffs, in core (CAN-8468): the
 * `core.voice.agent.reply`, `core.voice.handoff.answer` and
 * `core.voice.handoff.report` operations for the call's chat. The call's ID
 * is the voice session's.
 */
export interface VoiceModeAgent {
  reply(
    target: VoiceChatTarget,
    sessionId: string,
    utteranceId: string,
    text: string,
  ): Promise<VoiceAgentTurn>;
  answer(
    target: VoiceChatTarget,
    sessionId: string,
    handoffId: string,
    send: boolean,
  ): Promise<VoiceAgentTurn>;
  /**
   * Follows the message Home sent with the person's first turn in the chat
   * it opened, sent at or after `sentAfter`; null while the chat doesn't
   * show it yet.
   */
  follow(
    target: VoiceChatTarget,
    sessionId: string,
    text: string,
    sentAfter: number,
  ): Promise<{
    readonly handoffId: string;
    readonly title: string;
    readonly status: VoiceHandoffStatus;
  } | null>;
  /** Null once core no longer follows the handoff (it said why already). */
  report(
    target: VoiceChatTarget,
    sessionId: string,
    handoffId: string,
  ): Promise<{
    readonly status: VoiceHandoffStatus;
    readonly say: string | null;
  } | null>;
}

export interface VoiceCallDeps {
  readonly models: { asr: AsrModelFiles; tts: TtsModelFiles };
  readonly languageModel: VoiceLanguageModel;
  /** Phone calls: the Orchestrator turns their handoffs started. */
  readonly handoffReads?: HandoffReads;
  /**
   * Voice mode (CAN-8468): the voice agent in core, which replies, hands
   * off to the call's chat and reports progress. Absent for phone calls.
   */
  readonly agent?: VoiceModeAgent;
  /** Voice mode: the chat it runs in, or null on Home until one opens. */
  readonly target?: VoiceChatTarget | null;
  openMedia(): Promise<VoiceMediaWindow>;
  startSpeech(models: {
    asr: AsrModelFiles;
    tts: TtsModelFiles;
  }): Promise<SpeechEngines>;
  newId(): string;
  timers: HandoffTimers & {
    setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
    clearTimeout(handle: NodeJS.Timeout): void;
  };
  /** Lifecycle only: reason codes and counts, never SDP, audio or text. */
  log(
    message: string,
    fields?: Record<string, string | number | boolean>,
  ): void;
}

const ANSWER_TIMEOUT_MS = 15_000;
const DISCONNECT_GRACE_MS = 15_000;
const AUTHORIZATION_CHECK_MS = 5_000;
/** How often a progress line queued while the person talked is retried. */
const PENDING_SPEECH_MS = 1_000;
const GREETING = "Hi, I'm listening.";
/** Voice mode: failed progress checks in a row before it stops following. */
const HANDOFF_REPORT_FAILURES = 10;
/**
 * Voice mode: how long after Home's turn was heard the call keeps looking
 * for it in the chat it opened (a new worktree's chat can take a while).
 */
const HOME_FOLLOW_DEADLINE_MS = 60_000;
/**
 * Voice mode on Home: how long the call waits for the window to say whether
 * Home's send of the first turn started. Home decides at once; a window that
 * never says (it closed) counts as a blocked send.
 */
const HOME_SEND_REPORT_MS = 5_000;
const HOME_SEND_STARTED_LINE = 'On it.';
const HOME_SEND_BLOCKED_LINE =
  "I couldn't start a chat for that. Check Home, then say it again.";

/**
 * One phone call: a hidden media window holding the peer connection, the
 * speech workers, the conversation and the handoffs it follows. Everything
 * it holds lives in memory and is dropped when it ends.
 */
export class VoiceCall {
  readonly expiresAt: number;
  private conversation: VoiceConversation | null = null;
  private tracker: HandoffTracker | null = null;
  private media: VoiceMediaWindow | null = null;
  private speech: SpeechEngines | null = null;
  private epoch = 0;
  private sentCandidates = 0;
  private receivedCandidates = 0;
  private connected = false;
  private ended = false;
  private readonly timeouts: NodeJS.Timeout[] = [];
  private readonly intervals: NodeJS.Timeout[] = [];
  private disconnectTimer: NodeJS.Timeout | null = null;
  private offOwnerGone: (() => void) | null = null;
  private readonly confirmed = new Map<string, string>();
  /** Voice mode: the chat it runs in (null on Home until a chat opens). */
  private target: VoiceChatTarget | null;
  /** Voice mode on Home: when the turn that starts its chat was heard. */
  private homeTurnAt: number | null = null;
  /** Voice mode on Home: that turn, to follow once its chat opens. */
  private homeTurnText: string | null = null;
  /** Voice mode: looking for Home's turn in the chat it opened. */
  private homeFollow: NodeJS.Timeout | null = null;
  /**
   * Voice mode on Home: settles the first turn's reply once the window says
   * how Home's send went (CAN-8638).
   */
  private homeSendWaiter: ((outcome: VoiceHomeSendOutcome) => void) | null =
    null;
  /** Voice mode: the handoffs it follows, by handoff ID. */
  private readonly following = new Map<string, NodeJS.Timeout>();
  private readonly endListeners = new Set<
    (reason: VoiceCallEndReason) => void
  >();

  constructor(
    readonly callId: string,
    readonly owner: CallOwner,
    private readonly deps: VoiceCallDeps,
  ) {
    this.expiresAt = deps.timers.now() + VOICE_CALL_LIMITS.maxCallMs;
    this.target = deps.target ?? null;
  }

  /**
   * Voice mode moves to another chat of the same window: Home's first turn
   * opened one (CAN-8468). Later turns and handoffs use it.
   */
  retarget(target: VoiceChatTarget): void {
    if (this.ended || this.deps.agent === undefined) return;
    const fromHome = this.target === null;
    this.target = target;
    const text = this.homeTurnText;
    const heardAt = this.homeTurnAt;
    this.homeTurnText = null;
    // Home sent the person's first turn as typed text to open this chat:
    // follow its answer like a handoff, so the person hears it. A chat that
    // opens after Home's wait lapsed didn't come from that turn.
    if (
      fromHome &&
      text !== null &&
      heardAt !== null &&
      this.deps.timers.now() - heardAt <= VOICE_MODE_HOME_HANDOVER_MS
    )
      this.followHomeTurn(target, text, heardAt);
  }

  /**
   * Voice mode on Home: the turn that should open a chat opened none within
   * Home's wait (its send failed or was refused). Says so once, since "On
   * it." promised an answer.
   */
  private checkHomeHandover(): void {
    if (
      this.target !== null ||
      this.homeTurnText === null ||
      this.homeTurnAt === null ||
      this.deps.timers.now() - this.homeTurnAt <= VOICE_MODE_HOME_HANDOVER_MS
    )
      return;
    this.homeTurnText = null;
    this.conversation?.announce(
      "I couldn't open a chat for that. Try saying it again.",
    );
  }

  /**
   * Voice mode on Home: the window says how Home's send of the first turn
   * went (CAN-8638). The first turn's reply waits for this, so nothing
   * promises an answer before the send started. A blocked send, now or
   * after it started but before a chat opened, says so and makes the next
   * turn Home's first again instead of "the chat's still opening".
   */
  homeSend(outcome: VoiceHomeSendOutcome): void {
    if (this.ended || this.target !== null) return;
    const waiter = this.homeSendWaiter;
    if (waiter !== null) {
      waiter(outcome);
      return;
    }
    if (outcome === 'blocked' && this.homeTurnText !== null) {
      this.clearHomeTurn();
      this.conversation?.announce(HOME_SEND_BLOCKED_LINE);
    }
  }

  private clearHomeTurn(): void {
    this.homeTurnAt = null;
    this.homeTurnText = null;
  }

  /** The reply to Home's first turn, once Home's send started or didn't. */
  private awaitHomeSend(): Promise<VoiceAgentTurn> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const settle = (outcome: VoiceHomeSendOutcome): void => {
        if (this.homeSendWaiter !== settle) return;
        this.homeSendWaiter = null;
        if (timer !== null) this.deps.timers.clearTimeout(timer);
        if (outcome === 'blocked') this.clearHomeTurn();
        resolve({
          say:
            outcome === 'started'
              ? // The answer follows once the chat's agent replies.
                HOME_SEND_STARTED_LINE
              : HOME_SEND_BLOCKED_LINE,
          handoff: null,
        });
      };
      this.homeSendWaiter = settle;
      timer = this.deps.timers.setTimeout(
        () => settle('blocked'),
        HOME_SEND_REPORT_MS,
      );
    });
  }

  /** Voice mode's chat, for the service. */
  get chatTarget(): VoiceChatTarget | null {
    return this.target;
  }

  onEnded(listener: (reason: VoiceCallEndReason) => void): void {
    this.endListeners.add(listener);
  }

  /** Brings up media and speech and answers the phone's offer. */
  async answer(
    offerSdp: string,
    iceServers: VoiceIceServer[],
    relayOnly: boolean,
  ): Promise<string> {
    const { deps } = this;
    const media = await this.prepare(() => deps.openMedia());
    const answer = new Promise<string>((resolve, reject) => {
      const timer = deps.timers.setTimeout(
        () => reject(new Error('voice_call_answer_timeout')),
        ANSWER_TIMEOUT_MS,
      );
      this.onEnded(() => {
        deps.timers.clearTimeout(timer);
        reject(new Error('voice_call_media_failed'));
      });
      media.onEvent((event) => {
        if (event.type === 'answer') {
          deps.timers.clearTimeout(timer);
          resolve(event.sdp);
        } else if (event.type === 'failed' && event.stage === 'negotiation') {
          deps.timers.clearTimeout(timer);
          reject(new Error('voice_call_negotiation_failed'));
        }
      });
    });
    media.send({ type: 'answer', offerSdp, iceServers, relayOnly });
    try {
      return await answer;
    } catch (error) {
      this.end('media_failed');
      throw error;
    }
  }

  /**
   * Desktop voice mode: `endpoint` (an app window) opens this computer's
   * microphone and plays on its speakers. No phone, pairing, signaling,
   * peer connection or relay is involved.
   */
  async startLocal(endpoint: VoiceMediaWindow): Promise<void> {
    const { deps } = this;
    const media = await this.prepare(() => Promise.resolve(endpoint));
    const started = new Promise<void>((resolve, reject) => {
      const timer = deps.timers.setTimeout(
        () => reject(new Error('voice_call_media_timeout')),
        ANSWER_TIMEOUT_MS,
      );
      // A call that ended first (a refused microphone, a closed window)
      // settles the start at once.
      this.onEnded((reason) => {
        deps.timers.clearTimeout(timer);
        reject(
          new Error(
            reason === 'microphone_denied'
              ? 'voice_call_microphone_denied'
              : 'voice_call_media_failed',
          ),
        );
      });
      media.onEvent((event) => {
        if (event.type === 'local-started') {
          deps.timers.clearTimeout(timer);
          resolve();
        } else if (event.type === 'failed') {
          deps.timers.clearTimeout(timer);
          reject(
            new Error(
              event.stage === 'microphone'
                ? 'voice_call_microphone_denied'
                : 'voice_call_media_failed',
            ),
          );
        }
      });
    });
    media.send({ type: 'local-start' });
    try {
      await started;
    } catch (error) {
      this.end(
        error instanceof Error &&
          error.message === 'voice_call_microphone_denied'
          ? 'microphone_denied'
          : 'media_failed',
      );
      throw error;
    }
  }

  /** Media, speech workers, conversation, handoff tracking and timers. */
  private async prepare(
    open: () => Promise<VoiceMediaWindow>,
  ): Promise<VoiceMediaWindow> {
    const { deps } = this;
    let media: VoiceMediaWindow;
    let speech: SpeechEngines;
    try {
      // The call can end during either await (a hangup, a replacing start,
      // shutdown); whatever it acquired after that is closed here, since
      // `end()` only closes what it could already see.
      media = await open();
      if (this.ended) {
        media.close();
        throw new Error('voice_call_ended');
      }
      this.media = media;
      speech = await deps.startSpeech(deps.models);
      if (this.ended) {
        speech.close();
        throw new Error('voice_call_ended');
      }
      this.speech = speech;
    } catch (error) {
      this.end('speech_failed');
      throw error;
    }
    media.attachPorts(speech.mediaPorts.asr, speech.mediaPorts.tts);
    media.onGone(() => this.end('media_failed'));
    speech.asr.onExit(() => this.end('speech_failed'));
    speech.tts.onExit(() => this.end('speech_failed'));

    const agent = deps.agent;
    const conversation = new VoiceConversation({
      ...(agent
        ? {
            agent: {
              reply: (text): Promise<VoiceAgentTurn> => {
                const target = this.target;
                // Home: no chat yet. The window starts one with the first
                // turn; anything said before that chat opens isn't heard.
                if (target === null) {
                  // The window sends a turn as Home's first again once its
                  // wait for the chat lapses; main uses the same window.
                  const now = deps.timers.now();
                  const waiting =
                    this.homeTurnAt !== null &&
                    now - this.homeTurnAt < VOICE_MODE_HOME_HANDOVER_MS;
                  if (waiting)
                    return Promise.resolve({
                      say: "One moment, the chat's still opening. Say that again once it's open.",
                      handoff: null,
                    });
                  this.homeTurnAt = now;
                  this.homeTurnText = text;
                  // Home sends this turn; what to say waits for how that went.
                  return this.awaitHomeSend();
                }
                return agent.reply(target, this.callId, deps.newId(), text);
              },
              answer: (handoffId, send): Promise<VoiceAgentTurn> => {
                const target = this.target;
                if (target === null)
                  return Promise.reject(new Error('voice_mode_no_chat'));
                return agent.answer(target, this.callId, handoffId, send);
              },
            },
          }
        : {}),
      generate: (turns, signal): AsyncIterable<string> =>
        deps.languageModel.generate(turns, signal),
      speak: (id, text): void =>
        speech.tts.post({ type: 'speak', id, text, epoch: this.epoch }),
      stopSpeaking: (): void => {
        this.epoch += 1;
        speech.tts.post({ type: 'cancel', epoch: this.epoch });
        media.send({ type: 'flush', epoch: this.epoch });
      },
      emit: (event): void => this.emit(event),
      newId: (): string => deps.newId(),
      now: (): number => deps.timers.now(),
    });
    this.conversation = conversation;
    const handoffReads = deps.handoffReads;
    this.tracker =
      handoffReads === undefined
        ? null
        : new HandoffTracker(
            handoffReads,
            {
              announce: (text): void => conversation.announce(text),
              status: (target, status): void =>
                this.push({
                  kind: 'handoff',
                  callId: this.callId,
                  handoffId: target.handoffId,
                  status,
                  title: target.title,
                  chatId: target.chatId,
                }),
              summarize: (text): Promise<string> => {
                const controller = new AbortController();
                const timer = deps.timers.setTimeout(
                  () => controller.abort(),
                  20_000,
                );
                return deps.languageModel
                  .summarize(text, controller.signal)
                  .finally(() => deps.timers.clearTimeout(timer));
              },
            },
            deps.timers,
          );

    speech.asr.onEvent((event) => {
      if (event.type === 'partial') conversation.partial(event.text);
      else if (event.type === 'final')
        conversation.final(event.text).catch((error: unknown) => {
          // The error's name only: messages can carry provider text. The
          // helper's audit entry keeps the full reason.
          this.deps.log('Voice call reply failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        });
      else if (event.type === 'error') this.end('speech_failed');
    });
    speech.tts.onEvent((event) => {
      if (event.type === 'error')
        this.deps.log('Voice call synthesis failed', { code: event.code });
    });

    media.onEvent((event) => this.onMedia(event));
    this.schedule(() => {
      if (!this.connected) this.end('connect_timeout');
    }, VOICE_CALL_LIMITS.connectTimeoutMs);
    this.schedule(() => this.end('expired'), VOICE_CALL_LIMITS.maxCallMs);
    this.intervals.push(
      deps.timers.setInterval(() => {
        if (!this.owner.isAuthorized()) this.end('session_closed');
      }, AUTHORIZATION_CHECK_MS),
    );
    // A handoff's result that arrived while the person talked plays once
    // they stop, even when nothing else is said.
    this.intervals.push(
      deps.timers.setInterval(() => {
        this.checkHomeHandover();
        conversation.speakPending();
      }, PENDING_SPEECH_MS),
    );
    this.offOwnerGone = this.owner.onGone(() => this.end('session_closed'));
    return media;
  }

  addRemoteCandidates(candidates: VoiceIceCandidate[]): void {
    if (this.ended || !this.media) return;
    const room = VOICE_CALL_LIMITS.candidatesPerCall - this.receivedCandidates;
    if (room <= 0) return;
    const accepted = candidates.slice(0, room);
    this.receivedCandidates += accepted.length;
    this.media.send({ type: 'remote-ice', candidates: accepted });
  }

  control(action: 'mute' | 'unmute' | 'stop-speaking'): void {
    const conversation = this.conversation;
    if (this.ended || !conversation) return;
    if (action === 'stop-speaking') {
      conversation.stopSpeaking();
      return;
    }
    const on = action === 'unmute';
    this.speech?.asr.post({ type: 'listen', on });
    this.media?.send({ type: 'listen', on });
    conversation.setMuted(!on);
  }

  /** The phone's side of a handoff. */
  handoff(
    handoffId: string,
    action: 'confirm' | 'decline' | 'sent' | 'failed',
    chat: { worktreeId?: string; chatId?: string },
  ): void {
    const conversation = this.conversation;
    if (this.ended || !conversation) return;
    if (action === 'confirm') conversation.confirmHandoff(handoffId);
    else if (action === 'decline') conversation.declineHandoff(handoffId);
    else {
      // Only a handoff this call confirmed can report back.
      const title = this.confirmed.get(handoffId);
      if (title === undefined) return;
      this.confirmed.delete(handoffId);
      if (action === 'sent' && chat.chatId) {
        const target: HandoffTarget = {
          handoffId,
          title,
          ...(chat.worktreeId ? { worktreeId: chat.worktreeId } : {}),
          chatId: chat.chatId,
        };
        this.tracker?.track(target);
      } else {
        this.push({
          kind: 'handoff',
          callId: this.callId,
          handoffId,
          status: 'failed',
          title,
        });
        conversation.announce("I couldn't send that to the Orchestrator.");
      }
    }
  }

  end(reason: VoiceCallEndReason): void {
    if (this.ended) return;
    this.ended = true;
    for (const timer of this.timeouts) this.deps.timers.clearTimeout(timer);
    for (const timer of this.intervals) this.deps.timers.clearInterval(timer);
    if (this.disconnectTimer !== null)
      this.deps.timers.clearTimeout(this.disconnectTimer);
    // The owner (an app window or a phone's bridge) outlives its calls.
    this.offOwnerGone?.();
    this.offOwnerGone = null;
    this.tracker?.stop();
    if (this.homeFollow !== null)
      this.deps.timers.clearInterval(this.homeFollow);
    this.homeFollow = null;
    this.homeSendWaiter?.('blocked');
    for (const timer of this.following.values())
      this.deps.timers.clearInterval(timer);
    this.following.clear();
    this.conversation?.end();
    this.push({ kind: 'state', callId: this.callId, state: 'ended', reason });
    this.media?.close();
    this.speech?.close();
    this.confirmed.clear();
    this.deps.log('Voice call ended', {
      reason,
      connected: this.connected,
      sentCandidates: this.sentCandidates,
      receivedCandidates: this.receivedCandidates,
    });
    for (const listener of this.endListeners) listener(reason);
    this.endListeners.clear();
  }

  private onMedia(event: VoiceMediaEvent): void {
    if (this.ended) return;
    switch (event.type) {
      case 'local-ice':
        if (this.sentCandidates >= VOICE_CALL_LIMITS.candidatesPerCall) return;
        this.sentCandidates += 1;
        this.push({
          kind: 'ice',
          callId: this.callId,
          candidates: [event.candidate],
        });
        return;
      case 'connection':
        if (event.state === 'connected') {
          if (this.disconnectTimer !== null) {
            this.deps.timers.clearTimeout(this.disconnectTimer);
            this.disconnectTimer = null;
          }
          if (!this.connected) {
            this.connected = true;
            this.deps.log('Voice call connected');
            this.conversation?.greet(GREETING);
          }
        } else if (event.state === 'disconnected') {
          this.disconnectTimer ??= this.deps.timers.setTimeout(
            () => this.end('media_failed'),
            DISCONNECT_GRACE_MS,
          );
        } else {
          this.end('media_failed');
        }
        return;
      case 'utterance-done':
        this.conversation?.utteranceDone(event.id);
        return;
      case 'local-started':
        if (!this.connected) {
          this.connected = true;
          // Voice mode opens quietly: the composer already says Listening…,
          // so a spoken greeting only talks over the person's first words.
          this.deps.log('Voice call started on this computer');
          this.conversation?.begin();
        }
        return;
      case 'failed':
        if (event.stage === 'media') this.end('media_failed');
        else if (event.stage === 'microphone') this.end('microphone_denied');
        return;
      case 'answer':
        return;
    }
  }

  private emit(event: ConversationEvent): void {
    if (
      event.kind === 'handoff' &&
      event.status === 'sent' &&
      this.deps.agent !== undefined
    )
      this.follow(event.handoffId, event.title);
    // Phone calls: the phone sends a confirmed handoff and reports back.
    if (event.kind === 'handoff' && event.status === 'confirmed')
      this.confirmed.set(event.handoffId, event.title);
    this.push({ ...event, callId: this.callId });
  }

  /**
   * Voice mode: finds the message Home sent in the chat it opened (the send
   * may still be landing) and follows it through core.
   */
  private followHomeTurn(
    target: VoiceChatTarget,
    text: string,
    heardAt: number,
  ): void {
    const agent = this.deps.agent;
    if (agent === undefined) return;
    if (this.homeFollow !== null)
      this.deps.timers.clearInterval(this.homeFollow);
    let attempts = 0;
    let busy = false;
    const stop = (): void => {
      if (this.homeFollow !== null)
        this.deps.timers.clearInterval(this.homeFollow);
      this.homeFollow = null;
    };
    const attempt = async (): Promise<void> => {
      if (this.ended) return;
      // Checked on every tick, even while a slow read is still out, so a
      // read that never returns still ends in a spoken line.
      if (this.deps.timers.now() - heardAt > HOME_FOLLOW_DEADLINE_MS) {
        stop();
        this.deps.log('Voice mode could not find Home’s turn in its chat', {
          attempts,
        });
        this.conversation?.announce(
          "I can't follow that one from here. The answer will be in the chat.",
        );
        return;
      }
      if (busy) return;
      busy = true;
      attempts += 1;
      try {
        const handoff = await agent.follow(target, this.callId, text, heardAt);
        if (this.ended || this.homeFollow === null) return;
        if (handoff !== null) {
          stop();
          // Already finished (and spoken) in this session: nothing to follow.
          if (handoff.status !== 'done' && handoff.status !== 'failed')
            this.follow(handoff.handoffId, handoff.title);
        }
      } catch (error) {
        // Counted like a miss; the chat may still be opening. The error's
        // name only: messages can carry chat text.
        this.deps.log('Voice mode Home follow failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      } finally {
        busy = false;
      }
    };
    this.homeFollow = this.deps.timers.setInterval(
      () => void attempt(),
      HANDOFF_POLL_MS,
    );
  }

  /**
   * Voice mode: follows a sent handoff through core until it is done or
   * failed, speaking what changes. Ending the call stops following; it
   * never touches the work.
   */
  private follow(handoffId: string, title: string): void {
    const agent = this.deps.agent;
    const target = this.target;
    if (agent === undefined || target === null || this.following.has(handoffId))
      return;
    let busy = false;
    let failures = 0;
    const stop = (): void => {
      const timer = this.following.get(handoffId);
      if (timer !== undefined) this.deps.timers.clearInterval(timer);
      this.following.delete(handoffId);
    };
    const poll = async (): Promise<void> => {
      if (busy || this.ended) return;
      busy = true;
      try {
        const report = await agent.report(target, this.callId, handoffId);
        failures = 0;
        if (this.ended) return;
        if (report === null) {
          stop();
          return;
        }
        if (report.say) this.conversation?.announce(report.say);
        this.push({
          kind: 'handoff',
          callId: this.callId,
          handoffId,
          status: report.status,
          title,
        });
        if (report.status === 'done' || report.status === 'failed') stop();
      } catch {
        failures += 1;
        if (failures >= HANDOFF_REPORT_FAILURES) {
          stop();
          if (!this.ended)
            this.conversation?.announce(
              `I can't check on ${title} right now. It's in the chat.`,
            );
        }
      } finally {
        busy = false;
      }
    };
    this.following.set(
      handoffId,
      this.deps.timers.setInterval(() => void poll(), HANDOFF_POLL_MS),
    );
  }

  private push(event: VoiceCallEvent): void {
    this.owner.push(event);
  }

  private schedule(callback: () => void, ms: number): void {
    this.timeouts.push(this.deps.timers.setTimeout(callback, ms));
  }
}
