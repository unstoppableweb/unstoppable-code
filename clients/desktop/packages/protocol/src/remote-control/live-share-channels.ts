import { z } from 'zod';
import { LIVE_SHARE_HOST_MAX_VIEWERS } from '../live-share';

/**
 * The live-share viewer session (CAN-10120, docs/live-share.md): the whole
 * surface a viewer's desktop may use on the owner's computer. It is its own
 * session, reached only over a live-share relay route and admitted only by
 * grant (D3), never by pairing, `pairedControllers` or a controller mode.
 * It shares no list with Remote Control: no IPC channel, no One Window
 * capability and no bridge window is reachable from it.
 *
 * Rules:
 * - An operation joins `LIVE_SHARE_VIEWER_OPERATIONS` in its own reviewed
 *   change. Reads join, and a viewer's own messages in a shared chat
 *   (`core.liveShareComment.viewer.*`, CAN-10119), which are comments kept
 *   apart from the transcript and never reach the agent. A viewer never
 *   sends to the agent, stops, approves, edits, runs or opens a terminal.
 * - The host forwards each call to core with the relay's attestation and
 *   never with anything the viewer sent about itself.
 * - Additive only: a host that predates an operation answers
 *   `liveShare.unknownOperation`.
 */

/** Session request methods a viewer may send. */
export const LIVE_SHARE_SESSION_METHODS = {
  /** Opens the view: the share's scope and who is watching. */
  hello: 'liveShare.hello',
  /** One read from `LIVE_SHARE_VIEWER_OPERATIONS` queries. */
  call: 'liveShare.call',
  /** Opens one stream from `LIVE_SHARE_VIEWER_OPERATIONS` streams. */
  subscribe: 'liveShare.subscribe',
  unsubscribe: 'liveShare.unsubscribe',
  /**
   * Whether this viewer follows the owner's view now (CAN-10565). Presence
   * only: the owner's list marks who follows. Served to a session whose
   * hello asked for {@link LIVE_SHARE_HELLO_FEATURES.layout}.
   */
  follow: 'liveShare.follow',
} as const;

/** Session events the host sends. */
export const LIVE_SHARE_SESSION_EVENTS = {
  /** A frame of an open stream. */
  frame: 'liveShare.frame',
  /** Who is watching changed. */
  presence: 'liveShare.presence',
  /** Access ended: the grant was removed, or the share or entry is gone. */
  ended: 'liveShare.ended',
} as const;

/**
 * What a viewer may call, with the version the host serves. `liveShare.call`
 * takes a query or one of the comment instructions; a host that predates
 * an operation answers `liveShare.unknownOperation`.
 */
export const LIVE_SHARE_VIEWER_OPERATIONS = {
  queries: {
    'core.liveShareTranscript.chats.list': 1,
    'core.liveShareTranscript.page': 1,
    'core.liveShareHost.files.roots': 1,
    'core.liveShareHost.files.directory': 1,
    'core.liveShareHost.files.read': 1,
    'core.liveShareHost.files.readRange': 1,
    'core.liveShareComment.viewer.list': 1,
  },
  /** A viewer's own comments only (CAN-10119). */
  instructions: {
    'core.liveShareComment.viewer.create': 1,
    'core.liveShareComment.viewer.delete': 1,
  },
  streams: {
    'core.liveShareTranscript.events': 1,
    'core.liveShareHost.files.watch': 1,
    'core.liveShareComment.viewer.events': 1,
    /** The owner's panel layout, to follow (CAN-10565). */
    'core.liveShareHost.layout.watch': 1,
    /**
     * Held while the viewer shows a chat (CAN-10563): who is in which chat.
     * Opened only on a host whose hello says it serves room mode.
     */
    'core.liveShareComment.viewer.here': 1,
  },
} as const;

export type LiveShareViewerQuery =
  keyof (typeof LIVE_SHARE_VIEWER_OPERATIONS)['queries'];
export type LiveShareViewerInstruction =
  keyof (typeof LIVE_SHARE_VIEWER_OPERATIONS)['instructions'];
