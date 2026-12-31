import { z } from 'zod';
import { LIVE_SHARE_HOST_MAX_VIEWERS } from '../live-share';

export const LIVE_SHARE_SESSION_METHODS = {
  hello: 'liveShare.hello',
  call: 'liveShare.call',
  subscribe: 'liveShare.subscribe',
  unsubscribe: 'liveShare.unsubscribe',
  follow: 'liveShare.follow',
} as const;

export const LIVE_SHARE_SESSION_EVENTS = {
  frame: 'liveShare.frame',
  presence: 'liveShare.presence',
  ended: 'liveShare.ended',
} as const;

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
  instructions: {
    'core.liveShareComment.viewer.create': 1,
    'core.liveShareComment.viewer.delete': 1,
  },
  streams: {
    'core.liveShareTranscript.events': 1,
    'core.liveShareHost.files.watch': 1,
    'core.liveShareComment.viewer.events': 1,
    'core.liveShareHost.layout.watch': 1,
    'core.liveShareComment.viewer.here': 1,
  },
} as const;

export type LiveShareViewerQuery =
  keyof (typeof LIVE_SHARE_VIEWER_OPERATIONS)['queries'];
export type LiveShareViewerInstruction =
  keyof (typeof LIVE_SHARE_VIEWER_OPERATIONS)['instructions'];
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

export const LIVE_SHARE_SESSION_ERROR_CODES = {
  unknownOperation: 'liveShare.unknownOperation',
  notAdmitted: 'liveShare.notAdmitted',
  tooManyStreams: 'liveShare.tooManyStreams',
  unavailable: 'liveShare.unavailable',
  notFound: 'liveShare.notFound',
} as const;

export const LIVE_SHARE_MAX_STREAMS_PER_SESSION = 16;

const subscriptionId = z.string().min(1).max(64);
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

export const LIVE_SHARE_HELLO_FEATURES = {
  entryName: 'entry-name',
  identity: 'identity',
  serves: 'serves',
  layout: 'layout',
  tunnel: 'tunnel',
  byteRange: 'byte-range',
  room: 'room',
  context: 'context',
} as const;

export const LIVE_SHARE_SERVED_FEATURES = [
  LIVE_SHARE_HELLO_FEATURES.layout,
  LIVE_SHARE_HELLO_FEATURES.tunnel,
  LIVE_SHARE_HELLO_FEATURES.byteRange,
  LIVE_SHARE_HELLO_FEATURES.room,
  LIVE_SHARE_HELLO_FEATURES.context,
] as const;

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

export const LiveShareHelloParamsSchema = z.object({
  features: z.array(z.string().max(64)).max(16).optional(),
});

export function liveShareHelloAsks(params: unknown, feature: string): boolean {
  const parsed = LiveShareHelloParamsSchema.safeParse(params);
  return parsed.success && (parsed.data.features ?? []).includes(feature);
}

export const LiveShareHelloResultSchema = z.strictObject({
  kind: z.enum(['worktree', 'coworkEntry']),
  title: z.string().min(1).max(256),
  entryName: z.string().min(1).max(256).optional(),
  serves: z.array(z.string().min(1).max(64)).max(16).optional(),
  viewing: z.number().int().min(0),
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
