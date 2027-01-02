import { z } from 'zod';

export const LIVE_SHARE_LAYOUT_MAX_TABS = 128;
export const LIVE_SHARE_LAYOUT_MAX_DEPTH = 18;
export const LIVE_SHARE_LAYOUT_MAX_NODES = 256;
export const LIVE_SHARE_LAYOUT_MAX_CHILDREN = 32;
export const LIVE_SHARE_LAYOUT_MAX_URL_LENGTH = 4096;

export const LIVE_SHARE_FILE_VIEW_MODES = [
  'raw',
  'preview',
  'table',
  'diff',
] as const;
export type LiveShareFileViewMode = (typeof LIVE_SHARE_FILE_VIEW_MODES)[number];

const panelId = z.string().min(1).max(512);
const groupId = z.string().min(1).max(512);
const entityId = z.string().min(1).max(256);
const size = z.number().finite().nonnegative();
const orientation = z.union([z.literal(0), z.literal(1)]);

export const LiveShareOwnerLayoutTabSchema = z.discriminatedUnion('kind', [
  z.strictObject({ panelId, kind: z.literal('chat'), chatId: entityId }),
  z.strictObject({
    panelId,
    kind: z.literal('file'),
    path: z.string().min(1).max(4096),
    viewMode: z.enum(LIVE_SHARE_FILE_VIEW_MODES).optional(),
    dirty: z.boolean(),
  }),
  z.strictObject({ panelId, kind: z.literal('file-explorer') }),
  z.strictObject({
    panelId,
    kind: z.literal('browser'),
    url: z.string().max(LIVE_SHARE_LAYOUT_MAX_URL_LENGTH),
  }),
]);
export type LiveShareOwnerLayoutTab = z.output<
  typeof LiveShareOwnerLayoutTabSchema
>;

export interface LiveShareOwnerLayoutLeaf {
  readonly type: 'leaf';
  readonly groupId: string;
  readonly tabs: readonly LiveShareOwnerLayoutTab[];
  readonly activePanelId: string | null;
  readonly size: number;
}
export interface LiveShareOwnerLayoutBranch {
  readonly type: 'branch';
  readonly children: readonly LiveShareOwnerLayoutNode[];
  readonly size: number;
}
export type LiveShareOwnerLayoutNode =
  | LiveShareOwnerLayoutLeaf
  | LiveShareOwnerLayoutBranch;

const OwnerLeafSchema = z.strictObject({
  type: z.literal('leaf'),
  groupId,
  tabs: z.array(LiveShareOwnerLayoutTabSchema).max(LIVE_SHARE_LAYOUT_MAX_TABS),
  activePanelId: panelId.nullable(),
  size,
});

function ownerNodeSchema(depth: number): z.ZodType<LiveShareOwnerLayoutNode> {
  let node: z.ZodType<LiveShareOwnerLayoutNode> = OwnerLeafSchema;
  for (let level = 1; level < depth; level += 1)
    node = z.union([
      OwnerLeafSchema,
      z.strictObject({
        type: z.literal('branch'),
        children: z.array(node).max(LIVE_SHARE_LAYOUT_MAX_CHILDREN),
        size,
      }),
    ]);
  return node;
}

export const LiveShareOwnerLayoutNodeSchema = ownerNodeSchema(
  LIVE_SHARE_LAYOUT_MAX_DEPTH,
);

const checkStatus = z.enum([
  'passing',
  'failing',
  'pending',
  'neutral',
  'none',
]);
const count = z.number().int().min(0).max(1_000_000_000);

