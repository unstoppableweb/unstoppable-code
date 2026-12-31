import { z } from 'zod';
import { CODEX_SPEEDS } from '../../../automations';
import { CHAT_THINKING_LEVELS } from '../../../thinking';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { keyedOperationErrorSchema } from '../shared';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import { CoreChatModelConfigSchema } from './commands-lifecycle';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';

const id = z.string().min(1).max(512);
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: id,
});
const approvalMode = z.enum(['ask', 'auto', 'full-access']);
const providerType = z.enum([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
]);
const thinkingLevel = z.enum(CHAT_THINKING_LEVELS);
export const CoreChatTabsForkWorktreeModelConfigSchema =
  CoreChatModelConfigSchema.extend({
    thinkingLevel: thinkingLevel.optional(),
  });
const executionHarness = z.enum([
  'claude',
  'codex',
  'opencode',
  'cursor',
  'copilot',
]);

export const CORE_CHAT_TABS_FORK_WORKTREE_MAX_TABS = 1_000;
export const CORE_CHAT_TABS_FORK_WORKTREE_MAX_BRANCHES = 256;

export const CoreChatTabsForkWorktreePluginTombstonesSchema =
  CoreWorkspacePluginSelectionsSchema.pick({
    collectionIds: true,
    skillRefs: true,
    pluginRefs: true,
    mcpServerRefs: true,
  }).partial();
const disabledGlobalPluginSelections =
  CoreChatTabsForkWorktreePluginTombstonesSchema;
const inheritedPluginDefaultsVersion = z.number().int().min(0).max(1_000);

const relativeCheckoutDir = z
  .string()
  .min(1)
  .max(1_024)
  .refine(
    (value) => {
      const segments = value.split('/');
      return (
        segments.length <= 8 &&
        segments.every(
          (segment) =>
            segment.length > 0 &&
            segment !== '.' &&
            segment !== '..' &&
            !segment.includes('\\') &&
            !segment.includes(':'),
        )
      );
    },
    { message: 'Expected a relative POSIX checkout directory.' },
  );

const tabOverride = z.strictObject({
  sourceTabId: id,
  destinationTabId: id,
  codexThreadId: z.string().min(1).max(512).optional(),
  clearSdkSessionId: z.literal(true).optional(),
  approvalMode: approvalMode.optional(),
  title: z.string().max(1_024).optional(),
  description: z.string().max(4_096).optional(),
  providerType: providerType.optional(),
  model: z.string().max(512).optional(),
  defaultStampModel: z.string().max(512).optional(),
  modelConfig: CoreChatTabsForkWorktreeModelConfigSchema.optional(),
  modelSelectionMode: z.literal('auto').optional(),
  modelExplicitlyChosen: z.boolean().optional(),
  billingExplicitlyChosen: z.boolean().optional(),
  executionHarness: executionHarness.optional(),
  executionHarnessExplicitlyChosen: z.boolean().optional(),
  planMode: z.boolean().optional(),
  proposalMode: z.enum(['optional', 'required']).optional(),
  thinkingLevel: thinkingLevel.optional(),
  codexFastModeEnabled: z.boolean().optional(),
  retainedCodexSpeed: z.enum(CODEX_SPEEDS).optional(),
  deferredToolsAllowed: z.boolean().optional(),
  interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).optional(),
  selectedRepoId: id.optional(),
  clearSelectedRepoId: z.literal(true).optional(),
  subscriptionBillingOverride: z.boolean().optional(),
  pinned: z.boolean().optional(),
  pluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
  disabledGlobalPluginSelections: disabledGlobalPluginSelections.optional(),
  inheritedPluginDefaultsVersion: inheritedPluginDefaultsVersion.optional(),
});

const repoCheckoutEntry = z.strictObject({
  repoId: id,
  sourceRelativeDir: relativeCheckoutDir.optional(),
  destinationRelativeDir: relativeCheckoutDir.optional(),
});

const sourceBranchEntry = z.strictObject({
  repoId: id.optional(),
  branch: z.string().min(1).max(512),
});

