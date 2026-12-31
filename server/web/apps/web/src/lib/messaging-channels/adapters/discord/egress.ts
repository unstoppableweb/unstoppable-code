import {
  CHANNEL_RATE_LIMITED,
  type ChannelCallResult,
  type ChannelDispatchEgress,
  type ChannelFailureClass,
  type ChannelReplyEgress,
  type ChannelReplyTarget,
} from '@/lib/messaging-channels/core/contract';
import {
  discordRest,
  snowflakeField,
  type DiscordFetch,
  type DiscordRestResult,
} from './rest';
import {
  discordNonce,
  interactionIdOf,
  isDirectTarget,
  messageChannelOf,
  needsThread,
  replyChannelOf,
  replyReferenceOf,
} from './text';

export interface DiscordCredential {
  readonly botToken: string;
  readonly applicationId: string;
  readonly botUserId: string;
  interactionToken(interactionId: string): Promise<string | null>;
  claimOriginal(
    interactionId: string,
    key: string,
  ): Promise<DiscordOriginalClaim>;
}

export type DiscordOriginalClaim = 'claimed' | 'mine' | 'taken' | 'error';

export const DISCORD_READBACK_UNSUPPORTED = 'readback_unsupported';

const THREAD_ALREADY_CREATED = 160_004;
const FLAG_EPHEMERAL = 1 << 6;
const FLAG_LOADING = 1 << 7;
const THREAD_AUTO_ARCHIVE_MINUTES = 1_440;
const THREAD_NAME_MAX = 100;

const PENDING_REACTION = encodeURIComponent('👀');
const STOPPED_REACTION = encodeURIComponent('✋');

export interface DiscordEgressOptions {
  readonly fetch: DiscordFetch;
  readonly threadName: string;
}

function ok(ref: string | null): ChannelCallResult {
  return { ok: true, ref };
}

function failed(result: DiscordRestResult): ChannelCallResult {
  if (result.ok) return ok(null);
  return {
    ok: false,
    error: result.error,
    ...(result.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: result.retryAfterMs }),
  };
}

function isTransientError(error: string): boolean {
  return (
    error === CHANNEL_RATE_LIMITED ||
    error === 'network' ||
    error === 'timeout' ||
    /^http_5\d\d/.test(error)
  );
}

function isLostAnswer(result: DiscordRestResult): boolean {
  return (
    !result.ok &&
    (result.error === 'network' ||
      result.error === 'timeout' ||
      (result.status !== null && result.status >= 500))
  );
}

function allowedMentions(users: readonly string[]): unknown {
  return { parse: [], users: [...users], replied_user: false };
}

function mentionedUsers(target: ChannelReplyTarget, text: string): string[] {
  return text.startsWith(`<@${target.senderId}>`) ? [target.senderId] : [];
}

export function classifyDiscordFailure(error: string): ChannelFailureClass {
  if (error === DISCORD_READBACK_UNSUPPORTED) return 'permanent';
  return isTransientError(error) ? 'transient' : 'permanent';
}

