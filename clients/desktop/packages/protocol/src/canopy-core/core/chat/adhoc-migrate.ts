import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyErrorPayloadSchema } from '../shared';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatTurnCancelErrorSchema } from './commands-messaging';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';
import { CoreChatTabsForkWorktreeModelConfigSchema } from './worktree-fork';

const id = z.string().min(1).max(512);
const pathRoot = z.string().min(1).max(4096);

const scopeRef = z.strictObject({
  workspaceId: id,
  worktreeId: id,
});

const filePathRewrite = z.strictObject({
  fromRoot: pathRoot,
  toRoot: pathRoot,
});

const repoIdRewrite = z.strictObject({
  sourceRepoId: id,
  destinationRepoId: id,
});

const tabOverride = z.strictObject({
  sourceTabId: id,
  destinationTabId: id,
  codexThreadId: z.string().min(1).max(512).optional(),
});

export const CoreChatTabsAdhocMigrateParamsSchema = z.strictObject({
  source: scopeRef,
  destination: scopeRef,
  filePathRewrites: z.array(filePathRewrite).max(256),
  selectedRepoIdRewrites: z.array(repoIdRewrite).max(256),
  sourceRootRepoIdRewrite: id.optional(),
  tabOverrides: z.array(tabOverride).max(10_000).optional(),
  admitOnly: z.boolean().optional(),
  checkMoveSupport: z.literal(true).optional(),
  holdAdmission: z.boolean().optional(),
  admissionTtlMs: z.number().int().min(10).max(120_000).optional(),
  admissionId: id.optional(),
  releaseAdmission: z.boolean().optional(),
  requireIdleSource: z.literal(true).optional(),
  moveId: id.optional(),
  undoTabIds: z.array(id).max(10_000).optional(),
  undoMoveIds: z.array(id).max(10_000).optional(),
  listCopies: z.literal(true).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatTabsAdhocMigrateParams = z.output<
  typeof CoreChatTabsAdhocMigrateParamsSchema
>;

const codexMigrationCandidate = z.strictObject({
  sourceTabId: id,
  codexThreadId: z.string().min(1).max(512),
  selectedRepoId: id.optional(),
  modelConfig: CoreChatTabsForkWorktreeModelConfigSchema.optional(),
  codexFastModeEnabled: z.boolean().optional(),
  pluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
});

const chatCopy = z.strictObject({
  sourceTabId: id,
  destinationTabId: id,
});

export const CoreChatTabsAdhocMigrateResultSchema = z.strictObject({
  migratedTabIds: z.array(id).max(10_000),
  sourceRevision: z.number().int().min(0).optional(),
  destinationRevision: z.number().int().min(0).optional(),
  admissionId: id.optional(),
  admissionExpiresAtMs: z.number().int().min(0).optional(),
  hasSourceTabs: z.boolean().optional(),
  codexCandidates: z.array(codexMigrationCandidate).max(10_000).optional(),
  copies: z.array(chatCopy).max(10_000).optional(),
});
export type CoreChatTabsAdhocMigrateResult = z.output<
  typeof CoreChatTabsAdhocMigrateResultSchema
>;

export const CORE_CHAT_TABS_ADHOC_MIGRATE_ERROR_CODES = [
  'core.chat.scopeReadOnly',
  'core.chat.scope.deleting',
  'core.chat.scope.storageUnresolved',
  'core.chat.primaryProtected',
] as const;

export const CORE_CHAT_ADHOC_MIGRATE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.tabs.adhocMigrate': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatTabsAdhocMigrateParamsSchema,
      result: CoreChatTabsAdhocMigrateResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_CHAT_TABS_ADHOC_MIGRATE_ERROR_CODES).optional(),
        retry: CoreChatTurnCancelErrorSchema.shape.retry,
      }),
    }),
  });
