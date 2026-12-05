// ---------------------------------------------------------------------------
// The Discord adapter's calls (CAN-9007): the channel core's dispatch and
// reply egress over Discord's REST API. Every call returns a typed result
// and never throws.
//
// Where things go (addresses in `./text.ts`):
// - A mention at a server channel's top level: the first post or "working"
//   signal opens a public thread on the mention, and every post goes in that
//   thread. Where Discord won't open one there, posts reply to the mention in
//   its channel instead.
// - A mention inside a thread: posts reply to it in that thread.
// - A DM: posts reply to it in the DM.
// - `/ask`: the interaction was acknowledged as "thinking" at once. While its
//   token lasts (Discord's 15 minutes, less a margin), the first visible post
//   fills that response in. After that, or once it was filled, a post is an
//   ordinary bot message in the conversation.
//
// Statuses and setup notices are for the sender alone. Discord has no
// ephemeral messages outside interactions, so in a server they go to the
// sender's DMs; for `/ask` they are an ephemeral follow-up, and the
// "thinking" response is removed. Nothing is posted publicly when that fails.
//
// Idempotency: every keyed post carries a nonce derived from its key with
// `enforce_nonce`, so Discord returns the message it already made instead of
// posting twice. Discord checks the nonce only for "the past few minutes", so
// this covers the immediate retry and the core's own retries (seconds to a
// couple of minutes apart); a redelivery after that window could post again.
// A post whose answer was lost is retried once at once with the same nonce
// and otherwise reported as transient, so the core's retry sends the same
// nonce again. An `/ask` response takes no nonce, so the post that fills it
// in claims it by key first (`claimOriginal`): a retry of that post finds
// its own claim, and any other post goes to the conversation. Discord keeps
// no key a later read could find, so keyed read-backs answer
// `readback_unsupported`, which is permanent: the core then never re-sends an
// ambiguous post.
//
// Edits: the core edits a post only for work tracking's status card, which
// reads the card back first. The channel tables don't track work
// (`trackingEnabled: false` in `core/channel-workers.ts`), so Discord never
// reaches `editPosted` today. When tracking comes to the channel tables, the
// card needs an edit path without a keyed read-back, and `editPosted` must
// learn where each ref was posted (a thread, the channel when no thread could
// open, or an `/ask` response).
// ---------------------------------------------------------------------------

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

/** What a Discord call needs, read per realm by the composition. */
export interface DiscordCredential {
  readonly botToken: string;
  readonly applicationId: string;
  /** The bot's user id, whose mentions are removed from the text. */
  readonly botUserId: string;
  /**
   * The `/ask` interaction's token while Discord still takes it, else null.
   * Never rejects.
   */
  interactionToken(interactionId: string): Promise<string | null>;
  /**
   * Claims the `/ask` response for one post, so only that post fills it in:
   * `claimed` the first time, `mine` when this key claimed it before,
   * `taken` when another post did, `error` when the claim can't be read.
   * Never rejects.
   */
  claimOriginal(
    interactionId: string,
    key: string,
  ): Promise<DiscordOriginalClaim>;
}

/** Which post may fill in an `/ask` response. */
export type DiscordOriginalClaim = 'claimed' | 'mine' | 'taken' | 'error';

/** The error a keyed read-back answers: Discord keeps no key to find. */
export const DISCORD_READBACK_UNSUPPORTED = 'readback_unsupported';

/** Discord's "a thread has already been created for this message". */
const THREAD_ALREADY_CREATED = 160_004;
/** Discord's message flags: ephemeral, and a deferred response's loading. */
const FLAG_EPHEMERAL = 1 << 6;
const FLAG_LOADING = 1 << 7;
/** A thread with no new messages archives after a day. */
const THREAD_AUTO_ARCHIVE_MINUTES = 1_440;
const THREAD_NAME_MAX = 100;

const PENDING_REACTION = encodeURIComponent('👀');
const STOPPED_REACTION = encodeURIComponent('✋');

export interface DiscordEgressOptions {
  readonly fetch: DiscordFetch;
  /** The name of a thread the bot opens on a mention. */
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

/** A failure a retry with the same nonce may fix. */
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

/** Never pings anyone but `users`. */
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

/** The Discord adapter's dispatch and reply egress. */
export function createDiscordEgress(options: DiscordEgressOptions): {
  readonly dispatch: ChannelDispatchEgress<DiscordCredential>;
  readonly reply: ChannelReplyEgress<DiscordCredential>;
} {
  const rest = (
    request: Parameters<typeof discordRest>[1],
  ): Promise<DiscordRestResult> => discordRest(options.fetch, request);

  const bot = (credential: DiscordCredential) =>
    ({ kind: 'bot', token: credential.botToken }) as const;

  /** A message in `channel`; a nonce makes it safe to send twice. */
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
    // The answer was lost: the same nonce can't post twice.
    if (body.key !== undefined && isLostAnswer(result)) result = await send();
    return result.ok ? ok(snowflakeField(result.body, 'id')) : failed(result);
  }

  /**
   * Opens the public thread on a top-level mention. Answers whether posts
   * go in the thread; false when Discord won't open one in that channel.
   */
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
    // No threads here (an announcement channel, missing permission): the
    // posts reply in the channel instead.
    return { ok: true, inThread: false };
  }

  /** Where a non-interaction post goes, opening the thread first. */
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

  /** The deferred response's own message: still "thinking", and its id. */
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

  /** A visible post for the target, keyed. */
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
        // This post filled the response in before, though its answer was
        // lost: done. A response that can't be read (gone, or the token
        // refused) proves nothing, so the post goes to the conversation.
        if (claim === 'mine' && !original.loading && original.id !== null)
          return ok(original.id);
        if (original.loading) {
          // An edit: repeating it with the same text is safe.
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
      // Past the token's 15 minutes, or the response is another post's: an
      // ordinary bot message in the conversation.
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

  /** A post only the sender sees. */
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
      // The public "thinking" response has nothing left to say.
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
    // In a server: the sender's DMs, never the channel.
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
    // An interaction has no message to react to.
    if (channel === null) return ok(null);
    const result = await rest({
      method,
      path: `/channels/${channel}/messages/${target.messageId}/reactions/${emoji}/@me`,
      auth: bot(credential),
    });
    if (result.ok) return ok(null);
    // Removing a reaction that is gone already is success.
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
      // `/ask` already shows "thinking".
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
    // Typing stops on its own.
    endWorking: () => Promise.resolve(ok(null)),
    // A lost answer is retried with the same nonce, never read back.
    isUnknownDelivery: () => false,
    isPermanent,
    isPermanentEdit: isPermanent,
    isWorkingUnavailable,
  };

  return { dispatch, reply };
}
