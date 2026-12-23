/*
 * The chat turn launch attempts of one scope (CAN-9909 8-C D2): the
 * single-use receipts `core.chat.message.send` mints with its prompt and
 * `core.chat.turn.launch` claims. They live in the recovery index, never in
 * Electron main memory or on a renderer projection, and every transition
 * commits through the scope's own transaction. Bounded: at most
 * `CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE` records; an evicted record raises the
 * durable spent-generation floor, so a receipt at or under it never launches.
 */
import { z } from 'zod';
import type { PersistedCommandReceipt } from '@canopy/agent-transcript/chat-state/types';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { CoreChatMessageSendAgentSendSchema } from '@canopy/protocol/canopy-core';
import { isBotId } from '@canopy/protocol/chat-targets';
import {
  isAgentSenderProjectOwner,
  parseChatAgentSentInfo,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { isValidId } from '../../identifiers';
import { isRecord } from '../../type-guards';

export const CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE = 64;

export const CHAT_TURN_LAUNCH_ATTEMPT_STATES = [
  'admitted',
  'claimed',
  'accepted',
  'accept_failed',
  'rejected',
  'stopped',
  /** D3: handed back behind a waking turn; spent, drained only as g+1. */
  'parked',
  /** D5c-L: an accepted run that ended; spent and evictable, never live. */
  'ended',
] as const;

/** How an ended run ended (D5c-L), closed. */
export const CHAT_TURN_RUN_OUTCOMES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const;

export type ChatTurnRunOutcome = (typeof CHAT_TURN_RUN_OUTCOMES)[number];

export type ChatTurnLaunchAttemptState =
  (typeof CHAT_TURN_LAUNCH_ATTEMPT_STATES)[number];

/**
 * CAN-9909 SO-1: the facts of an agent send, stored on its attempt at mint
 * with the prompt: the hidden sender context its turn is launched with and
 * main's acceptance evidence. Their presence marks the attempt as an agent
 * send's, which a launch reads before any claim.
 */
export type ChatTurnLaunchAttemptAgentSend = NonNullable<
  PersistedCommandReceipt['agentSend']
>;

/**
 * CAN-9908: the provider-only hidden context of main's own send (a watcher
 * delivery's event payload), stored on its attempt at mint so its turn, a
 * queue drain included, adds it ahead of the prompt as main's turn does.
 */
export interface ChatTurnLaunchAttemptHiddenContext {
  readonly kind: 'canopy-watcher-event';
  readonly text: string;
}

const HIDDEN_CONTEXT_MAX = 200_000;

function isHiddenContext(
  value: unknown,
): value is ChatTurnLaunchAttemptHiddenContext {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    value.kind === 'canopy-watcher-event' &&
    typeof value.text === 'string' &&
    value.text.length > 0 &&
    value.text.length <= HIDDEN_CONTEXT_MAX
  );
}

/**
 * CAN-10760: whose work a message was when it was sent, by the daemon's own
 * records. A linked workspace's owner follows the selected organization, which
 * an app that claimed the daemon can change before a queued message runs.
 */
export type ChatTurnLaunchAttemptOwner =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly organizationId: string };

function isSentOwner(value: unknown): value is ChatTurnLaunchAttemptOwner {
  return (
    isRecord(value) &&
    (value.kind === 'personal' ||
      (value.kind === 'organization' && isValidId(value.organizationId)))
  );
}

export interface ChatTurnLaunchAttemptRecord {
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly chatId: string;
  readonly messageId: string;
  readonly eventNamespace: string;
  readonly state: ChatTurnLaunchAttemptState;
  /** The commit revision of the record's last transition. */
  readonly revision: number;
  /** The value-free launch settings stored at mint (Ruling 09:03 OQ-2). */
  readonly intent?: Readonly<Record<string, unknown>>;
  readonly queueEntryId?: string;
  /** CAN-9909 SO-1: an agent send's facts; see {@link ChatTurnLaunchAttemptAgentSend}. */
  readonly agentSend?: ChatTurnLaunchAttemptAgentSend;
  /** CAN-9908: see {@link ChatTurnLaunchAttemptHiddenContext}. */
  readonly hiddenContext?: ChatTurnLaunchAttemptHiddenContext;
  /** `daemon` custody only; absent when its owner was not known. */
  readonly sentOwner?: ChatTurnLaunchAttemptOwner;
  readonly claim?: {
    readonly launchRequestId: string;
    readonly intentDigest: string;
    readonly turnRunId: string;
  };
  /** A closed refusal reason, for `rejected` and `stopped`. */
  readonly reason?: string;
  /** The attempt-bound Stop that stopped it (D4-Stop); its replay key. */
  readonly stopRequestId?: string;
  /** D3, `parked` only: the waking turn it parked behind. */
  readonly blockingTurnId?: string;
  /** D3, `parked` only: the commit revision of its queue hand-back. */
  readonly queueRevision?: number;
  /** How the run ended, for `ended`. */
  readonly outcome?: ChatTurnRunOutcome;
}

