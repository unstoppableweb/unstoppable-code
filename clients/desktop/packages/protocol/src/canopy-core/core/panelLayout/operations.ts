import { z } from 'zod';
import {
  clampPanelTitle,
  PANEL_COLLAPSE_EDGES,
  PANEL_INSTANCE_KEY_MAX_LENGTH,
  PANEL_INSTANCE_MAX_KEYS,
  PANEL_INSTANCE_VALUE_MAX_LENGTH,
  PANEL_KINDS,
  PANEL_LAYOUT_FILE_VERSION,
  type ISerializedPanelEntry,
  type ISerializedPanelGrid,
  type ISerializedPanelNode,
  type SerializablePanelLayoutFile,
  type SerializedPoppedPanelWindow,
} from '../../../panels';
import { WORKSPACE_LAYOUT_MODES } from '../../../preferences';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  canopyJsonValueSchemaWithin,
  type CanopyJsonValue,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

const id = z.string().min(1).max(256);
const shortString = z.string().max(512);
const titleString = z.string().max(4096);
const finiteNumber = z.number().finite();

export const CORE_PANEL_LAYOUT_GRANTS = {
  read: 'core.panelLayout.read',
  write: 'core.panelLayout.write',
} as const;

export const CORE_PANEL_LAYOUT_ERROR_CODES = [
  'core.panelLayout.invalidTarget',
  'core.panelLayout.daemonUnavailable',
] as const;

const CorePanelLayoutErrorSchema = inherentOperationErrorSchema(
  CORE_PANEL_LAYOUT_ERROR_CODES,
);

const CorePanelLayoutSurfaceSchema = z.enum(['code', 'cowork']);
export type CorePanelLayoutSurface = z.output<
  typeof CorePanelLayoutSurfaceSchema
>;

const CorePanelLayoutWorkspaceModeSchema = z.enum(WORKSPACE_LAYOUT_MODES);
export type CorePanelLayoutWorkspaceMode = z.output<
  typeof CorePanelLayoutWorkspaceModeSchema
>;

const CorePanelLayoutEntrySchema = z.strictObject({
  panelId: shortString,
  kind: z.enum(PANEL_KINDS),
  title: titleString.optional(),
  instance: boundedRecord(
    z.record(
      z.string().max(PANEL_INSTANCE_KEY_MAX_LENGTH),
      z.string().max(PANEL_INSTANCE_VALUE_MAX_LENGTH),
    ),
    PANEL_INSTANCE_MAX_KEYS,
  ).optional(),
  pinned: z.boolean().optional(),
  chatScope: shortString.optional(),
});

const CorePanelLayoutCollapsedStateSchema = z.strictObject({
  edge: z.enum(PANEL_COLLAPSE_EDGES),
  expandedSize: finiteNumber,
  auto: z.boolean().optional(),
});

const CorePanelLayoutLeafNodeSchema = z.strictObject({
  type: z.literal('leaf'),
  groupId: shortString,
  panels: z.array(CorePanelLayoutEntrySchema).max(512),
  activePanelId: shortString.nullable(),
  size: finiteNumber,
  visible: z.boolean().optional(),
  maximized: z.boolean().optional(),
  collapsed: CorePanelLayoutCollapsedStateSchema.optional(),
});

export const CORE_PANEL_LAYOUT_MAX_DEPTH = 18;
export const CORE_PANEL_LAYOUT_MAX_NODES = 1024;
export const CORE_PANEL_LAYOUT_MAX_POPPED_OUT = 64;
export const CORE_PANEL_LAYOUT_MAX_CHILDREN = 128;
export const CORE_PANEL_LAYOUT_MAX_PANELS = 512;
export const CORE_PANEL_LAYOUT_MAX_MRU = 512;
export const CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES = 4 * 1024 * 1024;

