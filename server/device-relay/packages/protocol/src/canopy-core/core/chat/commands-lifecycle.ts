import { TrackedPlanImplementationInputSchema } from '../../chat-plan-review';
import { z } from 'zod';
import type { PrimaryChatRefusal } from '../../../chat-targets';
import { AGENT_SETTINGS_FILES_MAX } from '../../../claude-mods';
import { BotModeSchema } from '../../../bots/bot-mode';
import { CODEX_SPEEDS } from '../../../automations';
import { BOT_TRIGGER_SOURCES } from '../../../bots/bot-triggers';

import {
  CanopyRequestMetadataSchema,
  CHAT_CUSTOM_TITLE_MAX_LENGTH,
} from '../../common';

import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import {
  CORE_CHAT_MAX_ARTIFACT_CARRY_BYTES,
  CORE_CHAT_MAX_INSTRUCTION_BYTES,
  CoreChatPendingSystemInstructionsSchema,
} from './settings-values';

const id = z.string().min(1).max(512);
const revision = z.number().int().nonnegative();
const json = CanopyJsonValueSchema;
export const CoreChatFileRefSchema = z.strictObject({
  fileRootId: id,
  relativePath: z
    .string()
    .min(1)
    .regex(/^(?!\/)(?![A-Za-z]:)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\0]+$/),
});
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: id,
});
const origin = z.enum(['desktop', 'portal']);
export const CoreChatModelConfigSchema = z.strictObject({
  thinkingLevel: z.string().optional(),
  fastMode: z.boolean().optional(),
  contextWindow: z
    .union([
      z.enum(['model-default', 'standard-pricing', 'maximum']),
      z.number().int().min(128_000),
    ])
    .optional(),
  speed: z.enum(CODEX_SPEEDS).optional(),
});
const modelConfig = CoreChatModelConfigSchema;
const providerType = z.enum([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
]);
const fileViewMode = z.enum(['raw', 'preview', 'table', 'diff']);
export const CoreChatFileViewModeSchema = fileViewMode;
const capabilityStateJson = canopyJsonValueSchemaWithin(8 * 1024 * 1024);

const createTab = z.strictObject({
  type: z.literal('chat.create_tab'),
  tabId: id,
  seedTab: json.optional(),
  seedFileRef: CoreChatFileRefSchema.optional(),
  starter: z.boolean().optional(),
  title: z.string().optional(),
  providerType: providerType.optional(),
  model: z.string().optional(),
  defaultStampModel: z.string().optional(),
  modelConfig: modelConfig.optional(),
  planMode: z.boolean().optional(),
  proposalMode: z.enum(['optional', 'required']).optional(),
  pluginSelections: json.optional(),
  deferredToolsAllowed: z.boolean().optional(),
  interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).optional(),
  selectedRepoId: id.optional(),
  approvalMode: z.string().optional(),
  aiCreditsRouting: json.optional(),
  subscriptionBillingOverride: z.boolean().optional(),
});
const createChatTab = createTab.extend({
  modelConfig: modelConfig
    .extend({ thinkingLevel: z.string().nullable().optional() })
    .optional(),
  pluginSelections: capabilityStateJson.optional(),
  sidebarItemGroupId: z
    .string()
    .max(80)
    .regex(/^grp-[a-z0-9][a-z0-9-]*$/)
    .optional(),
  modelSelectionMode: z.literal('auto').optional(),
  cloudWorktreeId: id.optional(),
  pairedCreateGuardId: id.optional(),
  activate: z.boolean().optional(),
  executionHarness: z
    .enum(['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode'])
    .optional(),
});
const createFileTab = z.strictObject({
  type: z.literal('chat.create_file_tab'),
  tabId: id,
  activate: z.boolean().optional(),
  fileRef: CoreChatFileRefSchema.optional(),
  title: z.string().optional(),
  viewMode: fileViewMode.optional(),
  pinned: z.boolean().optional(),
  pairedCreateGuardId: id.optional(),
});
export const CORE_CHAT_MAX_TABS = 1_000;
export const CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS = 256;
export const CORE_CHAT_INITIAL_TITLE_MAX_LENGTH = 4_096;
export const CORE_CHAT_INITIAL_TITLE_CLOSED = 'initial_title_closed';
export const CORE_CHAT_INSTRUCTIONS_CLOSED = 'instructions_closed';