export interface ChatTurnLaunchAttemptLedger {
  readonly version: 1;
  /** Every generation at or under it is spent. */
  readonly floor: number;
  readonly records: readonly ChatTurnLaunchAttemptRecord[];
}

/** The scope holds the maximum of in-flight claims: nothing can be evicted. */
export class ChatTurnLaunchAttemptsSaturatedError extends Error {}

/** The recovery index holds a ledger this build cannot read: fail closed. */
export class ChatTurnLaunchAttemptsUnreadableError extends Error {}

const generation = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;

// The wire envelope permits extension fields. Only the evidence main knows
// how to revalidate can be accepted or recovered as a pending agent send.
const senderFields = CoreChatMessageSendAgentSendSchema.shape;
const originId = z.string().refine(isValidId);
const senderFacts = z.strictObject({
  hiddenContext: senderFields.hiddenContext,
  provenance: z.strictObject({
    ...senderFields.provenance.shape,
    botModeOrigins: z.unknown().optional(),
    agentOrigin: z
      .strictObject({
        projectId: originId,
        worktreeId: originId,
        chatId: originId,
      })
      .optional(),
    automationContinuation: z.literal(true).optional(),
  }),
});

export function isChatTurnAgentSend(
  value: unknown,
  messageId: string,
): value is ChatTurnLaunchAttemptAgentSend {
  const parsed = senderFacts.safeParse(value);
  if (!parsed.success) return false;
  const {
    acceptedInputId,
    botModeOrigins,
    sender,
    owner,
    agentOrigin,
    automationContinuation,
  } = parsed.data.provenance;
  if (
    acceptedInputId !== messageId ||
    !isValidId(acceptedInputId) ||
    parseBotModeOrigins(botModeOrigins).kind === 'garbled'
  )
    return false;
  const accepted = parseChatAgentSentInfo({
    sender,
    chatTitle: '',
    projectLabel: '',
  })?.sender;
  if (
    !accepted ||
    accepted.kind === 'cloud_chat' ||
    Object.keys(sender).length !== Object.keys(accepted).length
  )
    return false;
  if (
    accepted.kind !== 'pipeline' &&
    (agentOrigin !== undefined || automationContinuation !== undefined)
  )
    return false;
  const ownerKeys = Object.keys(owner).length;
  if (accepted.kind === 'bot')
    return isBotId(accepted.botId) && owner.kind === 'none' && ownerKeys === 1;
  return (
    isAgentSenderProjectOwner(owner) &&
    ownerKeys === (owner.kind === 'organization' ? 2 : 1)
  );
}

function isRecordEntry(value: unknown): value is ChatTurnLaunchAttemptRecord {
  if (!isRecord(value)) return false;
  const claim = value.claim;
  return (
    text(value.attemptRef) &&
    generation(value.admissionGeneration) &&
    value.admissionGeneration >= 1 &&
    text(value.chatId) &&
    text(value.messageId) &&
    text(value.eventNamespace) &&
    generation(value.revision) &&
    (CHAT_TURN_LAUNCH_ATTEMPT_STATES as readonly unknown[]).includes(
      value.state,
    ) &&
    (value.intent === undefined || isRecord(value.intent)) &&
    (value.queueEntryId === undefined || text(value.queueEntryId)) &&
    // A garbled agent send's facts make the ledger unreadable: fail closed.
    (value.agentSend === undefined ||
      isChatTurnAgentSend(value.agentSend, value.messageId)) &&
    // A garbled hidden context makes the ledger unreadable: fail closed.
    (value.hiddenContext === undefined ||
      isHiddenContext(value.hiddenContext)) &&
    // A garbled owner makes the ledger unreadable: fail closed.
    (value.sentOwner === undefined || isSentOwner(value.sentOwner)) &&
    (value.reason === undefined || text(value.reason)) &&
    (value.stopRequestId === undefined || text(value.stopRequestId)) &&
    (value.blockingTurnId === undefined || text(value.blockingTurnId)) &&
    (value.queueRevision === undefined || generation(value.queueRevision)) &&
    // A parked record names its queue row, its blocker and its claim.
    (value.state !== 'parked' ||
      (text(value.queueEntryId) &&
        text(value.blockingTurnId) &&
        generation(value.queueRevision) &&
        claim !== undefined)) &&
    (value.outcome === undefined ||
      (CHAT_TURN_RUN_OUTCOMES as readonly unknown[]).includes(value.outcome)) &&
    (claim === undefined ||
      (isRecord(claim) &&
        text(claim.launchRequestId) &&
        text(claim.intentDigest) &&
        text(claim.turnRunId)))
  );
}

