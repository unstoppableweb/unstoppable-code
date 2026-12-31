import type {
  ConversationChangedEvent,
  ConversationCoreError,
  ConversationDiscoveryMetadata,
  ConversationHistoryPage,
  ConversationSendInput,
  ConversationSnapshot,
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
  readonly rebound?: true;
}

export type ConversationRead = Promise<
  ConversationResult<ConversationSnapshot | ConversationHistoryPage>
>;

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

export const CONVERSATION_SESSION_REBOUND = 'conversation_session_rebound';

export const CONVERSATION_STREAM_CONNECTING = 'stream.connecting';
export const CONVERSATION_STREAM_OPEN = 'stream.open';

export interface QueueRead {
  readonly shown: Promise<boolean>;
}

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
  readonly unconfirmed: boolean;
  readonly holdGone: boolean;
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

export interface ConversationRequestBound {
  readonly timeoutMs: number;
  readonly timeoutNotice: string;
}

const EDIT_TIMEOUT_NOTICE = 'Editing request timed out';
const COMMAND_TIMEOUT_NOTICE = 'The request timed out. Try again.';

export function conversationRequestBound(
  kind: 'edit' | 'cancel' | 'promote' | 'hold',
): ConversationRequestBound {
  return kind === 'cancel' || kind === 'promote'
    ? { timeoutMs: 30_000, timeoutNotice: COMMAND_TIMEOUT_NOTICE }
    : { timeoutMs: 10_000, timeoutNotice: EDIT_TIMEOUT_NOTICE };
}

export function selectConversationAdapter<TLegacy, TV2>(
  binding: ConversationBinding,
  adapters: { readonly legacy: TLegacy; readonly conversationV2: TV2 },
): TLegacy | TV2 {
  return binding.protocolVersion === 2
    ? adapters.conversationV2
    : adapters.legacy;
}