function buildBoundedPanelLayoutNodeSchema(
  maxDepth: number,
): z.ZodType<ISerializedPanelNode> {
  let nodeSchema: z.ZodType<ISerializedPanelNode> =
    CorePanelLayoutLeafNodeSchema;
  for (let level = 1; level < maxDepth; level += 1) {
    const childSchema = nodeSchema;
    nodeSchema = z.union([
      CorePanelLayoutLeafNodeSchema,
      z.strictObject({
        type: z.literal('branch'),
        children: z.array(childSchema).max(128),
        size: finiteNumber,
        visible: z.boolean().optional(),
        expandedSize: finiteNumber.optional(),
        expandedSizes: z.array(finiteNumber).max(128).optional(),
      }),
    ]);
  }
  return nodeSchema;
}

const CorePanelLayoutNodeSchema: z.ZodType<ISerializedPanelNode> =
  buildBoundedPanelLayoutNodeSchema(CORE_PANEL_LAYOUT_MAX_DEPTH);

const CorePanelLayoutGridSchema = z.strictObject({
  root: CorePanelLayoutNodeSchema,
  orientation: z.union([z.literal(0), z.literal(1)]),
  width: finiteNumber,
  height: finiteNumber,
});

const CorePanelLayoutPoppedWindowBoundsSchema = z.strictObject({
  x: finiteNumber,
  y: finiteNumber,
  width: finiteNumber,
  height: finiteNumber,
});

const CorePanelLayoutReturnTargetSchema = z.strictObject({
  anchorGroupId: shortString,
  direction: z.enum(['up', 'down', 'left', 'right']),
  size: finiteNumber.optional(),
});

const CorePanelLayoutPoppedWindowSchema = z.strictObject({
  windowId: shortString,
  grid: CorePanelLayoutGridSchema,
  bounds: CorePanelLayoutPoppedWindowBoundsSchema,
  sourceGroupId: shortString,
  returnTarget: CorePanelLayoutReturnTargetSchema.optional(),
  activeGroupId: shortString.optional(),
  mostRecentActiveGroupIds: z.array(shortString).max(512).optional(),
});

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Iterative (zero-recursion) depth, collection-size, total-node, and
 * aggregate-panel guard for panel layout trees. Rejects oversized `poppedOut`,
 * `children`, `mostRecentActiveGroupIds`, trees deeper than
 * {@link CORE_PANEL_LAYOUT_MAX_DEPTH}, layouts with more than
 * {@link CORE_PANEL_LAYOUT_MAX_NODES} total nodes, or layouts with more than
 * {@link CORE_PANEL_LAYOUT_MAX_PANELS} total panels across main and popped-out
 * trees before migration runs.
 */
export function isWithinPanelLayoutTreeBounds(value: unknown): boolean {
  if (!isRecordObject(value)) return true;
  if (
    Array.isArray(value.mostRecentActiveGroupIds) &&
    value.mostRecentActiveGroupIds.length > CORE_PANEL_LAYOUT_MAX_MRU
  ) {
    return false;
  }
  const roots: unknown[] = [];
  if (isRecordObject(value.grid) && 'root' in value.grid) {
    roots.push(value.grid.root);
  }
  if (Array.isArray(value.poppedOut)) {
    if (value.poppedOut.length > CORE_PANEL_LAYOUT_MAX_POPPED_OUT) {
      return false;
    }
    for (const popped of value.poppedOut) {
      if (isRecordObject(popped)) {
        if (
          Array.isArray(popped.mostRecentActiveGroupIds) &&
          popped.mostRecentActiveGroupIds.length > CORE_PANEL_LAYOUT_MAX_MRU
        ) {
          return false;
        }
        if (isRecordObject(popped.grid) && 'root' in popped.grid) {
          roots.push(popped.grid.root);
        }
      }
    }
  }
  let totalNodes = 0;
  let totalPanels = 0;
  const stack: Array<{ readonly node: unknown; readonly depth: number }> = [];
  for (const root of roots) {
    stack.push({ node: root, depth: 1 });
  }
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || !isRecordObject(current.node)) continue;
    if (current.depth > CORE_PANEL_LAYOUT_MAX_DEPTH) {
      return false;
    }
    totalNodes += 1;
    if (totalNodes > CORE_PANEL_LAYOUT_MAX_NODES) {
      return false;
    }
    if (current.node.type === 'leaf' && Array.isArray(current.node.panels)) {
      totalPanels += current.node.panels.length;
      if (totalPanels > CORE_PANEL_LAYOUT_MAX_PANELS) {
        return false;
      }
    }
    if (
      current.node.type === 'branch' &&
      Array.isArray(current.node.children)
    ) {
      if (current.node.children.length > CORE_PANEL_LAYOUT_MAX_CHILDREN) {
        return false;
      }
      for (const child of current.node.children) {
        stack.push({ node: child, depth: current.depth + 1 });
      }
    }
  }
  return true;
}

