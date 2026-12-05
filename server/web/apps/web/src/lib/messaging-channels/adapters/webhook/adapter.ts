// ---------------------------------------------------------------------------
// The personal webhook adapter (CAN-9006).
//
// The webhook has no app to post to: what the core "posts" for a message is
// kept for the caller, who reads it from the status endpoint, and is also
// delivered to the callback URL when one was given. So the credential the
// core reads for a realm (a token's external id) is a post port bound to
// that token, which the composition injects; this adapter never touches the
// database. Every post is keyed: a repeated post with the same key is the
// same post, which makes the core's keyed read-back exact.
//
// There is no ingress here. A message arrives through the send endpoint,
// which authenticates the bearer token itself and then records the message
// through the core's trusted record-once path.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type {
  ChannelAdapter,
  ChannelCallResult,
  ChannelCapabilities,
  ChannelCopy,
  ChannelFindResult,
  ChannelReplyTarget,
} from '@/lib/messaging-channels/core/contract';
import { WEBHOOK_REPLY_BODY_MAX } from './copy';

/** What the webhook can do. */
export const WEBHOOK_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  // One conversation per caller-chosen conversation ID; no threads.
  threads: 'none',
  // Only the token's holder sends and reads.
  groups: false,
  // The caller sends its own context; there is no history to read.
  historyRead: false,
  editMessages: true,
  maxMessageChars: WEBHOOK_REPLY_BODY_MAX,
  workingIndicator: 'none',
};

/** The token is the link. */
export const WEBHOOK_CHANNEL_LINK_FLOW = 'token' as const;

/** What a post is, for the status endpoint and the callback. */
export type WebhookPostKind =
  | 'reply'
  | 'result'
  | 'approval'
  | 'status'
  | 'greeting';

/** A post port's failure: `not_found` is permanent, the rest are retried. */
export const WEBHOOK_POST_NOT_FOUND = 'not_found';

export type WebhookPostResult =
  | { readonly ok: true; readonly ref: string }
  | { readonly ok: false; readonly error: string };

export type WebhookPostFind =
  | { readonly found: true; readonly ref: string; readonly text: string }
  | { readonly found: false }
  | { readonly error: string };

/**
 * Where one token's posts are kept. `messageId` is the public message id
 * (the reply target's `messageId`); a message another token sent answers
 * `not_found`. `put` with a key that exists changes nothing and answers the
 * existing post. The port classifies the key into a {@link WebhookPostKind}.
 */
export interface WebhookPostPort {
  put(input: {
    readonly messageId: string;
    readonly key: string | null;
    readonly text: string;
  }): Promise<WebhookPostResult>;
  find(messageId: string, key: string): Promise<WebhookPostFind>;
  edit(
    messageId: string,
    ref: string,
    text: string,
  ): Promise<WebhookPostResult>;
}

/** The webhook's credential: the token's own post port. */
export interface WebhookCredential {
  readonly posts: WebhookPostPort;
}

const OK_NONE: ChannelCallResult = { ok: true, ref: null };

function callResult(result: WebhookPostResult): ChannelCallResult {
  return result.ok
    ? { ok: true, ref: result.ref }
    : { ok: false, error: result.error };
}

/** A status's key: the same text for the same message is the same post. */
function privateKey(text: string): string {
  return `status-${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 48)}`;
}

function put(
  credential: WebhookCredential,
  target: ChannelReplyTarget,
  text: string,
  key: string | null,
): Promise<ChannelCallResult> {
  return credential.posts
    .put({ messageId: target.messageId, key, text })
    .then(callResult, () => ({ ok: false, error: 'store_failed' }));
}

async function find(
  credential: WebhookCredential,
  target: ChannelReplyTarget,
  key: string,
): Promise<WebhookPostFind> {
  try {
    return await credential.posts.find(target.messageId, key);
  } catch {
    return { error: 'store_failed' };
  }
}

const isNotFound = (error: string): boolean => error === WEBHOOK_POST_NOT_FOUND;

/** The webhook adapter, worded for the worker's brand. */
export function createWebhookAdapter(
  copy: ChannelCopy,
): ChannelAdapter<WebhookCredential> {
  return {
    id: 'webhook',
    capabilities: WEBHOOK_CHANNEL_CAPABILITIES,
    linking: WEBHOOK_CHANNEL_LINK_FLOW,
    prepareText: (raw) => raw.trim(),
    copy,
    dispatch: {
      postPrivate: (credential, target, text) =>
        put(credential, target, text, privateKey(text)),
      postKeyed: (credential, target, text, key) =>
        put(credential, target, text, key),
      findKeyed: async (credential, target, key) => {
        const found = await find(credential, target, key);
        if ('error' in found) return { error: found.error };
        return found.found ? 'found' : 'not_found';
      },
      mark: async () => OK_NONE,
      setWorking: async () => OK_NONE,
      classifyFailure: (error) =>
        isNotFound(error) ? 'permanent' : 'transient',
      isWorkingUnavailable: () => true,
    },
    reply: {
      postKeyed: (credential, target, text, key) =>
        put(credential, target, text, key),
      findPosted: async (
        credential,
        target,
        key,
      ): Promise<ChannelFindResult> => {
        const found = await find(credential, target, key);
        if ('error' in found) return { error: found.error };
        return found.found
          ? { found: true, ref: found.ref, text: found.text }
          : { found: false };
      },
      editPosted: (credential, target, ref, text) =>
        credential.posts
          .edit(target.messageId, ref, text)
          .then(callResult, () => ({ ok: false, error: 'store_failed' })),
      clearPending: async () => OK_NONE,
      endWorking: async () => OK_NONE,
      isUnknownDelivery: () => false,
      isPermanent: isNotFound,
      isPermanentEdit: isNotFound,
      isWorkingUnavailable: () => true,
    },
  };
}