/** What `liveShare.call` serves. */
export type LiveShareViewerCall =
  | LiveShareViewerQuery
  | LiveShareViewerInstruction;
export type LiveShareViewerStream =
  keyof (typeof LIVE_SHARE_VIEWER_OPERATIONS)['streams'];

export function isLiveShareViewerQuery(
  operation: string,
): operation is LiveShareViewerQuery {
  return Object.prototype.hasOwnProperty.call(
    LIVE_SHARE_VIEWER_OPERATIONS.queries,
    operation,
  );
}

export function isLiveShareViewerInstruction(
  operation: string,
): operation is LiveShareViewerInstruction {
  return Object.prototype.hasOwnProperty.call(
    LIVE_SHARE_VIEWER_OPERATIONS.instructions,
    operation,
  );
}

/** Whether `liveShare.call` serves this operation at this version. */
export function isLiveShareViewerCall(
  operation: string,
  version: number,
): operation is LiveShareViewerCall {
  if (isLiveShareViewerQuery(operation))
    return LIVE_SHARE_VIEWER_OPERATIONS.queries[operation] === version;
  if (isLiveShareViewerInstruction(operation))
    return LIVE_SHARE_VIEWER_OPERATIONS.instructions[operation] === version;
  return false;
}

export function isLiveShareViewerStream(
  operation: string,
): operation is LiveShareViewerStream {
  return Object.prototype.hasOwnProperty.call(
    LIVE_SHARE_VIEWER_OPERATIONS.streams,
    operation,
  );
}

/** Error codes a viewer session answers with. */
export const LIVE_SHARE_SESSION_ERROR_CODES = {
  unknownOperation: 'liveShare.unknownOperation',
  notAdmitted: 'liveShare.notAdmitted',
  tooManyStreams: 'liveShare.tooManyStreams',
  /** The owner's computer isn't hosting live shares now. */
  unavailable: 'liveShare.unavailable',
  /** The chat, file or folder asked for is not there (any more). */
  notFound: 'liveShare.notFound',
} as const;

/** Streams one viewer session may hold open at once. */
export const LIVE_SHARE_MAX_STREAMS_PER_SESSION = 16;

const subscriptionId = z.string().min(1).max(64);
/** Params a viewer sends: the host replaces `viewer` with the attestation. */
const viewerParams = z.record(z.string(), z.unknown());

export const LiveShareCallParamsSchema = z.strictObject({
  operation: z.string().min(1).max(128),
  version: z.number().int().min(1),
  params: viewerParams,
});
export type LiveShareCallParams = z.output<typeof LiveShareCallParamsSchema>;

export const LiveShareSubscribeParamsSchema = z.strictObject({
  subscriptionId,
  operation: z.string().min(1).max(128),
  version: z.number().int().min(1),
  params: viewerParams,
});
export type LiveShareSubscribeParams = z.output<
  typeof LiveShareSubscribeParamsSchema
>;

export const LiveShareUnsubscribeParamsSchema = z.strictObject({
  subscriptionId,
});

/**
 * What a viewer's hello may ask for beyond the original reply (CAN-10561).
 * The original reply is a strict object, so a host adds a field only when
 * the viewer's hello names it: a viewer on an earlier version never asks, and
 * a host on an earlier version ignores the params and answers as before.
 */
export const LIVE_SHARE_HELLO_FEATURES = {
  /** The entry's own name (`entryName`), beside its row title. */
  entryName: 'entry-name',
  /**
   * Who the share's people are (`people`, CAN-10562): each accepted
   * person's name, avatar and whether they're outside the organization.
   */
  identity: 'identity',
  /**
   * Asks the host to say which of the asked features it serves, in
   * `serves` (CAN-10565). The features below are such features.
   */
  serves: 'serves',
  /** The owner's layout stream and `liveShare.follow` (CAN-10565). */
  layout: 'layout',
  /** Tunnel streams to the entry's own dev servers (CAN-10565). */
  tunnel: 'tunnel',
  /**
   * `core.liveShareHost.files.readRange`, so the viewer renders PDF, Office
   * files and video (CAN-10565, part 2).
   */
  byteRange: 'byte-range',
  /**
   * Room mode (CAN-10563): the host serves `core.liveShareComment.viewer.here`
   * and marks the owner's own room messages `byOwner` for this viewer. A
   * viewer that doesn't ask reads the owner's messages as ordinary ones.
   */
  room: 'room',
  /**
   * The entry's context row (CAN-10739): the owner's layout frames carry
   * `context` (its pull request, CI and lines changed) for this viewer. A
   * viewer that doesn't ask gets frames without it.
   */
  context: 'context',
} as const;

