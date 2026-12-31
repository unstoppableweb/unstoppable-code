import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import {
  SIDEBAR_ITEM_GROUP_COLORS,
  SIDEBAR_ITEM_GROUP_LIMIT,
} from '../../sidebar-values';
import { keyedOperationErrorSchema } from '../shared';

// Local code projects use the W5 daemon. The desktop dispatcher retains
// paired windows and Work Entry scopes for its five compatibility commands.

// The workspace, worktree and repository id charset (`validateId`), with the
// catalog's 512-character identifier bound.
const SidebarIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

export const SidebarGroupIdSchema = z
  .string()
  .min(5)
  .max(512)
  .regex(/^grp-[a-z0-9][a-z0-9-]*$/);

/** A project's groups, or the Default Bot's (`app-advisor`) Work Entries. */
export const SidebarGroupScopeSchema = z.union([
  z.strictObject({ workspaceId: SidebarIdSchema }),
  z.strictObject({ appAdvisor: z.literal(true) }),
]);

const SidebarGroupColorSchema = z.enum(SIDEBAR_ITEM_GROUP_COLORS);

export const SidebarGroupSchema = z.strictObject({
  id: SidebarGroupIdSchema,
  name: z.string().min(1),
  color: SidebarGroupColorSchema,
  collapsed: z.boolean(),
  labelHidden: z.literal(true).optional(),
  keepWhenEmpty: z.literal(true).optional(),
  emptyAnchorId: z.string().min(1).optional(),
  memberIds: z.array(z.string().min(1)),
});

// Names carry no length bound: the host clamps them to 80 characters, as
// today, rather than refusing a longer one.
export const CoreSidebarGroupCreateParamsSchema = z.strictObject({
  scope: SidebarGroupScopeSchema,
  itemId: SidebarIdSchema,
  name: z.string().optional(),
  color: SidebarGroupColorSchema.optional(),
  labelHidden: z.boolean().optional(),
});
/*
 * A new group as normalization stores it: expanded, with the item as its only
 * member, and not kept when empty. The name clamp and the default-name label
 * rule are host behaviour on the page, not schema rules: the catalog's JSON
 * Schema cannot carry them.
 */
const SidebarCreatedGroupSchema = SidebarGroupSchema.omit({
  keepWhenEmpty: true,
  emptyAnchorId: true,
}).extend({
  collapsed: z.literal(false),
  memberIds: z.array(z.string().min(1)).length(1),
});
export const CoreSidebarGroupCreateResultSchema = z.strictObject({
  group: SidebarCreatedGroupSchema,
});

export const CoreSidebarGroupAssignParamsSchema = z.strictObject({
  scope: SidebarGroupScopeSchema,
  itemId: SidebarIdSchema,
  name: z.string(),
  color: SidebarGroupColorSchema.optional(),
});
export const CoreSidebarGroupAssignResultSchema = z.strictObject({
  group: SidebarGroupSchema,
  created: z.boolean(),
});

export const CoreSidebarGroupUpdateParamsSchema = z.strictObject({
  scope: SidebarGroupScopeSchema,
  groupId: SidebarGroupIdSchema,
  name: z.string().optional(),
  color: SidebarGroupColorSchema.optional(),
  labelHidden: z.boolean().optional(),
  keepWhenEmpty: z.boolean().optional(),
});

export const CoreSidebarGroupUngroupParamsSchema = z.strictObject({
  scope: SidebarGroupScopeSchema,
  groupId: SidebarGroupIdSchema,
});

/*
 * Exactly one anchor or neither, as `SidebarItemGroupPosition`: each branch is
 * closed, so a request naming both anchors matches none. Anchors are item ids
 * or group ids, so they take the wider item charset.
 */
const itemMoveShape = {
  scope: SidebarGroupScopeSchema,
  itemId: SidebarIdSchema,
  groupId: SidebarGroupIdSchema.nullable(),
};
export const CoreSidebarGroupItemMoveParamsSchema = z.union([
  z.strictObject({ ...itemMoveShape, before: SidebarIdSchema }),
  z.strictObject({ ...itemMoveShape, after: SidebarIdSchema }),
  z.strictObject(itemMoveShape),
]);

const groupMoveShape = {
  scope: SidebarGroupScopeSchema,
  groupId: SidebarGroupIdSchema,
};
export const CoreSidebarGroupMoveParamsSchema = z.union([
  z.strictObject({ ...groupMoveShape, before: SidebarIdSchema }),
  z.strictObject({ ...groupMoveShape, after: SidebarIdSchema }),
  z.strictObject(groupMoveShape),
]);

export const CoreSidebarGroupEmptyResultSchema = z.strictObject({});

/**
 * `core.sidebar.group.list` (CAN-9905): normalized sidebar groups in left-nav
 * order for a project or the Default Bot (`app-advisor`), read only.
 */
