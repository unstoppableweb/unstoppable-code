// ---------------------------------------------------------------------------
// Channel ingress (CAN-7605, generalized by CAN-9003): record each message
// once with its text encrypted, then announce it with an IDs-only job.
//
// One row per channel event key: a provider retry of the same delivery
// inserts nothing. The text is kept as an envelope-encrypted secret whose AAD
// binds it to the row's key, so a row's ciphertext cannot be replayed under
// another event. A publish that fails or runs past its deadline leaves the
// row pending for the sweeper, which republishes it; the endpoint still
// answers success, so the provider doesn't retry what it can't fix.
//
// `recordChannelEvent` records a normalized message on the channel tables;
// `receiveChannelWebhook` is the generic endpoint for an adapter with a
// `ChannelIngress`, and `receiveTrustedChannelEvent` takes a message a
// trusted worker already verified. Slack's endpoint keeps its own intake on
// its own tables and publishes through `publishJobAndStamp`.
// ---------------------------------------------------------------------------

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

/** The publish ceiling for one job at ingress; the sweeper does the rest. */
export const CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS = 1_500;

export const CHANNEL_DISPATCH_JOB_SCHEMA_VERSION = 1;

/**
 * The longest message text the core records, in UTF-16 code units. Well
 * above any chat app's own limit (Slack's is 40,000 characters), so only an
 * adapter bug reaches it.
 */
export const CHANNEL_EVENT_TEXT_MAX = 65_536;

/**
 * The most files one message may name: `file_count` is a 32-bit `Int`
 * column, so a larger count would fail the insert, and a retry can't fix it.
 */
export const CHANNEL_EVENT_FILE_COUNT_MAX = 2_147_483_647;

/** The dispatch job body: IDs only, never text. */
export interface ChannelDispatchJobBody extends ChannelEventKey {
  readonly schemaVersion: typeof CHANNEL_DISPATCH_JOB_SCHEMA_VERSION;
  readonly eventType: string;
}

/** The reply job body: IDs only, never text. */
export interface ChannelReplyJobBody extends ChannelEventKey {
  readonly schemaVersion: typeof CHANNEL_DISPATCH_JOB_SCHEMA_VERSION;
}

function textAadOf(key: ChannelEventKey): string {
  return ['channel-event', key.channel, key.realm, key.eventKey].join(
    AAD_FIELD_SEPARATOR,
  );
}

/**
 * Encrypts a message's text for its row. Empty text is stored as `null`.
 * The key's fields must be channel identifiers, which exclude the AAD
 * separator.
 */
export function encryptChannelEventText(
  key: ChannelEventKey,
  text: string,
): { textEnc: string | null; keyVersion: string | null } {
  if (text.length === 0) return { textEnc: null, keyVersion: null };
  const { envelope, keyVersion } = encryptSecret(text, textAadOf(key));
  return { textEnc: envelope, keyVersion };
}

/**
 * Decrypts a row's text, in memory only, for the dispatch worker. Throws on
 * a missing key or an envelope that belongs to another event.
 */
export function decryptChannelEventText(
  key: ChannelEventKey,
  textEnc: string,
  keyVersion: string,
): string {
  return decryptSecret(textEnc, keyVersion, textAadOf(key));
}

const TIMED_OUT = Symbol('timed-out');

/**
 * - `published`: the job was published and the row stamped.
 * - `deferred`: publishing is disabled, failed or passed the deadline; the
 *   row stays pending (a late success still stamps it).
 * - `stamp_failed`: the job was published but the stamp failed; the row
 *   stays pending and will be republished.
 */
export type ChannelPublishOutcome = 'published' | 'deferred' | 'stamp_failed';

/**
 * Publishes one IDs-only job with a deadline and stamps the row once the
 * publish is acknowledged. Never rejects: a failed stamp is reported through
 * `onStampFailed` and leaves the row for the sweeper.
 */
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
  // Started inside the chain, so a publish that throws synchronously reads
  // as failed like one that rejects.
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
    // A late success still stamps; `stamp` never rejects.
    void publishing.then((status) =>
      status === 'published' ? stamp() : undefined,
    );
    return 'deferred';
  }
  if (first !== 'published') return 'deferred';
  return (await stamp()) ? 'published' : 'stamp_failed';
}