export const LiveShareEntryContextSchema = z.strictObject({
  pullRequest: z
    .strictObject({
      label: z
        .string()
        .regex(/^(?:PR #\d{1,10}|\d{1,4} PRs?|Pull request)$/)
        .optional(),
      state: z.enum(['open', 'merged', 'closed', 'draft']),
      checkStatus: checkStatus.optional(),
      ciStatus: checkStatus.optional(),
      reviewStatus: z
        .enum(['approved', 'changes_requested', 'pending', 'none'])
        .optional(),
      isMergeReady: z.boolean().optional(),
      hasConflicts: z.boolean().optional(),
      inMergeQueue: z.boolean().optional(),
      unresolvedCommentCount: count.optional(),
    })
    .nullable(),
  diff: z.strictObject({ insertions: count, deletions: count }).nullable(),
});
export type LiveShareEntryContext = z.output<
  typeof LiveShareEntryContextSchema
>;

export const LiveShareOwnerLayoutSchema = z.strictObject({
  root: LiveShareOwnerLayoutNodeSchema,
  orientation,
  activeGroupId: groupId.nullable(),
  maximizedGroupId: groupId.nullable(),
  context: LiveShareEntryContextSchema.optional(),
});
export type LiveShareOwnerLayout = z.output<typeof LiveShareOwnerLayoutSchema>;

const viewerId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const LiveShareBrowserTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('external'),
    url: z.string().min(1).max(LIVE_SHARE_LAYOUT_MAX_URL_LENGTH),
  }),
  z.strictObject({
    kind: z.literal('dev-server'),
    url: z.string().min(1).max(LIVE_SHARE_LAYOUT_MAX_URL_LENGTH),
    port: z.number().int().min(1).max(65535),
  }),
  z.strictObject({
    kind: z.literal('file'),
    fileRootId: z.string().min(1).max(512),
    relativePath: z.string().min(1).max(4096),
  }),
]);
export type LiveShareBrowserTarget = z.output<
  typeof LiveShareBrowserTargetSchema
>;

export const LiveShareLayoutTabSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    tabId: viewerId,
    kind: z.literal('chat'),
    chatId: entityId,
  }),
  z.strictObject({
    tabId: viewerId,
    kind: z.literal('file'),
    fileRootId: z.string().min(1).max(512),
    relativePath: z.string().min(1).max(4096),
    viewMode: z.enum(LIVE_SHARE_FILE_VIEW_MODES).optional(),
    dirty: z.boolean(),
  }),
  z.strictObject({ tabId: viewerId, kind: z.literal('file-explorer') }),
  z.strictObject({
    tabId: viewerId,
    kind: z.literal('browser'),
    target: LiveShareBrowserTargetSchema,
  }),
]);
export type LiveShareLayoutTab = z.output<typeof LiveShareLayoutTabSchema>;

export interface LiveShareLayoutLeaf {
  readonly type: 'leaf';
  readonly groupId: string;
  readonly tabs: readonly LiveShareLayoutTab[];
  readonly activeTabId: string | null;
  readonly size: number;
}
export interface LiveShareLayoutBranch {
  readonly type: 'branch';
  readonly children: readonly LiveShareLayoutNode[];
  readonly size: number;
}
export type LiveShareLayoutNode = LiveShareLayoutLeaf | LiveShareLayoutBranch;

const ViewerLeafSchema = z.strictObject({
  type: z.literal('leaf'),
  groupId: viewerId,
  tabs: z
    .array(LiveShareLayoutTabSchema)
    .min(1)
    .max(LIVE_SHARE_LAYOUT_MAX_TABS),
  activeTabId: viewerId.nullable(),
  size,
});

function viewerNodeSchema(depth: number): z.ZodType<LiveShareLayoutNode> {
  let node: z.ZodType<LiveShareLayoutNode> = ViewerLeafSchema;
  for (let level = 1; level < depth; level += 1)
    node = z.union([
      ViewerLeafSchema,
      z.strictObject({
        type: z.literal('branch'),
        children: z.array(node).min(2).max(LIVE_SHARE_LAYOUT_MAX_CHILDREN),
        size,
      }),
    ]);
  return node;
}

export const LiveShareLayoutNodeSchema = viewerNodeSchema(
  LIVE_SHARE_LAYOUT_MAX_DEPTH,
);

export const LiveShareLayoutSchema = z.strictObject({
  revision: z.number().int().min(1),
  root: LiveShareLayoutNodeSchema.nullable(),
  orientation,
  activeGroupId: viewerId.nullable(),
  maximizedGroupId: viewerId.nullable(),
  context: LiveShareEntryContextSchema.optional(),
});
export type LiveShareLayout = z.output<typeof LiveShareLayoutSchema>;

export const LiveShareLayoutWatchItemSchema = z.strictObject({
  layout: LiveShareLayoutSchema,
});
export type LiveShareLayoutWatchItem = z.output<
  typeof LiveShareLayoutWatchItemSchema
>;

export function liveShareOwnerLayoutSize(root: LiveShareOwnerLayoutNode): {
  nodes: number;
  tabs: number;
} {
  let nodes = 0;
  let tabs = 0;
  const stack: LiveShareOwnerLayoutNode[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    nodes += 1;
    if (node.type === 'branch') stack.push(...node.children);
    else tabs += node.tabs.length;
  }
  return { nodes, tabs };
}