function normalizeEntryForWire(
  entry: ISerializedPanelEntry,
): ISerializedPanelEntry {
  return {
    panelId: entry.panelId,
    kind: entry.kind,
    ...(entry.title !== undefined && {
      title: clampPanelTitle(entry.title),
    }),
    ...(entry.instance !== undefined && { instance: { ...entry.instance } }),
    ...(entry.pinned !== undefined && { pinned: entry.pinned }),
    ...(entry.chatScope !== undefined && { chatScope: entry.chatScope }),
  };
}

function normalizeNodeForWire(
  node: ISerializedPanelNode,
  depth: number,
): ISerializedPanelNode {
  if (depth > CORE_PANEL_LAYOUT_MAX_DEPTH) {
    throw new Error('Panel layout exceeds maximum nesting depth');
  }
  if (node.type === 'leaf') {
    return {
      type: 'leaf',
      groupId: node.groupId,
      panels: node.panels.map(normalizeEntryForWire),
      activePanelId: node.activePanelId,
      size: node.size,
      ...(node.visible !== undefined && { visible: node.visible }),
      ...(node.maximized !== undefined && { maximized: node.maximized }),
      ...(node.collapsed !== undefined && {
        collapsed: {
          edge: node.collapsed.edge,
          expandedSize: node.collapsed.expandedSize,
          ...(node.collapsed.auto !== undefined && {
            auto: node.collapsed.auto,
          }),
        },
      }),
    };
  }
  return {
    type: 'branch',
    children: node.children.map((child) =>
      normalizeNodeForWire(child, depth + 1),
    ),
    size: node.size,
    ...(node.visible !== undefined && { visible: node.visible }),
    ...(node.expandedSize !== undefined && { expandedSize: node.expandedSize }),
    ...(node.expandedSizes !== undefined && {
      expandedSizes: [...node.expandedSizes],
    }),
  };
}

function normalizeGridForWire(
  grid: ISerializedPanelGrid,
): ISerializedPanelGrid {
  return {
    root: normalizeNodeForWire(grid.root, 1),
    orientation: grid.orientation,
    width: grid.width,
    height: grid.height,
  };
}

function normalizePoppedWindowForWire(
  popped: SerializedPoppedPanelWindow,
): SerializedPoppedPanelWindow {
  return {
    windowId: popped.windowId,
    grid: normalizeGridForWire(popped.grid),
    bounds: {
      x: popped.bounds.x,
      y: popped.bounds.y,
      width: popped.bounds.width,
      height: popped.bounds.height,
    },
    sourceGroupId: popped.sourceGroupId,
    ...(popped.returnTarget !== undefined && {
      returnTarget: {
        anchorGroupId: popped.returnTarget.anchorGroupId,
        direction: popped.returnTarget.direction,
        ...(popped.returnTarget.size !== undefined && {
          size: popped.returnTarget.size,
        }),
      },
    }),
    ...(popped.activeGroupId !== undefined && {
      activeGroupId: popped.activeGroupId,
    }),
    ...(popped.mostRecentActiveGroupIds !== undefined && {
      mostRecentActiveGroupIds: [...popped.mostRecentActiveGroupIds],
    }),
  };
}

/**
 * Strips unknown legacy properties and clamps panel titles (matching the legacy
 * {@link clampPanelTitle} restore contract) so pre-upgrade persisted templates
 * satisfy the strict wire schema without silently degrading to null.
 */
