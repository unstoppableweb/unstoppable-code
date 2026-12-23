import { z } from 'zod';

/**
 * The shared entry's panel layout (CAN-10565, docs/live-share.md): what the
 * owner's main window shows, published while someone views the share, so a
 * viewer can follow it. Two shapes:
 *
 * - The owner's layout, in owner-local terms (host paths and URLs as the
 *   owner's window holds them). It never leaves the owner's computer: the
 *   owner's window sends it to core, which keeps only what live share serves.
 * - The viewer's layout, what a viewer receives: chats, saved files as a
 *   content root plus a relative path, the file explorer and the followed
 *   browser. No titles and no host paths cross.
 *
 * Both are bounded so one publish stays small: at most
 * {@link LIVE_SHARE_LAYOUT_MAX_TABS} tabs, {@link LIVE_SHARE_LAYOUT_MAX_DEPTH}
 * levels of splits and {@link LIVE_SHARE_LAYOUT_MAX_NODES} nodes.
 */

export const LIVE_SHARE_LAYOUT_MAX_TABS = 128;
export const LIVE_SHARE_LAYOUT_MAX_DEPTH = 18;
export const LIVE_SHARE_LAYOUT_MAX_NODES = 256;
export const LIVE_SHARE_LAYOUT_MAX_CHILDREN = 32;
/** Longest browser URL the owner's window sends; longer ones don't cross. */
export const LIVE_SHARE_LAYOUT_MAX_URL_LENGTH = 4096;

/** The file view modes the owner's file tabs have. */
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

/** One of the owner's tabs that live share may serve; anything else is left out. */
export const LiveShareOwnerLayoutTabSchema = z.discriminatedUnion('kind', [
  z.strictObject({ panelId, kind: z.literal('chat'), chatId: entityId }),
  z.strictObject({
    panelId,
    kind: z.literal('file'),
    /** The owner's own path; core turns it into a root and relative path. */
    path: z.string().min(1).max(4096),
    viewMode: z.enum(LIVE_SHARE_FILE_VIEW_MODES).optional(),
    /** The owner has unsaved edits; a viewer sees the saved file. */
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
  /**
   * The group's active tab, which may be one left out (a terminal, say):
   * the viewer then keeps the last shared tab it showed there.
   */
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

/**
 * The entry's context row as the owner's sidebar row shows it (CAN-10739):
 * its pull request with CI and review state, and its lines changed. Only
 * these facts cross: no PR title, body or link. `label` is one of the row's
 * own forms ("PR #123", "2 PRs", "Pull request").
 */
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

/** The owner's main window grid for one entry. Popped-out windows aren't sent. */
export const LiveShareOwnerLayoutSchema = z.strictObject({
  root: LiveShareOwnerLayoutNodeSchema,
  orientation,
  activeGroupId: groupId.nullable(),
  maximizedGroupId: groupId.nullable(),
  /** The entry's context row, when the owner's window knows it. */
  context: LiveShareEntryContextSchema.optional(),
});
export type LiveShareOwnerLayout = z.output<typeof LiveShareOwnerLayoutSchema>;

/** A stable id a viewer's tab keeps across publishes; names no owner state. */
const viewerId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * Where the followed browser tab goes. `external` loads directly on the
 * viewer's computer; `dev-server` loads through the owner's computer, from
 * a local server this entry's own scripts started; `file` reads a saved file
 * inside the share's roots.
 */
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
  /** Null when the owner's active tab there isn't shared: keep what shows. */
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

/**
 * What a viewer follows. `root` is null while nothing the owner shows is
 * shared. `revision` increases with each publish for the share, so a viewer
 * applies them in order.
 */
export const LiveShareLayoutSchema = z.strictObject({
  revision: z.number().int().min(1),
  root: LiveShareLayoutNodeSchema.nullable(),
  orientation,
  activeGroupId: viewerId.nullable(),
  maximizedGroupId: viewerId.nullable(),
  /**
   * The entry's context row (CAN-10739). Only a session whose hello asked
   * for the `context` feature gets it: an earlier viewer's strict schema
   * would refuse the whole frame.
   */
  context: LiveShareEntryContextSchema.optional(),
});
export type LiveShareLayout = z.output<typeof LiveShareLayoutSchema>;

/** One frame of `core.liveShareHost.layout.watch`. */
export const LiveShareLayoutWatchItemSchema = z.strictObject({
  layout: LiveShareLayoutSchema,
});
export type LiveShareLayoutWatchItem = z.output<
  typeof LiveShareLayoutWatchItemSchema
>;

/** Counts an owner tree's nodes and tabs, iteratively; for publish bounds. */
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