const settingsPatch = z.strictObject({
  customTitle: z
    .string()
    .min(1)
    .max(CHAT_CUSTOM_TITLE_MAX_LENGTH)
    .regex(/^\S(?:[\s\S]*\S)?(?![\s\S])/)
    .nullable()
    .optional(),
  unread: z.boolean().optional(),
  description: z.string().optional(),
  autoArchive: z.boolean().nullable().optional(),
  pinned: z.boolean().optional(),
  fileViewMode: fileViewMode.nullable().optional(),
  fileDiffContext: json.optional(),
  title: z.string().optional(),
  providerType: providerType.optional(),
  model: z.string().optional(),
  modelSelectionMode: z.literal('auto').nullable().optional(),
  modelExplicitlyChosen: z.boolean().optional(),
  billingExplicitlyChosen: z.boolean().optional(),
  sdkSessionId: z.string().nullable().optional(),
  globalInstructionsSnapshot: z.string().optional(),
  modelConfig: modelConfig.optional(),
  thinkingLevel: z.string().optional(),
  codexFastModeEnabled: z.boolean().nullable().optional(),
  planMode: z.boolean().optional(),
  proposalMode: z.enum(['optional', 'required']).optional(),
  pluginSelections: json.optional(),
  disabledGlobalPluginSelections: json.nullable().optional(),
  deferredToolsAllowed: z.boolean().optional(),
  interfaceMode: z
    .enum(['canopy', 'claude-code', 'auto'])
    .nullable()
    .optional(),
  selectedRepoId: id.nullable().optional(),
  attentionDismissedAt: z.number().nonnegative().nullable().optional(),
  aiCreditsRouting: json.nullable().optional(),
  subscriptionBillingOverride: z.boolean().optional(),
  sharedRun: json.nullable().optional(),
  scheduledSendDraft: z
    .strictObject({ runAt: z.string() })
    .nullable()
    .optional(),
  pendingRevertAttachmentPath: z.null().optional(),
  newChatStartedWatcherPending: z.boolean().nullable().optional(),
  newChatStartedWatcherFiredAt: z.string().nullable().optional(),
  pendingPlanExit: json.nullable().optional(),
  pendingPlanExitRequestId: id.nullable().optional(),
  trackedPlanImplementation:
    TrackedPlanImplementationInputSchema.nullable().optional(),
  trackedPlanId: id.nullable().optional(),
  trackedPlanSource: z.string().nullable().optional(),
  trackedPlanReviewStatus: z.string().nullable().optional(),
  hasOutstandingProposal: z.boolean().optional(),
  latestRevisionNumber: revision.nullable().optional(),
  pendingSystemInstructions: z
    .array(canopyJsonValueSchemaWithin(CORE_CHAT_MAX_INSTRUCTION_BYTES))
    .max(CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS)
    .nullable()
    .optional(),
  agentArtifactCarryByTurn: canopyJsonValueSchemaWithin(
    CORE_CHAT_MAX_ARTIFACT_CARRY_BYTES,
  )
    .nullable()
    .optional(),
});

const createAction = z.discriminatedUnion('type', [
  createChatTab,
  createFileTab,
]);
export const CoreChatPairedCreateSeedSchema = createTab
  .pick({
    providerType: true,
    model: true,
    defaultStampModel: true,
    modelConfig: true,
    deferredToolsAllowed: true,
    subscriptionBillingOverride: true,
    title: true,
    proposalMode: true,
    interfaceMode: true,
    selectedRepoId: true,
    approvalMode: true,
    starter: true,
  })
  .extend({
    activate: z.literal(true).optional(),
    aiCreditsRouting: z
      .strictObject({
        active: z.boolean(),
        scope: z.enum(['session', 'persistent']),
        activatedAt: z.number().nonnegative(),
        resetsAt: z.number().nonnegative().optional(),
        modelId: z.string().optional(),
      })
      .optional(),
  })
  .strict();
