import 'server-only';
import type { PublishResult } from '@canopy/pubsub';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import type {
  ChannelId,
  ChannelIngress,
  ChannelIngressResult,
  ChannelVerifyResult,
  InboundMessage,
} from './contract';
import { isChannelIdentifier, type ChannelEventKey } from './ids';
import type {
  ChannelEventIngressStore,
  ChannelEventRecordFields,
} from './ports';

export const CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS = 1_500;

export const CHANNEL_DISPATCH_JOB_SCHEMA_VERSION = 1;

export const CHANNEL_EVENT_TEXT_MAX = 65_536;

export const CHANNEL_EVENT_FILE_COUNT_MAX = 2_147_483_647;

export interface ChannelDispatchJobBody extends ChannelEventKey {
  readonly schemaVersion: typeof CHANNEL_DISPATCH_JOB_SCHEMA_VERSION;
  readonly eventType: string;
}

export interface ChannelReplyJobBody extends ChannelEventKey {
  readonly schemaVersion: typeof CHANNEL_DISPATCH_JOB_SCHEMA_VERSION;
}

function textAadOf(key: ChannelEventKey): string {
  return ['channel-event', key.channel, key.realm, key.eventKey].join(
    AAD_FIELD_SEPARATOR,
  );
}

export function encryptChannelEventText(
  key: ChannelEventKey,
  text: string,
): { textEnc: string | null; keyVersion: string | null } {
  if (text.length === 0) return { textEnc: null, keyVersion: null };
  const { envelope, keyVersion } = encryptSecret(text, textAadOf(key));
  return { textEnc: envelope, keyVersion };
}

export function decryptChannelEventText(
  key: ChannelEventKey,
  textEnc: string,
  keyVersion: string,
): string {
  return decryptSecret(textEnc, keyVersion, textAadOf(key));
}

const TIMED_OUT = Symbol('timed-out');

export type ChannelPublishOutcome = 'published' | 'deferred' | 'stamp_failed';

export async function publishJobAndStamp<K>(input: {
  readonly key: K;
  readonly publish: () => Promise<PublishResult>;
  readonly markPublished: (key: K, at: Date) => Promise<void>;
  readonly deadlineMs: number;
  readonly now: () => Date;
  readonly onStampFailed: (error: unknown) => void;
}): Promise<ChannelPublishOutcome> {
  const stamp = async (): Promise<boolean> => {
    try {
      await input.markPublished(input.key, input.now());
      return true;
    } catch (error) {
      input.onStampFailed(error);
      return false;
    }
  };
  const publishing: Promise<PublishResult['status']> = Promise.resolve()
    .then(() => input.publish())
    .then(
      (result) => result.status,
      () => 'failed' as const,
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), input.deadlineMs);
  });
  const first = await Promise.race([publishing, deadline]);
  clearTimeout(timer);
  if (first === TIMED_OUT) {
    void publishing.then((status) =>
      status === 'published' ? stamp() : undefined,
    );
    return 'deferred';
  }
  if (first !== 'published') return 'deferred';
  return (await stamp()) ? 'published' : 'stamp_failed';
}

export interface ChannelEventRecord
  extends ChannelEventKey, ChannelEventRecordFields {
  readonly conversationId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderRealm: string | null;
  readonly enterpriseId: string | null;
}

export interface ChannelIngressDeps {
  readonly store: ChannelEventIngressStore<ChannelEventKey, ChannelEventRecord>;
  publishDispatch(job: ChannelDispatchJobBody): Promise<PublishResult>;
  isEnabled(message: InboundMessage): Promise<boolean>;
  now(): Date;
  onStampFailed(key: ChannelEventKey, error: unknown): void;
  onIngressFailed(key: ChannelEventKey, error: unknown): void;
}

function reportIngressFailed(
  deps: ChannelIngressDeps,
  key: ChannelEventKey,
  error: unknown,
): void {
  try {
    deps.onIngressFailed(key, error);
  } catch {}
}

function keyOf(message: InboundMessage): ChannelEventKey {
  return {
    channel: message.address.channel,
    realm: message.address.realm,
    eventKey: message.eventKey,
  };
}

export type ChannelRecordOutcome =
  | 'duplicate'
  | 'published'
  | 'publish_deferred'
  | 'malformed';

function isWellFormed(message: InboundMessage): boolean {
  try {
    return hasWellFormedFields(message);
  } catch {
    return false;
  }
}

