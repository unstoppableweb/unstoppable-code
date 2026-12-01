import { z } from 'zod';
import {
  SIDEBAR_ITEM_GROUP_COLORS,
  SIDEBAR_ITEM_GROUP_NAME_LIMIT,
  isSidebarItemGroupId,
} from '@canopy/protocol/sidebar';

const groupId = z.string().max(80).refine(isSidebarItemGroupId);
const name = z
  .string()
  .trim()
  .refine((value) => Array.from(value).length <= SIDEBAR_ITEM_GROUP_NAME_LIMIT);
const color = z.enum(SIDEBAR_ITEM_GROUP_COLORS);
export const cloudItemGroupOperationSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('create'),
    groupId,
    itemId: z.uuid(),
    name: name.optional(),
    color: color.optional(),
    labelHidden: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('update'),
    groupId,
    name: name.optional(),
    color: color.optional(),
    collapsed: z.boolean().optional(),
    labelHidden: z.boolean().optional(),
    keepWhenEmpty: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('ungroup'), groupId }),
  z.strictObject({
    type: z.literal('moveItem'),
    itemId: z.uuid(),
    groupId: groupId.nullable(),
  }),
]);
export const cloudItemGroupWriteSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  operation: cloudItemGroupOperationSchema,
});
export type CloudItemGroupOperation = z.infer<
  typeof cloudItemGroupOperationSchema
>;
export const cloudItemGroupStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  groups: z.array(
    z.strictObject({
      id: groupId,
      name,
      color,
      collapsed: z.boolean(),
      labelHidden: z.boolean().optional(),
      keepWhenEmpty: z.boolean().optional(),
      memberIds: z.array(z.uuid()),
    }),
  ),
});
export type CloudItemGroupState = z.infer<typeof cloudItemGroupStateSchema>;