/** The hello features a host may list in `serves`. */
export const LIVE_SHARE_SERVED_FEATURES = [
  LIVE_SHARE_HELLO_FEATURES.layout,
  LIVE_SHARE_HELLO_FEATURES.tunnel,
  LIVE_SHARE_HELLO_FEATURES.byteRange,
  LIVE_SHARE_HELLO_FEATURES.room,
  LIVE_SHARE_HELLO_FEATURES.context,
] as const;

/**
 * One person on the share as a viewer's hello carries them (CAN-10562): an
 * accepted person's registered name and avatar, by `key`
 * (`liveSharePersonKey` of the share id and the email the owner entered for
 * their grant, which their messages were recorded under). Never an email or
 * a grant id: a viewer matches a message's author by hashing its recorded
 * email. A pending invite, or a person who hasn't opened the share yet,
 * isn't listed. The owner's computer is another account's, so a viewer loads
 * `image` only from its own web's account-avatar URL prefix.
 */
export const LiveShareHelloPersonSchema = z.strictObject({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  name: z.string().trim().min(1).max(256).optional(),
  image: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  external: z.boolean(),
});
export type LiveShareHelloPerson = z.output<typeof LiveShareHelloPersonSchema>;

/** A viewer's hello params; loose, so later features add fields. */
export const LiveShareHelloParamsSchema = z.object({
  features: z.array(z.string().max(64)).max(16).optional(),
});

/** Whether a viewer's hello params ask for `feature`. */
export function liveShareHelloAsks(params: unknown, feature: string): boolean {
  const parsed = LiveShareHelloParamsSchema.safeParse(params);
  return parsed.success && (parsed.data.features ?? []).includes(feature);
}

export const LiveShareHelloResultSchema = z.strictObject({
  kind: z.enum(['worktree', 'coworkEntry']),
  /** The entry's title as the owner sees it on their row. */
  title: z.string().min(1).max(256),
  /**
   * The worktree's own name ("tarsier"), sent only to a viewer whose hello
   * asked for {@link LIVE_SHARE_HELLO_FEATURES.entryName}.
   */
  entryName: z.string().min(1).max(256).optional(),
  /**
   * Which of the features the viewer's hello asked for this host serves,
   * sent only to a viewer whose hello asked for
   * {@link LIVE_SHARE_HELLO_FEATURES.serves} (CAN-10565). A host that
   * predates it never sends it, and the viewer then uses none of them.
   */
  serves: z.array(z.string().min(1).max(64)).max(16).optional(),
  /**
   * How many people are watching now (D15). A count only: no viewer learns
   * another viewer's grant.
   */
  viewing: z.number().int().min(0),
  /**
   * The share's accepted people, sent only to a viewer whose hello asked
   * for {@link LIVE_SHARE_HELLO_FEATURES.identity} (CAN-10562).
   */
  // Each entry is checked on its own (LiveShareHelloPersonSchema), so a
  // person a later host describes differently is dropped, never the hello.
  people: z.array(z.unknown()).max(LIVE_SHARE_HOST_MAX_VIEWERS).optional(),
});
export type LiveShareHelloResult = z.output<typeof LiveShareHelloResultSchema>;

export const LiveShareFrameEventSchema = z.strictObject({
  subscriptionId,
  frame: z.unknown(),
});

export const LiveShareFollowParamsSchema = z.strictObject({
  following: z.boolean(),
});

export const LiveShareEndedEventSchema = z.strictObject({
  reason: z.enum(['removed', 'unavailable']),
});