/** A message row on the channel-neutral tables, text encrypted. */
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
  /** Whether the channel takes messages for this realm right now. */
  isEnabled(message: InboundMessage): Promise<boolean>;
  now(): Date;
  onStampFailed(key: ChannelEventKey, error: unknown): void;
  /**
   * A failed enablement read or insert, which the caller retries. A hook
   * that throws is ignored, so ingress still answers with its outcome.
   */
  onIngressFailed(key: ChannelEventKey, error: unknown): void;
}

/** Reports an ingress failure; a throwing hook never escapes. */
function reportIngressFailed(
  deps: ChannelIngressDeps,
  key: ChannelEventKey,
  error: unknown,
): void {
  try {
    deps.onIngressFailed(key, error);
  } catch {
    // The caller still gets its typed error; a logger can't change that.
  }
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

/**
 * Whether a message can be recorded: every address field is a channel
 * identifier, the file count is a non-negative integer that fits its column,
 * the time is valid and the text fits. Checked before anything is read, so a
 * malformed message costs no enablement read and is never retried.
 */
function isWellFormed(message: InboundMessage): boolean {
  // A message whose shape can't even be checked is malformed too, never an
  // error that escapes ingress.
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

/**
 * Records one normalized message once and publishes its dispatch job.
 * Throws only when encryption or the insert fails, which the endpoint
 * answers with a retryable error.
 */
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
  // A provider retry: the original's publish, or the sweeper, announces it.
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

/**
 * Records a message a trusted worker already received and verified: a
 * gateway connection the web runs itself (Discord, CAN-9007), not an HTTP
 * request the core must authenticate. The caller is the trust boundary, so
 * this is only for in-process workers holding the app's credential; it
 * applies the same enablement check, well-formedness check and record-once
 * path as a webhook message.
 */
export async function receiveTrustedChannelEvent(
  message: InboundMessage,
  deps: ChannelIngressDeps,
): Promise<ChannelRecordOutcome | 'disabled' | 'error'> {
  // A malformed event is dropped before the enablement read: a retry can't
  // fix it, and a failed read would otherwise make it look retryable.
  if (!isWellFormed(message)) return 'malformed';
  // A failed enablement read or insert is a typed `error` the worker
  // retries, as the webhook answers it with a 500.
  try {
    if (!(await deps.isEnabled(message))) return 'disabled';
    return await recordChannelEvent(message, deps);
  } catch (error) {
    reportIngressFailed(deps, keyOf(message), error);
    return 'error';
  }
}

/** The endpoint's answer: a status, a body, and the outcome to log. */
export interface ChannelWebhookResponse {
  readonly status: 200 | 401 | 500;
  readonly body: string;
  readonly outcome: string;
}

/**
 * The generic webhook endpoint for an adapter with a `ChannelIngress`: an
 * unverified request touches nothing, a challenge is echoed, and a message
 * is recorded once while the channel is enabled. Everything a retry can't
 * fix answers 200.
 */
export async function receiveChannelWebhook(
  channel: ChannelId,
  ingress: ChannelIngress,
  headers: Headers,
  rawBody: string,
  deps: ChannelIngressDeps,
): Promise<ChannelWebhookResponse> {
  // A verifier that throws is a refusal, never a pass.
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
  // A body the adapter can't parse can't be fixed by a retry.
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
  // An adapter only records under its own channel's key.
  if (parsed.message.address.channel !== channel) {
    return { status: 200, body: '', outcome: 'ignored:wrong_channel' };
  }
  // A malformed message is dropped before the enablement read, as above.
  if (!isWellFormed(parsed.message)) {
    return { status: 200, body: '', outcome: 'ignored:malformed' };
  }
  // The enablement read and the insert may fail for a reason a retry fixes.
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
