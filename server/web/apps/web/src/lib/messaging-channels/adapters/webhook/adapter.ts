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

export const WEBHOOK_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  threads: 'none',
  groups: false,
  historyRead: false,
  editMessages: true,
  maxMessageChars: WEBHOOK_REPLY_BODY_MAX,
  workingIndicator: 'none',
};

export const WEBHOOK_CHANNEL_LINK_FLOW = 'token' as const;

export type WebhookPostKind =
  | 'reply'
  | 'result'
  | 'approval'
  | 'status'
  | 'greeting';

export const WEBHOOK_POST_NOT_FOUND = 'not_found';

export type WebhookPostResult =
  | { readonly ok: true; readonly ref: string }
  | { readonly ok: false; readonly error: string };

export type WebhookPostFind =
  | { readonly found: true; readonly ref: string; readonly text: string }
  | { readonly found: false }
  | { readonly error: string };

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

export interface WebhookCredential {
  readonly posts: WebhookPostPort;
}

const OK_NONE: ChannelCallResult = { ok: true, ref: null };

function callResult(result: WebhookPostResult): ChannelCallResult {
  return result.ok
    ? { ok: true, ref: result.ref }
    : { ok: false, error: result.error };
}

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