export const CoreChatTabsForkWorktreeParamsSchema = z
  .strictObject({
    projectId: id,
    sourceWorktreeId: id,
    destinationWorktreeId: id,
    selectedTab: z
      .strictObject({
        sourceTabId: id,
        destinationTabId: id,
        throughMessageId: id.optional(),
        remoteCaller: z.boolean().optional(),
      })
      .optional(),
    tabOverrides: z
      .array(tabOverride)
      .max(CORE_CHAT_TABS_FORK_WORKTREE_MAX_TABS)
      .optional(),
    sourceBranches: z
      .array(sourceBranchEntry)
      .max(CORE_CHAT_TABS_FORK_WORKTREE_MAX_BRANCHES)
      .optional(),
    repoCheckouts: z
      .array(repoCheckoutEntry)
      .max(CORE_CHAT_TABS_FORK_WORKTREE_MAX_BRANCHES)
      .optional(),
    admitOnly: z.literal(true).optional(),
    tightenOnly: z.literal(true).optional(),
    _meta: keyedMetadata,
  })
  .superRefine((params, context) => {
    if (
      params.tightenOnly === true &&
      (params.admitOnly === true ||
        params.selectedTab === undefined ||
        params.tabOverrides?.length !== 1 ||
        params.tabOverrides[0]?.approvalMode === undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['tightenOnly'],
        message:
          'Tightening needs a selected tab with one approvalMode override, and no admitOnly.',
      });
    }
    if (params.sourceWorktreeId === params.destinationWorktreeId) {
      context.addIssue({
        code: 'custom',
        path: ['destinationWorktreeId'],
        message: 'Fork needs a destination worktree other than the source.',
      });
    }
    const seenSources = new Set<string>();
    const seenDestinations = new Set<string>();
    for (const [index, override] of (params.tabOverrides ?? []).entries()) {
      if (seenSources.has(override.sourceTabId)) {
        context.addIssue({
          code: 'custom',
          path: ['tabOverrides', index, 'sourceTabId'],
          message: `Duplicate sourceTabId ${override.sourceTabId}.`,
        });
      }
      if (seenDestinations.has(override.destinationTabId)) {
        context.addIssue({
          code: 'custom',
          path: ['tabOverrides', index, 'destinationTabId'],
          message: `Duplicate destinationTabId ${override.destinationTabId}.`,
        });
      }
      seenSources.add(override.sourceTabId);
      seenDestinations.add(override.destinationTabId);
      if (
        params.selectedTab &&
        (override.sourceTabId !== params.selectedTab.sourceTabId ||
          override.destinationTabId !== params.selectedTab.destinationTabId)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['tabOverrides', index],
          message: 'Selected-tab override must match selectedTab ids.',
        });
      }
    }
  });
export type CoreChatTabsForkWorktreeParams = z.output<
  typeof CoreChatTabsForkWorktreeParamsSchema
>;

const tabBinding = z.strictObject({
  sourceTabId: id,
  destinationTabId: id,
  destinationRelativeFilePath: z.string().max(4_096).optional(),
});

const preflightTab = z.strictObject({
  sourceTabId: id,
  kind: z.enum(['chat', 'file']),
  selectedRepoId: id.optional(),
  codexSourceThreadId: z.string().min(1).max(512).optional(),
  approvalMode: approvalMode.optional(),
  modelConfig: CoreChatTabsForkWorktreeModelConfigSchema.optional(),
  pluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
  disabledGlobalPluginSelections: disabledGlobalPluginSelections.optional(),
  inheritedPluginDefaultsVersion: inheritedPluginDefaultsVersion.optional(),
  pluginStateUnportable: z.literal(true).optional(),
});

export const CoreChatTabsForkWorktreeResultSchema = z.strictObject({
  tabBindings: z.array(tabBinding).max(CORE_CHAT_TABS_FORK_WORKTREE_MAX_TABS),
  selectedTabApprovalMode: approvalMode.optional(),
  preflightTabs: z
    .array(preflightTab)
    .max(CORE_CHAT_TABS_FORK_WORKTREE_MAX_TABS)
    .optional(),
});
export type CoreChatTabsForkWorktreeResult = z.output<
  typeof CoreChatTabsForkWorktreeResultSchema
>;

export const CORE_CHAT_TABS_FORK_WORKTREE_ERROR_CODES = [
  'core.chat.scopeReadOnly',
  'core.chat.scope.deleting',
  'core.chat.scope.storageUnresolved',
  'core.chat.primaryProtected',
  'core.chat.sourceApprovalChanged',
] as const;

export const CORE_CHAT_WORKTREE_FORK_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.tabs.forkWorktree': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatTabsForkWorktreeParamsSchema,
      result: CoreChatTabsForkWorktreeResultSchema,
      error: keyedOperationErrorSchema(
        CORE_CHAT_TABS_FORK_WORKTREE_ERROR_CODES,
      ),
    }),
  });
