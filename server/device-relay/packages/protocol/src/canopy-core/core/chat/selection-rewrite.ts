import { z } from 'zod';
import { InstalledItemRefSchema } from '../../../installed-items';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import { CoreChatBundleMcpChoicesSchema } from './bundle';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';

const id = z.string().min(1).max(512);
const count = z.number().int().nonnegative();

export const CORE_CHAT_SELECTIONS_MAX_FAILED_SCOPES = 1_000;

export const CoreChatSelectionChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pruneItem'), ref: InstalledItemRefSchema }),
  z.strictObject({ kind: z.literal('pruneMarketplace'), marketplaceId: id }),
  z.strictObject({
    kind: z.literal('pinInheritedDefaults'),
    previous: z.strictObject({
      defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
      disabledGlobalPluginSelections:
        CoreWorkspacePluginSelectionsSchema.optional(),
    }),
    global: CoreWorkspacePluginSelectionsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('keepMcpServerChoices'),
    choices: CoreChatBundleMcpChoicesSchema,
  }),
]);
export type CoreChatSelectionChange = z.output<
  typeof CoreChatSelectionChangeSchema
>;

export const CoreChatSelectionsRewriteParamsSchema = z.strictObject({
  workspaceId: id,
  change: CoreChatSelectionChangeSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreChatSelectionsRewriteParams = z.output<
  typeof CoreChatSelectionsRewriteParamsSchema
>;

export const CoreChatSelectionsRewriteResultSchema = z.strictObject({
  changedChats: count,
  skippedScopes: count,
  failedScopeCount: count,
  failedScopes: z
    .array(
      z.strictObject({
        scopeId: id,
        reason: z.enum(['deleting', 'failed']),
      }),
    )
    .max(CORE_CHAT_SELECTIONS_MAX_FAILED_SCOPES),
});
export type CoreChatSelectionsRewriteResult = z.output<
  typeof CoreChatSelectionsRewriteResultSchema
>;

export const CORE_CHAT_SELECTIONS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.selections.rewrite': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatSelectionsRewriteParamsSchema,
      result: CoreChatSelectionsRewriteResultSchema,
      error: inherentOperationErrorSchema([
        'core.chat.selections.workspaceInvalid',
        'core.chat.selections.hostNotReady',
        'core.chat.selections.scopesUnreadable',
      ]),
    }),
  });