/** The ledger, or undefined when the value is not one this build reads. */
export function readChatTurnLaunchAttemptLedger(
  value: unknown,
): ChatTurnLaunchAttemptLedger | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !generation(value.floor) ||
    !Array.isArray(value.records) ||
    value.records.length > CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE ||
    !value.records.every(isRecordEntry)
  )
    return undefined;
  return value as unknown as ChatTurnLaunchAttemptLedger;
}

/**
 * A transaction's copy-on-write view of the scope's ledger. `put` stages a
 * record; the backend installs the staged ledger in the same commit, and a
 * transaction that staged one commits even without chat mutations.
 */
export class ChatTurnLaunchAttemptsView {
  private records: ChatTurnLaunchAttemptRecord[];
  private spentFloor: number;
  private changed = false;
  private readonly unreadable: boolean;

  public constructor(
    stored: unknown,
    /** The revision this transaction commits as. */
    private readonly revision: number,
  ) {
    const ledger =
      stored === undefined
        ? { version: 1 as const, floor: 0, records: [] }
        : readChatTurnLaunchAttemptLedger(stored);
    this.unreadable = ledger === undefined;
    this.records = [...(ledger?.records ?? [])];
    this.spentFloor = ledger?.floor ?? 0;
  }

  public get dirty(): boolean {
    return this.changed;
  }

  public get floor(): number {
    this.assertReadable();
    return this.spentFloor;
  }

  public find(attemptRef: string): ChatTurnLaunchAttemptRecord | undefined {
    this.assertReadable();
    return this.records.find((record) => record.attemptRef === attemptRef);
  }

  /** The newest attempt for one user message. */
  public forMessage(
    chatId: string,
    messageId: string,
  ): ChatTurnLaunchAttemptRecord | undefined {
    this.assertReadable();
    let newest: ChatTurnLaunchAttemptRecord | undefined;
    for (const record of this.records)
      if (
        record.chatId === chatId &&
        record.messageId === messageId &&
        (!newest || record.admissionGeneration > newest.admissionGeneration)
      )
        newest = record;
    return newest;
  }

  /** The next unspent generation, never at or under the floor. */
  public nextGeneration(): number {
    this.assertReadable();
    return (
      Math.max(
        this.spentFloor,
        ...this.records.map((record) => record.admissionGeneration),
      ) + 1
    );
  }

  /** Stages a new record or a transition of an existing one. */
  public put(
    record: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
  ): ChatTurnLaunchAttemptRecord {
    this.assertReadable();
    const staged = { ...record, revision: this.revision };
    const index = this.records.findIndex(
      (existing) => existing.attemptRef === record.attemptRef,
    );
    if (index >= 0) this.records[index] = staged;
    else {
      if (record.admissionGeneration <= this.spentFloor)
        throw new ChatTurnLaunchAttemptsUnreadableError(
          'A launch attempt cannot reuse a spent generation.',
        );
      if (this.records.length >= CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE) {
        // Evict the oldest attempt that is not mid-claim, nor a parked
        // row no later generation has superseded yet (D3).
        let oldest = -1;
        this.records.forEach((candidate, at) => {
          if (
            candidate.state !== 'claimed' &&
            (candidate.state !== 'parked' ||
              this.forMessage(candidate.chatId, candidate.messageId) !==
                candidate) &&
            (oldest < 0 ||
              candidate.admissionGeneration <
                (this.records[oldest]?.admissionGeneration ?? 0))
          )
            oldest = at;
        });
        const evicted = this.records[oldest];
        if (!evicted)
          throw new ChatTurnLaunchAttemptsSaturatedError(
            'Every launch attempt of this scope is mid-claim.',
          );
        this.spentFloor = Math.max(
          this.spentFloor,
          evicted.admissionGeneration,
        );
        this.records.splice(oldest, 1);
      }
      this.records.push(staged);
    }
    this.changed = true;
    return staged;
  }

  public toLedger(): ChatTurnLaunchAttemptLedger {
    this.assertReadable();
    return { version: 1, floor: this.spentFloor, records: [...this.records] };
  }

  private assertReadable(): void {
    if (this.unreadable)
      throw new ChatTurnLaunchAttemptsUnreadableError(
        'The chat turn launch attempts are unreadable.',
      );
  }
}