export const CORE_SIDEBAR_GROUP_READ_GRANT = 'core.sidebar.read';
export const CoreSidebarGroupListParamsSchema = z.strictObject({
  scope: SidebarGroupScopeSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreSidebarGroupListResultSchema = z.strictObject({
  groups: z.array(SidebarGroupSchema).max(SIDEBAR_ITEM_GROUP_LIMIT),
});

export type SidebarGroupScope = z.output<typeof SidebarGroupScopeSchema>;
export type SidebarGroup = z.output<typeof SidebarGroupSchema>;
export type CoreSidebarGroupListParams = z.output<
  typeof CoreSidebarGroupListParamsSchema
>;
export type CoreSidebarGroupListResult = z.output<
  typeof CoreSidebarGroupListResultSchema
>;
export type CoreSidebarGroupCreateParams = z.output<
  typeof CoreSidebarGroupCreateParamsSchema
>;
export type CoreSidebarGroupCreateResult = z.output<
  typeof CoreSidebarGroupCreateResultSchema
>;
export type CoreSidebarGroupAssignParams = z.output<
  typeof CoreSidebarGroupAssignParamsSchema
>;
export type CoreSidebarGroupAssignResult = z.output<
  typeof CoreSidebarGroupAssignResultSchema
>;
export type CoreSidebarGroupUpdateParams = z.output<
  typeof CoreSidebarGroupUpdateParamsSchema
>;
export type CoreSidebarGroupUngroupParams = z.output<
  typeof CoreSidebarGroupUngroupParamsSchema
>;
export type CoreSidebarGroupItemMoveParams = z.output<
  typeof CoreSidebarGroupItemMoveParamsSchema
>;
export type CoreSidebarGroupMoveParams = z.output<
  typeof CoreSidebarGroupMoveParamsSchema
>;

// Every write: the scope, the stored groups and the keyed replay contract.
const STORE_CODES = [
  'core.sidebar.idempotencyKeyReused',
  'core.sidebar.requestInProgress',
  'core.sidebar.readOnlyScope',
  'core.sidebar.workspaceUnavailable',
  'core.sidebar.unappliedChange',
  'core.sidebar.unsupportedVersion',
] as const;
// Every write refuses a remote session that lost its pairing before the write
// (CAN-8093); move-group gained that check with its serving leg.
const SCOPE_CODES = [...STORE_CODES, 'core.sidebar.callerRefused'] as const;

export const CORE_SIDEBAR_GROUP_ERROR_CODES = {
  'core.sidebar.group.create': [
    ...SCOPE_CODES,
    'core.sidebar.groupLimitReached',
    'core.sidebar.itemNotGroupable',
  ],
  'core.sidebar.group.assign': [
    ...SCOPE_CODES,
    'core.sidebar.groupLimitReached',
    'core.sidebar.itemNotGroupable',
    'core.sidebar.groupNameRequired',
  ],
  'core.sidebar.group.update': [...SCOPE_CODES, 'core.sidebar.groupNotFound'],
  'core.sidebar.group.ungroup': [...SCOPE_CODES, 'core.sidebar.groupNotFound'],
  'core.sidebar.group.item.move': [
    ...SCOPE_CODES,
    'core.sidebar.groupNotFound',
    'core.sidebar.itemNotGroupable',
    'core.sidebar.invalidAnchor',
  ],
  'core.sidebar.group.move': [
    ...SCOPE_CODES,
    'core.sidebar.groupNotFound',
    'core.sidebar.invalidAnchor',
  ],
} as const;

export const CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.sidebar.group.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'sidebar',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.sidebar.write'],
      params: CoreSidebarGroupCreateParamsSchema,
      result: CoreSidebarGroupCreateResultSchema,
      error: keyedOperationErrorSchema(
        CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.create'],
      ),
    }),
    'core.sidebar.group.assign': defineCanopyInstruction({
      plane: 'core',
      domain: 'sidebar',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.sidebar.write'],
      params: CoreSidebarGroupAssignParamsSchema,
      result: CoreSidebarGroupAssignResultSchema,
      error: keyedOperationErrorSchema(
        CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.assign'],
      ),
    }),
    'core.sidebar.group.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'sidebar',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.sidebar.write'],
      params: CoreSidebarGroupUpdateParamsSchema,
      result: CoreSidebarGroupEmptyResultSchema,
      error: keyedOperationErrorSchema(
        CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.update'],
      ),
    }),
    'core.sidebar.group.ungroup': defineCanopyInstruction({
      plane: 'core',
      domain: 'sidebar',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.sidebar.write'],
      params: CoreSidebarGroupUngroupParamsSchema,
      result: CoreSidebarGroupEmptyResultSchema,
      error: keyedOperationErrorSchema(
        CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.ungroup'],
      ),
    }),
    'core.sidebar.group.item.move': defineCanopyInstruction({
      plane: 'core',
      domain: 'sidebar',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.sidebar.write'],
      params: CoreSidebarGroupItemMoveParamsSchema,
      result: CoreSidebarGroupEmptyResultSchema,
      error: keyedOperationErrorSchema(
        CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.item.move'],
      ),
    }),
    'core.sidebar.group.move': defineCanopyInstruction({
      plane: 'core',
      domain: 'sidebar',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.sidebar.write'],
      params: CoreSidebarGroupMoveParamsSchema,
      result: CoreSidebarGroupEmptyResultSchema,
      error: keyedOperationErrorSchema(
        CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.move'],
      ),
    }),
  });

export const CORE_SIDEBAR_GROUP_QUERY_ERROR_CODES = {
  'core.sidebar.group.list': [
    'core.sidebar.readOnlyScope',
    'core.sidebar.workspaceUnavailable',
    'core.sidebar.unsupportedVersion',
  ],
} as const;

/** Read-only sidebar group listing served by core-daemon (CAN-9905). */
export const CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.sidebar.group.list': defineCanopyQuery({
      plane: 'core',
      domain: 'sidebar',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_SIDEBAR_GROUP_READ_GRANT],
      params: CoreSidebarGroupListParamsSchema,
      result: CoreSidebarGroupListResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z
          .enum(CORE_SIDEBAR_GROUP_QUERY_ERROR_CODES['core.sidebar.group.list'])
          .optional(),
      }),
    }),
  },
);
