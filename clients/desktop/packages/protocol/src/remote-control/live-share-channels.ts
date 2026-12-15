import { z } from 'zod';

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

export const LiveShareHelloResultSchema = z.strictObject({
  kind: z.enum(['worktree', 'coworkEntry']),
  title: z.string().min(1).max(256),
  /**
   * How many people are watching now (D15). A count only: no viewer learns
   * another viewer's grant.
   */
  viewing: z.number().int().min(0),
});
export type LiveShareHelloResult = z.output<typeof LiveShareHelloResultSchema>;

export const LiveShareFrameEventSchema = z.strictObject({
  subscriptionId,
  frame: z.unknown(),
});

export const LiveShareEndedEventSchema = z.strictObject({
  reason: z.enum(['removed', 'unavailable']),
});