export function createDiscordEgress(options: DiscordEgressOptions): {
  readonly dispatch: ChannelDispatchEgress<DiscordCredential>;
  readonly reply: ChannelReplyEgress<DiscordCredential>;
} {
  const rest = (
    request: Parameters<typeof discordRest>[1],
  ): Promise<DiscordRestResult> => discordRest(options.fetch, request);

  const bot = (credential: DiscordCredential) =>
    ({ kind: 'bot', token: credential.botToken }) as const;

  async function postMessage(
    credential: DiscordCredential,
    channel: string,
    body: {
      readonly content: string;
      readonly mentions: readonly string[];
      readonly key?: string;
      readonly reference?: string | null;
    },
  ): Promise<ChannelCallResult> {
    const payload = {
      content: body.content,
      allowed_mentions: allowedMentions(body.mentions),
      ...(body.key === undefined
        ? {}
        : { nonce: discordNonce(body.key), enforce_nonce: true }),
      ...(body.reference === undefined || body.reference === null
        ? {}
        : {
            message_reference: {
              message_id: body.reference,
              fail_if_not_exists: false,
            },
          }),
    };
    const send = (): Promise<DiscordRestResult> =>
      rest({
        method: 'POST',
        path: `/channels/${channel}/messages`,
        auth: bot(credential),
        body: payload,
      });
    let result = await send();
    if (body.key !== undefined && isLostAnswer(result)) result = await send();
    return result.ok ? ok(snowflakeField(result.body, 'id')) : failed(result);
  }

  async function ensureThread(
    credential: DiscordCredential,
    target: ChannelReplyTarget,
  ): Promise<
    { readonly ok: true; readonly inThread: boolean } | ChannelCallResult
  > {
    const result = await rest({
      method: 'POST',
      path: `/channels/${target.conversationId}/messages/${target.messageId}/threads`,
      auth: bot(credential),
      body: {
        name: options.threadName.slice(0, THREAD_NAME_MAX),
        auto_archive_duration: THREAD_AUTO_ARCHIVE_MINUTES,
      },
    });
    if (result.ok || result.code === THREAD_ALREADY_CREATED)
      return { ok: true, inThread: true };
    if (isTransientError(result.error)) return failed(result);
    return { ok: true, inThread: false };
  }

  async function placeOf(
    credential: DiscordCredential,
    target: ChannelReplyTarget,
  ): Promise<
    | {
        readonly ok: true;
        readonly channel: string;
        readonly reference: string | null;
      }
    | ChannelCallResult
  > {
    if (needsThread(target)) {
      const thread = await ensureThread(credential, target);
      if (!('inThread' in thread)) return thread;
      return thread.inThread
        ? { ok: true, channel: target.threadId, reference: null }
        : {
            ok: true,
            channel: target.conversationId,
            reference: target.messageId,
          };
    }
    return {
      ok: true,
      channel: replyChannelOf(target),
      reference: replyReferenceOf(target),
    };
  }

  async function readOriginal(
    credential: DiscordCredential,
    token: string,
  ): Promise<
    | {
        readonly loading: boolean;
        readonly id: string | null;
      }
    | ChannelCallResult
  > {
    const result = await rest({
      method: 'GET',
      path: `/webhooks/${credential.applicationId}/${token}/messages/@original`,
      auth: { kind: 'none' },
    });
    if (!result.ok)
      return isTransientError(result.error)
        ? failed(result)
        : { loading: false, id: null };
    if (typeof result.body !== 'object' || result.body === null)
      return { loading: false, id: null };
    const flags: unknown = Reflect.get(result.body, 'flags');
    return {
      loading: typeof flags === 'number' && (flags & FLAG_LOADING) !== 0,
      id: snowflakeField(result.body, 'id'),
    };
  }

  async function postVisible(
    credential: DiscordCredential,
    target: ChannelReplyTarget,
    text: string,
    key: string,
  ): Promise<ChannelCallResult> {
    const mentions = mentionedUsers(target, text);
    const interactionId = interactionIdOf(target.messageId);
    if (interactionId !== null) {
      const token = await credential.interactionToken(interactionId);
      const claim =
        token === null
          ? 'taken'
          : await credential.claimOriginal(interactionId, key);
      if (claim === 'error') return { ok: false, error: 'network' };
      if (token !== null && claim !== 'taken') {
        const original = await readOriginal(credential, token);
        if (!('loading' in original)) return original;
        if (claim === 'mine' && !original.loading && original.id !== null)
          return ok(original.id);
        if (original.loading) {
          const edited = await rest({
            method: 'PATCH',
            path: `/webhooks/${credential.applicationId}/${token}/messages/@original`,
            auth: { kind: 'none' },
            body: {
              content: text,
              allowed_mentions: allowedMentions(mentions),
            },
          });
          if (edited.ok) return ok(snowflakeField(edited.body, 'id'));
          if (isTransientError(edited.error)) return failed(edited);
        }
      }
      return postMessage(credential, replyChannelOf(target), {
        content: text,
        mentions,
        key,
      });
    }
    const place = await placeOf(credential, target);
    if (!('channel' in place)) return place;
    return postMessage(credential, place.channel, {
      content: text,
      mentions,
      key,
      reference: place.reference,
    });
  }

  async function postPrivate(
    credential: DiscordCredential,
    target: ChannelReplyTarget,
    text: string,
  ): Promise<ChannelCallResult> {
    const interactionId = interactionIdOf(target.messageId);
    if (interactionId !== null) {
      const token = await credential.interactionToken(interactionId);
      if (token === null) return { ok: false, error: 'interaction_expired' };
      if (isDirectTarget(target)) {
        const edited = await rest({
          method: 'PATCH',
          path: `/webhooks/${credential.applicationId}/${token}/messages/@original`,
          auth: { kind: 'none' },
          body: { content: text, allowed_mentions: allowedMentions([]) },
        });
        return edited.ok
          ? ok(snowflakeField(edited.body, 'id'))
          : failed(edited);
      }
      const followUp = await rest({
        method: 'POST',
        path: `/webhooks/${credential.applicationId}/${token}`,
        auth: { kind: 'none' },
        body: {
          content: text,
          flags: FLAG_EPHEMERAL,
          allowed_mentions: allowedMentions([]),
        },
      });
      if (!followUp.ok) return failed(followUp);
      await rest({
        method: 'DELETE',
        path: `/webhooks/${credential.applicationId}/${token}/messages/@original`,
        auth: { kind: 'none' },
      });
      return ok(snowflakeField(followUp.body, 'id'));
    }
    if (isDirectTarget(target)) {
      return postMessage(credential, target.conversationId, {
        content: text,
        mentions: [],
        reference: target.messageId,
      });
    }
    const opened = await rest({
      method: 'POST',
      path: '/users/@me/channels',
      auth: bot(credential),
      body: { recipient_id: target.senderId },
    });
    if (!opened.ok) return failed(opened);
    const dm = snowflakeField(opened.body, 'id');
    if (dm === null) return { ok: false, error: 'dm_unavailable' };
    return postMessage(credential, dm, { content: text, mentions: [] });
  }

  async function react(
    credential: DiscordCredential,
    target: ChannelReplyTarget,
    emoji: string,
    method: 'PUT' | 'DELETE',
  ): Promise<ChannelCallResult> {
    const channel = messageChannelOf(target);
    if (channel === null) return ok(null);
    const result = await rest({
      method,
      path: `/channels/${channel}/messages/${target.messageId}/reactions/${emoji}/@me`,
      auth: bot(credential),
    });
    if (result.ok) return ok(null);
    if (method === 'DELETE' && result.status === 404) return ok(null);
    return failed(result);
  }

  const isPermanent = (error: string): boolean =>
    classifyDiscordFailure(error) === 'permanent';
  const isWorkingUnavailable = (error: string): boolean =>
    error.startsWith('http_403') || error === 'interaction_expired';

  const dispatch: ChannelDispatchEgress<DiscordCredential> = {
    postPrivate: (credential, target, text) =>
      postPrivate(credential, target, text),
    postKeyed: (credential, target, text, key) =>
      postVisible(credential, target, text, key),
    findKeyed: () => Promise.resolve({ error: DISCORD_READBACK_UNSUPPORTED }),
    mark: (credential, target, mark) =>
      react(
        credential,
        target,
        mark === 'pending' ? PENDING_REACTION : STOPPED_REACTION,
        'PUT',
      ),
    setWorking: async (credential, target) => {
      if (interactionIdOf(target.messageId) !== null) return ok(null);
      const place = await placeOf(credential, target);
      if (!('channel' in place)) return place;
      const typing = await rest({
        method: 'POST',
        path: `/channels/${place.channel}/typing`,
        auth: bot(credential),
      });
      return typing.ok ? ok(null) : failed(typing);
    },
    classifyFailure: classifyDiscordFailure,
    isWorkingUnavailable,
  };

  const reply: ChannelReplyEgress<DiscordCredential> = {
    postKeyed: (credential, target, text, key) =>
      postVisible(credential, target, text, key),
    findPosted: () => Promise.resolve({ error: DISCORD_READBACK_UNSUPPORTED }),
    editPosted: async (credential, target, ref, text) => {
      const interactionId = interactionIdOf(target.messageId);
      const token =
        interactionId === null
          ? null
          : await credential.interactionToken(interactionId);
      const result = await rest(
        token === null
          ? {
              method: 'PATCH',
              path: `/channels/${replyChannelOf(target)}/messages/${ref}`,
              auth: bot(credential),
              body: { content: text, allowed_mentions: allowedMentions([]) },
            }
          : {
              method: 'PATCH',
              path: `/webhooks/${credential.applicationId}/${token}/messages/${ref}`,
              auth: { kind: 'none' },
              body: { content: text, allowed_mentions: allowedMentions([]) },
            },
      );
      return result.ok ? ok(ref) : failed(result);
    },
    clearPending: (credential, target) =>
      react(credential, target, PENDING_REACTION, 'DELETE'),
    endWorking: () => Promise.resolve(ok(null)),
    isUnknownDelivery: () => false,
    isPermanent,
    isPermanentEdit: isPermanent,
    isWorkingUnavailable,
  };

  return { dispatch, reply };
}