function hasWellFormedFields(message: InboundMessage): boolean {
  const { address } = message;
  if (
    !Number.isSafeInteger(message.fileCount) ||
    message.fileCount < 0 ||
    message.fileCount > CHANNEL_EVENT_FILE_COUNT_MAX ||
    Number.isNaN(message.sentAt.getTime()) ||
    message.text.length > CHANNEL_EVENT_TEXT_MAX
  ) {
    return false;
  }
  return [
    message.eventKey,
    message.messageId,
    address.realm,
    address.conversationId,
    address.threadId,
    address.senderId,
    ...(message.senderRealm === undefined ? [] : [message.senderRealm]),
    ...(message.enterpriseId === undefined ? [] : [message.enterpriseId]),
  ].every(isChannelIdentifier);
}

export async function recordChannelEvent(
  message: InboundMessage,
  deps: ChannelIngressDeps,
): Promise<ChannelRecordOutcome> {
  if (!isWellFormed(message)) return 'malformed';
  const key = keyOf(message);
  const encrypted = encryptChannelEventText(key, message.text);
  const inserted = await deps.store.insert({
    ...key,
    kind: message.kind,
    eventTime: message.sentAt,
    conversationId: message.address.conversationId,
    threadId: message.address.threadId,
    messageId: message.messageId,
    senderId: message.address.senderId,
    senderRealm: message.senderRealm ?? null,
    enterpriseId: message.enterpriseId ?? null,
    ...encrypted,
    fileCount: message.fileCount,
    createdAt: deps.now(),
  });
  if (inserted === 'duplicate') return 'duplicate';
  const published = await publishJobAndStamp({
    key,
    publish: () =>
      deps.publishDispatch({
        schemaVersion: CHANNEL_DISPATCH_JOB_SCHEMA_VERSION,
        ...key,
        eventType: message.kind,
      }),
    markPublished: (k, at) => deps.store.markPublished(k, at),
    deadlineMs: CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS,
    now: () => deps.now(),
    onStampFailed: (error) => deps.onStampFailed(key, error),
  });
  return published === 'deferred' ? 'publish_deferred' : 'published';
}

export async function receiveTrustedChannelEvent(
  message: InboundMessage,
  deps: ChannelIngressDeps,
): Promise<ChannelRecordOutcome | 'disabled' | 'error'> {
  if (!isWellFormed(message)) return 'malformed';
  try {
    if (!(await deps.isEnabled(message))) return 'disabled';
    return await recordChannelEvent(message, deps);
  } catch (error) {
    reportIngressFailed(deps, keyOf(message), error);
    return 'error';
  }
}

export interface ChannelWebhookResponse {
  readonly status: 200 | 401 | 500;
  readonly body: string;
  readonly outcome: string;
}

export async function receiveChannelWebhook(
  channel: ChannelId,
  ingress: ChannelIngress,
  headers: Headers,
  rawBody: string,
  deps: ChannelIngressDeps,
): Promise<ChannelWebhookResponse> {
  let verified: ChannelVerifyResult;
  try {
    verified = ingress.verify(headers, rawBody);
  } catch {
    verified = { ok: false, reason: 'verify_failed' };
  }
  if (!verified.ok) {
    return {
      status: 401,
      body: '',
      outcome: `unauthorized:${verified.reason}`,
    };
  }
  let parsed: ChannelIngressResult;
  try {
    parsed = ingress.parse(rawBody);
  } catch {
    parsed = { kind: 'ignored', reason: 'malformed' };
  }
  switch (parsed.kind) {
    case 'challenge':
      return { status: 200, body: parsed.body, outcome: 'challenge' };
    case 'ignored':
      return { status: 200, body: '', outcome: `ignored:${parsed.reason}` };
    case 'message':
      break;
  }
  if (parsed.message.address.channel !== channel) {
    return { status: 200, body: '', outcome: 'ignored:wrong_channel' };
  }
  if (!isWellFormed(parsed.message)) {
    return { status: 200, body: '', outcome: 'ignored:malformed' };
  }
  let recorded: ChannelRecordOutcome;
  try {
    if (!(await deps.isEnabled(parsed.message))) {
      return { status: 200, body: '', outcome: 'ignored:disabled' };
    }
    recorded = await recordChannelEvent(parsed.message, deps);
  } catch (error) {
    reportIngressFailed(deps, keyOf(parsed.message), error);
    return { status: 500, body: '', outcome: 'error' };
  }
  return {
    status: 200,
    body: '',
    outcome: recorded === 'malformed' ? 'ignored:malformed' : recorded,
  };
}