export function normalizePanelLayoutForWire(
  layout: SerializablePanelLayoutFile,
): SerializablePanelLayoutFile {
  return {
    version: layout.version,
    grid: normalizeGridForWire(layout.grid),
    activeGroupId: layout.activeGroupId,
    mostRecentActiveGroupIds: [...layout.mostRecentActiveGroupIds],
    ...(layout.poppedOut !== undefined && {
      poppedOut: layout.poppedOut.map(normalizePoppedWindowForWire),
    }),
  };
}

export const CorePanelLayoutFileSchema: z.ZodType<SerializablePanelLayoutFile> =
  z
    .strictObject({
      version: z.literal(PANEL_LAYOUT_FILE_VERSION),
      grid: CorePanelLayoutGridSchema,
      activeGroupId: shortString,
      mostRecentActiveGroupIds: z.array(shortString).max(512),
      poppedOut: z.array(CorePanelLayoutPoppedWindowSchema).max(64).optional(),
    })
    .superRefine((layout, context): void => {
      if (!isWithinPanelLayoutTreeBounds(layout)) {
        context.addIssue({
          code: 'custom',
          message: `Panel layout tree exceeds maximum depth (${CORE_PANEL_LAYOUT_MAX_DEPTH}), node count (${CORE_PANEL_LAYOUT_MAX_NODES}), or total panel count (${CORE_PANEL_LAYOUT_MAX_PANELS})`,
        });
      }
    });

const CorePanelLayoutDefaultGetParamsSchema = z.strictObject({
  surface: CorePanelLayoutSurfaceSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePanelLayoutDefaultGetParams = z.output<
  typeof CorePanelLayoutDefaultGetParamsSchema
>;

const CorePanelLayoutDefaultGetResultSchema = z.strictObject({
  layout: CorePanelLayoutFileSchema.nullable(),
});
export type CorePanelLayoutDefaultGetResult = z.output<
  typeof CorePanelLayoutDefaultGetResultSchema
>;

const CorePanelLayoutDefaultSaveParamsSchema = z.strictObject({
  surface: CorePanelLayoutSurfaceSchema,
  layout: CorePanelLayoutFileSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CorePanelLayoutDefaultSaveParams = z.output<
  typeof CorePanelLayoutDefaultSaveParamsSchema
>;

const CorePanelLayoutDefaultSaveResultSchema = z.strictObject({
  saved: z.boolean(),
});
export type CorePanelLayoutDefaultSaveResult = z.output<
  typeof CorePanelLayoutDefaultSaveResultSchema
>;

const CorePanelLayoutModeGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePanelLayoutModeGetParams = z.output<
  typeof CorePanelLayoutModeGetParamsSchema
>;

const CorePanelLayoutModeGetResultSchema = z.strictObject({
  mode: CorePanelLayoutWorkspaceModeSchema.nullable(),
});
export type CorePanelLayoutModeGetResult = z.output<
  typeof CorePanelLayoutModeGetResultSchema
>;

const modeWriteParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  mode: CorePanelLayoutWorkspaceModeSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CorePanelLayoutModeInitializeParams = z.output<
  typeof modeWriteParamsSchema
>;

const CorePanelLayoutModeInitializeResultSchema = z.strictObject({
  mode: CorePanelLayoutWorkspaceModeSchema,
});
export type CorePanelLayoutModeInitializeResult = z.output<
  typeof CorePanelLayoutModeInitializeResultSchema
>;

export type CorePanelLayoutModeSaveParams = z.output<
  typeof modeWriteParamsSchema
>;

const CorePanelLayoutModeSaveResultSchema = z.strictObject({});
export type CorePanelLayoutModeSaveResult = z.output<
  typeof CorePanelLayoutModeSaveResultSchema
>;

/**
 * Bounded raw parsed JSON for per-worktree `panel-layout.json` reads.
 * Preserves `hasUserChanges`, legacy unbound Browser placeholders, and raw
 * plan entries so the renderer can run its pre-validation transforms before
 * calling `migratePanelLayout`.
 */
export const CorePanelLayoutWorktreeRawSchema: z.ZodType<CanopyJsonValue> =
  canopyJsonValueSchemaWithin(CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES);

const CorePanelLayoutWorktreeGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePanelLayoutWorktreeGetParams = z.output<
  typeof CorePanelLayoutWorktreeGetParamsSchema
>;

const CorePanelLayoutWorktreeGetResultSchema = z.strictObject({
  layout: CorePanelLayoutWorktreeRawSchema,
  fileState: z.enum(['absent', 'present', 'corrupt']).optional(),
});
export type CorePanelLayoutWorktreeGetResult = z.output<
  typeof CorePanelLayoutWorktreeGetResultSchema
>;

const CorePanelLayoutWorktreeSaveParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  layout: CorePanelLayoutFileSchema,
  hasUserChanges: z.boolean().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CorePanelLayoutWorktreeSaveParams = z.output<
  typeof CorePanelLayoutWorktreeSaveParamsSchema
>;

const CorePanelLayoutWorktreeSaveResultSchema = z.strictObject({
  saved: z.boolean(),
});
export type CorePanelLayoutWorktreeSaveResult = z.output<
  typeof CorePanelLayoutWorktreeSaveResultSchema
>;

const CorePanelLayoutWorktreeDeleteParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  cleanupStorageKey: id.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CorePanelLayoutWorktreeDeleteParams = z.output<
  typeof CorePanelLayoutWorktreeDeleteParamsSchema
>;

const CorePanelLayoutWorktreeDeleteResultSchema = z.strictObject({});
export type CorePanelLayoutWorktreeDeleteResult = z.output<
  typeof CorePanelLayoutWorktreeDeleteResultSchema
>;

const corePanelLayoutOpBase = {
  plane: 'core',
  domain: 'panelLayout',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  error: CorePanelLayoutErrorSchema,
} as const;

/**
 * Daemon-served default panel layout, per-worktree layout mode, and
 * per-worktree grid queries (CAN-9905). Kept in their own registry so only
 * core-daemon composes their handlers.
 */
export const CORE_PANEL_LAYOUT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.panelLayout.default.get': defineCanopyQuery({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.read],
      params: CorePanelLayoutDefaultGetParamsSchema,
      result: CorePanelLayoutDefaultGetResultSchema,
    }),
    'core.panelLayout.mode.get': defineCanopyQuery({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.read],
      params: CorePanelLayoutModeGetParamsSchema,
      result: CorePanelLayoutModeGetResultSchema,
    }),
    'core.panelLayout.worktree.get': defineCanopyQuery({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.read],
      params: CorePanelLayoutWorktreeGetParamsSchema,
      result: CorePanelLayoutWorktreeGetResultSchema,
    }),
  },
);

