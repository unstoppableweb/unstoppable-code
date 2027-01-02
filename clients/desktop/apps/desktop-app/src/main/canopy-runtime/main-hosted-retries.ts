import type {
  AgentProviderType,
  ChatSendMessageRequest,
  TransientRetryStateSnapshotEntry,
} from '@canopy/desktop-shared/types';
import type { RetryAccount } from '../services/main-hosted-retry-account';

interface RetryChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface RetryMessage extends RetryChat {
  readonly userMessageId: string;
}

export type TurnAccounts = (provider: AgentProviderType) => RetryAccount;

export interface MainHostedRetries {
  readonly snapshot: () => TransientRetryStateSnapshotEntry[];
  readonly end: (
    chat: RetryChat,
    reason: string,
    userMessageId?: string,
  ) => boolean;
  readonly turnOpened: (message: RetryMessage) => void;
  readonly readAccounts: () => Promise<TurnAccounts>;
  readonly turnEnded: (message: RetryMessage, outcome: string) => void;
}

export interface HeldTurn {
  readonly userMessageId?: string;
  readonly inputs?: readonly ChatSendMessageRequest[];
  readonly ranOnOwnLogin?: AgentProviderType;
  readonly accounts?: Promise<TurnAccounts>;
}

export class RetryNotRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryNotRunError';
  }
}

export class RetrySupersededError extends Error {
  constructor() {
    super('The chat moved on before the automatic retry was sent.');
    this.name = 'RetrySupersededError';
  }
}

interface RetrySend {
  readonly assertWanted: () => void;
  readonly noteSent: () => void;
}

let retries: MainHostedRetries | undefined;
let readHeldTurn: (chat: RetryChat) => HeldTurn | undefined = () => undefined;
const sends = new Map<string, RetrySend>();

const messageKey = ({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: RetryMessage): string =>
  JSON.stringify([projectId, worktreeId, chatId, userMessageId]);

export function bindMainHostedRetries(
  bound: MainHostedRetries | undefined,
): void {
  retries = bound;
}

export function mainHostedRetries(): MainHostedRetries | undefined {
  return retries;
}

export function bindHeldTurn(read: typeof readHeldTurn): void {
  readHeldTurn = read;
}

export function heldTurn(chat: RetryChat): HeldTurn | undefined {
  return readHeldTurn(chat);
}

export function retrySendOf(message: RetryMessage): RetrySend | undefined {
  return sends.get(messageKey(message));
}

export async function withRetrySend(
  message: RetryMessage,
  isWanted: () => boolean,
  send: () => Promise<void>,
): Promise<void> {
  const key = messageKey(message);
  let sent = false;
  sends.set(key, {
    assertWanted: () => {
      if (!isWanted()) throw new RetrySupersededError();
    },
    noteSent: () => {
      sent = true;
    },
  });
  try {
    await send();
  } finally {
    sends.delete(key);
  }
  if (!sent) throw new RetryNotRunError('The message was not accepted.');
}

const OTHER_SENDER_FIELDS = [
  'remoteInput',
  'admittedApproval',
  'agentSent',
  'agentSenderProvenance',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'routedBotModeOrigins',
  'managedDelegationDeliveryId',
  'internalRow',
  'watcherFired',
  'watcherDeliveryId',
  'autoResume',
  'resumesInterruptedTurn',
  'automationName',
  'automationDispatch',
  'nativeAutomationRunInputId',
  'nativeAutomationScheduleId',
  'turnOverride',
  'quickTurn',
  'packageOverlay',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

const PERSONS_HIDDEN_CONTEXTS: ReadonlySet<string | undefined> = new Set([
  undefined,
  'file-comment-instructions',
  'plan-explore-comment-instructions',
  'code-review-comment-instructions',
  'live-share-quote',
]);

export function withoutEmptyBotOrigins(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  return Array.isArray(request.botModeOrigins) &&
    request.botModeOrigins.length === 0
    ? { ...request, botModeOrigins: undefined }
    : request;
}

export function isPersonsOwnInput(
  request: ChatSendMessageRequest,
  isRetry: boolean,
): boolean {
  const facts = isRetry ? withoutEmptyBotOrigins(request) : request;
  return (
    (isRetry || (request.initiationSource ?? 'user') === 'user') &&
    (request.turnSource ?? 'person') === 'person' &&
    PERSONS_HIDDEN_CONTEXTS.has(request.hiddenContext?.kind) &&
    OTHER_SENDER_FIELDS.every((field) => facts[field] === undefined)
  );
}