const pairedMarkGuard = { pairedSettingsGuardId: id.optional() };
const updateAction = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chat.reject_plan_implementation_delivery'),
    chatId: id,
    userMessageId: TrackedPlanImplementationInputSchema.shape.userMessageId,
  }),
  z.strictObject({
    type: z.literal('chat.activate_tab'),
    tabId: id,
    ...pairedMarkGuard,
  }),
  z.strictObject({
    type: z.literal('chat.reorder_tabs'),
    tabIds: z.array(id).max(CORE_CHAT_MAX_TABS),
  }),
  z.strictObject({
    type: z.literal('chat.patch_tab_settings'),
    tabId: id,
    patch: settingsPatch,
    fileRef: CoreChatFileRefSchema.optional(),
    expectedPendingPlanExitRequestId: id.optional(),
    expectedTrackedPlanRevision: z
      .strictObject({ planId: id, revisionNumber: revision })
      .optional(),
    expectedPluginSelections: json.optional(),
    basedOnChatPlugins: z
      .strictObject({
        pluginSelections: json.optional(),
        disabledGlobalPluginSelections: json.optional(),
        deferredToolsAllowed: z.boolean().optional(),
      })
      .optional(),
    basedOnDefaultsRevision: z.string().min(1).max(64).optional(),
    appendedSystemInstruction:
      CoreChatPendingSystemInstructionsSchema.element.optional(),
    remoteCaller: z
      .strictObject({
        oneWindow: z.literal(true).optional(),
        legacyCodexEffort: z.literal(true).optional(),
        terminalRuns: z.literal(true).optional(),
        fileGuardId: id.optional(),
      })
      .optional(),
    pairedSettingsGuardId: id.optional(),
  }),
  z.strictObject({
    type: z.literal('chat.set_model'),
    tabId: id,
    model: z.string().nullable(),
    providerType,
    executionHarness: z.string().optional(),
    settings: z
      .strictObject({
        thinkingLevel: z.string(),
        modelConfig,
        codexFastModeEnabled: z.boolean(),
        interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).nullable(),
      })
      .optional(),
    preserveModelSelectionMode: z.literal(true).optional(),
    autoRoutedMessageId: id.optional(),
    notice: json.optional(),
    expectedProviderType: providerType.optional(),
    requireProviderSwitchConfirmation: z.literal(true).optional(),
    legacyCodexEffort: z.literal(true).optional(),
    publishGuardId: id.optional(),
  }),
  z.strictObject({
    type: z.literal('chat.set_approval_mode'),
    tabId: id,
    approvalMode: z.enum(['ask', 'auto', 'full-access']),
  }),
  z.strictObject({
    type: z.literal('chat.mark_read'),
    chatId: id,
    attentionVersion: revision.optional(),
    transcriptRevision: revision.optional(),
    ...pairedMarkGuard,
  }),
  z.strictObject({
    type: z.literal('chat.mark_unread'),
    chatId: id,
    manual: z.literal(true).optional(),
    ...pairedMarkGuard,
  }),
  z.strictObject({
    type: z.literal('chat.mark_archive_read'),
    archiveEntryId: id,
    unread: z.boolean(),
    ...pairedMarkGuard,
  }),
  z.strictObject({
    type: z.literal('chat.mark_all_archives_read'),
    ...pairedMarkGuard,
  }),
  z.strictObject({
    type: z.literal('chat.dismiss_attention'),
    chatId: id,
    attentionVersion: revision.optional(),
    transcriptRevision: revision.optional(),
    ...pairedMarkGuard,
  }),
  z.strictObject({
    type: z.literal('chat.commit_initial_title'),
    tabId: id,
    description: z.string().min(1).max(CORE_CHAT_INITIAL_TITLE_MAX_LENGTH),
  }),
  z.strictObject({
    type: z.literal('chat.record_withheld_settings'),
    tabId: id,
    files: z
      .array(
        z.strictObject({
          path: z.string().min(1).max(4096),
          kind: z.enum(['new', 'changed', 'removed']),
          readable: z.boolean(),
        }),
      )
      .max(AGENT_SETTINGS_FILES_MAX),
    unsearched: z.boolean(),
    endedBackgroundWork: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('chat.record_bot_mode_change'),
    tabId: id,
    before: BotModeSchema.nullable().optional(),
    mode: BotModeSchema.nullable(),
  }),
  z.strictObject({
    type: z.literal('chat.record_lost_bot_trigger'),
    tabId: id,
    eventKey: z.string().regex(/^[0-9a-f]{32}$/),
    source: z.enum(BOT_TRIGGER_SOURCES),
    title: z.string().max(500),
    occurredAt: z.iso.datetime(),
  }),
  z.strictObject({
    type: z.literal('chat.reopen_plan_review'),
    tabId: id,
    requestId: id,
    planId: id,
    revisionNumber: revision,
  }),
]);
const closeMode = z.enum(['archive', 'discard_empty', 'discard']);
const replacement = {
  replacementTabId: id.optional(),
  replacementTab: createTab.optional(),
};
const archiveAction = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chat.archive_tab'),
    tabId: id,
    unread: z.boolean().optional(),
    keepSession: z.boolean().optional(),
    pairedCloseGuardId: id.optional(),
  }),
  z.strictObject({
    type: z.literal('chat.restore_archive'),
    archiveEntryId: id,
    targetTabId: id.optional(),
    pairedRestoreGuardId: id.optional(),
  }),
]);
const pairedCloseGuard = { pairedCloseGuardId: id.optional() };
const deleteAction = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chat.close_tab'),
    tabId: id,
    mode: closeMode,
    scope: z.literal('tab').optional(),
    ...replacement,
    ...pairedCloseGuard,
  }),
  z.strictObject({
    type: z.literal('chat.close_tabs'),
    targets: z
      .array(z.strictObject({ tabId: id, mode: closeMode }))
      .min(1)
      .max(1_000),
    ...replacement,
    ...pairedCloseGuard,
  }),
]);
const forkDestination = z.strictObject({
  type: z.literal('chat.create_tab'),
  tabId: id,
  seedTab: json,
  seedFileRef: CoreChatFileRefSchema.optional(),
});
const forkAction = z.strictObject({
  type: z.literal('chat.fork_tab'),
  sourceTabId: id,
  targetTabId: id,
  atMessageId: id.optional(),
  sourceSdkSessionId: z.string().optional(),
  answersOpenCalls: z.literal(true).optional(),
  syncWarning: z.string().optional(),
  cloneMode: z.enum(['continuation', 'in-place']).optional(),
  fastMode: z.boolean().optional(),
  destinationCreate: forkDestination.optional(),
  activate: z.boolean().optional(),
  pairedContinuation: z
    .strictObject({
      guardId: id,
      summarySha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
});

const envelope = {
  projectId: id,
  worktreeId: id,
  commandId: id,
  origin: origin.optional(),
  expectedRevision: revision.optional(),
  expectedTabRevision: revision.optional(),
  _meta: keyedMetadata,
};

export const CORE_CHAT_CREATE_SCHEMA_REVISION = 2;

export const CoreChatCreateParamsSchema = z.strictObject({
  ...envelope,
  action: createAction,
  revision: z.literal(CORE_CHAT_CREATE_SCHEMA_REVISION).optional(),
});
export const CORE_CHAT_UPDATE_SCHEMA_REVISION = 2;

export const CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION = 3;

export const CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION = 2;

export const CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION = 3;

export const CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION = 4;

export const CORE_CHAT_MESSAGE_SEND_AUTOMATION_RUN_REVISION = 5;

export const CORE_CHAT_MESSAGE_SEND_TURN_VARIABLES_REVISION = 6;

export const CORE_CHAT_MESSAGE_SEND_ASSISTANT_VARIABLES_REVISION = 8;

export const CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION = 9;

export const CORE_CHAT_MESSAGE_SEND_OUTSIDE_EVENT_REVISION = 10;

export const CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION = 11;

export const CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION = 12;

export const CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_REVISION = 13;

export const CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION = 14;

export const CORE_CHAT_MESSAGE_SEND_OUTSIDE_AGENT_REVISION = 15;

export const CORE_CHAT_MESSAGE_SEND_SCHEDULE_SERVERS_REVISION = 17;

export const CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION = 18;

export const CORE_CHAT_MESSAGE_SEND_LAUNCHED_BOTS_REVISION =
  CORE_CHAT_MESSAGE_SEND_SCHEDULE_SERVERS_REVISION;

export const CORE_CHAT_MESSAGE_SEND_QUEUED_SETUP_REVISION = 19;

export const CORE_CHAT_MESSAGE_SEND_WRITTEN_BY_PERSON_REVISION = 20;

const capabilityBundleRef = z.strictObject({
  version: z.number().int(),
  digest: z.string().min(1),
});

export const CoreChatCapabilityStateSchema = z.strictObject({
  capabilityBundles: z.strictObject({
    activeBundle: capabilityBundleRef.optional(),
    pendingBundle: capabilityBundleRef.optional(),
  }),
  capabilityBundleStateVersion: z.number().int().nonnegative(),
  capabilitySelections: capabilityStateJson.optional(),
  inheritedCapabilitySelections: capabilityStateJson.optional(),
  capabilityDefaultsRevision: z.string().min(1).max(64).optional(),
  capabilityUnavailable: capabilityStateJson.optional(),
  capabilityPruned: capabilityStateJson.optional(),
  warnings: z.array(z.string()),
});

export const CoreChatUpdateParamsSchema = z
  .strictObject({
    ...envelope,
    action: updateAction,
    revision: z
      .union([
        z.literal(CORE_CHAT_UPDATE_SCHEMA_REVISION),
        z.literal(CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION),
      ])
      .optional(),
  })
  .refine(
    (params) =>
      params.action.type !== 'chat.set_model' ||
      params.action.model !== null ||
      params.revision === CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION,
    { message: 'Clearing the model needs revision 3.' },
  )
  .meta({
    if: {
      properties: {
        action: {
          properties: {
            type: { const: 'chat.set_model' },
            model: { type: 'null' },
          },
          required: ['type', 'model'],
        },
      },
      required: ['action'],
    },
    then: {
      properties: {
        revision: { const: CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION },
      },
      required: ['revision'],
    },
  });
export const CoreChatArchiveParamsSchema = z.strictObject({
  ...envelope,
  action: archiveAction,
});
export const CORE_CHAT_DELETE_TAB_SCOPE_REVISION = 2;

export const CoreChatDeleteParamsSchema = z
  .strictObject({
    ...envelope,
    action: deleteAction,
    revision: z.literal(CORE_CHAT_DELETE_TAB_SCOPE_REVISION).optional(),
  })
  .refine(
    (params) =>
      params.action.type !== 'chat.close_tab' ||
      params.action.scope === undefined ||
      (params.revision === CORE_CHAT_DELETE_TAB_SCOPE_REVISION &&
        params.action.mode === 'archive'),
    { message: 'A tab-scoped close archives, at revision 2.' },
  )
  .meta({
    if: {
      properties: {
        action: {
          properties: { type: { const: 'chat.close_tab' } },
          required: ['type', 'scope'],
        },
      },
      required: ['action'],
    },
    then: {
      properties: {
        revision: { const: CORE_CHAT_DELETE_TAB_SCOPE_REVISION },
        action: { properties: { mode: { const: 'archive' } } },
      },
      required: ['revision'],
    },
  });
export const CORE_CHAT_FORK_SCHEMA_REVISION = 2;

export const CoreChatForkParamsSchema = z.strictObject({
  ...envelope,
  action: forkAction,
  revision: z.literal(CORE_CHAT_FORK_SCHEMA_REVISION).optional(),
});

export const PrimaryChatRefusalSchema = z.strictObject({
  code: z.literal('primary_chat_protected'),
  operation: z.enum([
    'delete',
    'archive',
    'fork',
    'close',
    'move',
    'auto_archive',
  ]),
});

type Agrees<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const primaryChatRefusalAgrees: Agrees<
  z.output<typeof PrimaryChatRefusalSchema>,
  PrimaryChatRefusal
> = true;
void primaryChatRefusalAgrees;

export const CoreChatLifecycleResultSchema = z
  .object({
    commandId: id,
    revision,
    outcome: z.enum([
      'applied',
      'already_applied',
      'conflict',
      'not_found',
      'rejected',
    ]),
    reason: z.string().optional(),
    refusal: PrimaryChatRefusalSchema.optional(),
    entityId: id.optional(),
    messageId: id.optional(),
    archivedAt: z.string().optional(),
    model: z
      .object({
        id: z.string().nullable(),
        thinkingLevel: z.string().nullable(),
        fastMode: z.boolean().optional(),
      })
      .optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CoreChatLifecycleErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.scopeReadOnly',
      'core.chat.invalidState',
      'core.chat.revisionConflict',
      'core.chat.notFound',
      'core.chat.scope.storageUnresolved',
    ])
    .optional(),
  retry: z.discriminatedUnion('kind', [
    CanopyRetryDirectiveSchema.options[0],
    CanopyRetryDirectiveSchema.options[2],
    CanopyRetryDirectiveSchema.options[3],
  ]),
});

export const CoreChatForkErrorSchema = CoreChatLifecycleErrorSchema.extend({
  code: z
    .enum([
      'core.chat.scopeReadOnly',
      'core.chat.notFound',
      'core.chat.revisionConflict',
      'core.chat.forkBoundaryNotFound',
      'core.chat.notTransferable',
      'core.chat.limitReached',
      'core.chat.scope.storageUnresolved',
    ])
    .optional(),
});