/**
 * Daemon-served default panel layout, per-worktree layout mode, and
 * per-worktree grid instructions (CAN-9905). Kept in their own registry so
 * only core-daemon composes their handlers.
 */
export const CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.panelLayout.default.save': defineCanopyInstruction({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.write],
      params: CorePanelLayoutDefaultSaveParamsSchema,
      result: CorePanelLayoutDefaultSaveResultSchema,
    }),
    'core.panelLayout.mode.initialize': defineCanopyInstruction({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.write],
      params: modeWriteParamsSchema,
      result: CorePanelLayoutModeInitializeResultSchema,
    }),
    'core.panelLayout.mode.save': defineCanopyInstruction({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.write],
      params: modeWriteParamsSchema,
      result: CorePanelLayoutModeSaveResultSchema,
    }),
    'core.panelLayout.worktree.save': defineCanopyInstruction({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.write],
      params: CorePanelLayoutWorktreeSaveParamsSchema,
      result: CorePanelLayoutWorktreeSaveResultSchema,
    }),
    'core.panelLayout.worktree.delete': defineCanopyInstruction({
      ...corePanelLayoutOpBase,
      requiredGrants: [CORE_PANEL_LAYOUT_GRANTS.write],
      params: CorePanelLayoutWorktreeDeleteParamsSchema,
      result: CorePanelLayoutWorktreeDeleteResultSchema,
    }),
  });
