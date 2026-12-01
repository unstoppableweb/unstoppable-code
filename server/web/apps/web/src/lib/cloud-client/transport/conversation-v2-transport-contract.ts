/** The conversation v2 transport's contract: bindings, results, frames, errors. */
import type {
  ConversationChangedEvent,
  ConversationCoreError,
  ConversationDiscoveryMetadata,
  ConversationRecoveryRequired,
  ConversationSendInput,
} from '@/lib/cloud/conversation-v2-wire';

export type ConversationAdapterKind = 'legacy' | 'conversation-v2';

export interface ConversationBinding extends ConversationDiscoveryMetadata {
  readonly chatId: string;
  readonly adapter: ConversationAdapterKind;
  readonly bindingGeneration: number;
}

export interface ConversationResult<T> {
  readonly binding: ConversationBinding;
  readonly value: T;
  /**
   * The server accepted the request on the chat's new current session, as
   * it declared (REG-3022 C3): `value` belongs to that session, not to
   * `binding`, which must be rediscovered before anything else is sent.
   */
  readonly rebound?: true;
}

export type ConversationTransportSendInput = ConversationSendInput & {
  readonly requestId?: string;
};

export interface ConversationStreamFrame {
  readonly binding: ConversationBinding;
  readonly event: string;
  readonly streamToken?: string;
  readonly payload: unknown;
  readonly changed?: ConversationChangedEvent;
}

/**
 * Marks a delivery the server accepted on the chat's new session (REG-3022
 * C3): delivered, not failed, and never sent again; its binding must be
 * rediscovered before anything else is sent.
 */
export const CONVERSATION_SESSION_REBOUND = 'conversation_session_rebound';

/**
 * Observer-only events (CAN-5654): the live stream dropped and the browser is
 * reconnecting it, or it is open again. They never reach the conversation.
 */
export const CONVERSATION_STREAM_CONNECTING = 'stream.connecting';
export const CONVERSATION_STREAM_OPEN = 'stream.open';

/** The queue read a command that may have landed is waiting for (CAN-7196). */
export interface QueueRead {
  /** Settles once a read of the queue after the command is in. */
  readonly shown: Promise<void>;
}

/** `error` as it stands, waiting for `queueRead` (CAN-7196). */
export function awaitingQueueRead(
  error: ConversationTransportError,
  queueRead: QueueRead,
): ConversationTransportError {
  return new ConversationTransportError(error.message, {
    status: error.status,
    retryable: error.retryable,
    uncertain: error.uncertain,
    unconfirmed: error.unconfirmed,
    holdGone: error.holdGone,
    stale: error.stale,
    queueRead,
    ...(error.code === undefined ? {} : { code: error.code }),
    ...(error.clientRequestId === undefined
      ? {}
      : { clientRequestId: error.clientRequestId }),
    ...(error.coreError === undefined ? {} : { coreError: error.coreError }),
    ...(error.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: error.retryAfterMs }),
  });
}

export class ConversationTransportError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly uncertain: boolean;
  /**
   * Whether the composer may say it couldn't confirm the write: its answer
   * never came, as opposed to a refusal the core answered (CAN-7196).
   * Defaults to `uncertain`.
   */
  readonly unconfirmed: boolean;
  /**
   * Whether Core refused this edit because its hold ended, which proves that
   * no attempt under its key landed or can: only then is a replay dropped
   * (CAN-7196).
   */
  readonly holdGone: boolean;
  /**
   * A command that may have landed whose queue isn't read again yet: nothing
   * goes again until a read is in (CAN-7196).
   */
  readonly queueRead?: QueueRead;
  readonly stale: boolean;
  readonly code?: string;
  readonly clientRequestId?: string;
  readonly coreError?: ConversationCoreError;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: {
      status?: number;
      retryable?: boolean;
      uncertain?: boolean;
      unconfirmed?: boolean;
      holdGone?: boolean;
      queueRead?: QueueRead;
      stale?: boolean;
      code?: string;
      clientRequestId?: string;
      coreError?: ConversationCoreError;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
    this.name = 'ConversationTransportError';
    this.status = options.status ?? 0;
    this.retryable = options.retryable ?? false;
    this.uncertain = options.uncertain ?? false;
    this.unconfirmed = options.unconfirmed ?? this.uncertain;
    this.holdGone = options.holdGone ?? false;
    if (options.queueRead !== undefined) this.queueRead = options.queueRead;
    this.stale = options.stale ?? false;
    this.code = options.code;
    this.clientRequestId = options.clientRequestId;
    this.coreError = options.coreError;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** One request attempt's deadline and the notice it ends with. */
export interface ConversationRequestBound {
  readonly timeoutMs: number;
  readonly timeoutNotice: string;
}

const EDIT_TIMEOUT_NOTICE = 'Editing request timed out';
const COMMAND_TIMEOUT_NOTICE = 'The request timed out. Try again.';

/**
 * Per-attempt deadlines: editing waits briefly, while cancel and Force can
 * wait on Core's lock and running-turn interrupt. A timeout is retryable and
 * does not establish that the command failed to execute.
 */
export function conversationRequestBound(
  kind: 'edit' | 'cancel' | 'promote' | 'hold',
): ConversationRequestBound {
  return kind === 'cancel' || kind === 'promote'
    ? { timeoutMs: 30_000, timeoutNotice: COMMAND_TIMEOUT_NOTICE }
    : { timeoutMs: 10_000, timeoutNotice: EDIT_TIMEOUT_NOTICE };
}

export interface ConversationStreamSink {
  onFrame(frame: ConversationStreamFrame): void;
  onRecoveryRequired(
    value: ConversationResult<ConversationRecoveryRequired>,
  ): void;
  onError(error: Error): void;
  /** The browser reconnects a dropped stream itself; this reports it. */
  onOpenChange?(open: boolean): void;
}

export function selectConversationAdapter<TLegacy, TV2>(
  binding: ConversationBinding,
  adapters: { readonly legacy: TLegacy; readonly conversationV2: TV2 },
): TLegacy | TV2 {
  return binding.protocolVersion === 2
    ? adapters.conversationV2
    : adapters.legacy;
}
