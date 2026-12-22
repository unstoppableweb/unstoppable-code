import { TrackedPlanImplementationInputSchema } from '../../chat-plan-review';
import { z } from 'zod';
import type { PrimaryChatRefusal } from '../../../chat-targets';
import { CODEX_SPEEDS } from '../../../automations';

// Nested core modules use ../../ for common canopy-core contracts.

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

const id = z.string().min(1).max(512);
const revision = z.number().int().nonnegative();
const json = CanopyJsonValueSchema;
export const CoreChatFileRefSchema = z.strictObject({
  fileRootId: id,
  relativePath: z
    .string()
    .min(1)
    .regex(/^(?!\/)(?![A-Za-z]:)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\\0]+$/),
});
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: id,
});
const origin = z.enum(['desktop', 'portal']);
/** A chat's model settings: thinking, speed and Codex context window. */
export const CoreChatModelConfigSchema = z.strictObject({
  thinkingLevel: z.string().optional(),
  fastMode: z.boolean().optional(),
  // A Codex context window preset, or tokens at or above the 128K floor
  // (`CODEX_CONTEXT_WINDOW_FLOOR` in desktop-shared).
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
  'antigravity',
]);
const fileViewMode = z.enum(['raw', 'preview', 'table', 'diff']);
/**
 * A capability state detail, bounded by a framed binding's 8 MiB frame
 * rather than the 32 KiB JSON detail bound: a large selection's pruning list
 * exceeds that, and the PUT answers it whole (CAN-6092).
 */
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
/**
 * `core.chat.create`'s own tab create. Revision 2 (CAN-6924) adds the cloud
 * create's fields; a replacement tab stays the plain create above.
 */
const createChatTab = createTab.extend({
  /** Revision 2 also takes `thinkingLevel: null`, the cloud's explicit default. */
  modelConfig: modelConfig
    .extend({ thinkingLevel: z.string().nullable().optional() })
    .optional(),
  /** A capability selection, sized as the capability state it builds. */
  pluginSelections: capabilityStateJson.optional(),
  /** Revision 2: the cloud sidebar group a new task joins. */
  sidebarItemGroupId: z
    .string()
    .max(80)
    .regex(/^grp-[a-z0-9][a-z0-9-]*$/)
    .optional(),
  /** Revision 2: the cloud chat picks its model per turn. */
  modelSelectionMode: z.literal('auto').optional(),
  /** Revision 2: the cloud repository worktree a tab runs in (its CloudWorktree id). */
  cloudWorktreeId: id.optional(),
});
const createFileTab = z.strictObject({
  type: z.literal('chat.create_file_tab'),
  tabId: id,
  activate: z.boolean().optional(),
  fileRef: CoreChatFileRefSchema.optional(),
  title: z.string().optional(),
  viewMode: fileViewMode.optional(),
  pinned: z.boolean().optional(),
});
/** The most tabs one chat update may reorder (CAN-9223). */
export const CORE_CHAT_MAX_TABS = 1_000;
/** The most pending system instructions one chat update may set (CAN-9223). */
export const CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS = 256;

const settingsPatch = z.strictObject({
  customTitle: z
    .string()
    .min(1)
    .max(CHAT_CUSTOM_TITLE_MAX_LENGTH)
    // The absolute end assertion also rejects trailing newline whitespace.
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
    .array(json)
    .max(CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS)
    .nullable()
    .optional(),
  agentArtifactCarryByTurn: json.nullable().optional(),
});

const createAction = z.discriminatedUnion('type', [
  createChatTab,
  createFileTab,
]);
const updateAction = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chat.reject_plan_implementation_delivery'),
    chatId: id,
    userMessageId: TrackedPlanImplementationInputSchema.shape.userMessageId,
  }),
  z.strictObject({ type: z.literal('chat.activate_tab'), tabId: id }),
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
    /** The revision a plan approval reviewed; a mismatch refuses (CAN-9448). */
    expectedTrackedPlanRevision: z
      .strictObject({ planId: id, revisionNumber: revision })
      .optional(),
    expectedPluginSelections: json.optional(),
    /**
     * With a `pluginSelections` patch: the stamp of the project defaults the
     * picker showed, which a cloud chat's save is refused against when they
     * changed meanwhile (CAN-9977).
     */
    basedOnDefaultsRevision: z.string().min(1).max(64).optional(),
  }),
  z.strictObject({
    type: z.literal('chat.set_model'),
    tabId: id,
    /** Revision 3 also takes null: the chat's chosen model is cleared. */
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
    /** The provider a remote caller's change was decided on (CAN-7868). */
    expectedProviderType: providerType.optional(),
    /** Require confirmation before switching provider on a started chat. */
    requireProviderSwitchConfirmation: z.literal(true).optional(),
    /** Reject overwriting persistent effort from a legacy controller. */
    legacyCodexEffort: z.literal(true).optional(),
    /** Opaque correlation id for main's live pairing/publication guard. */
    publishGuardId: id.optional(),
  }),
  // Approval mode never travels in a settings patch.
  z.strictObject({
    type: z.literal('chat.set_approval_mode'),
    tabId: id,
    approvalMode: z.enum(['ask', 'auto', 'full-access']),
  }),
  // A read or attention acknowledgement names what it saw (CAN-7866): the
  // chat's marker revision (`attentionVersion`) and its committed transcript
  // revision (`transcriptRevision`).
  z.strictObject({
    type: z.literal('chat.mark_read'),
    chatId: id,
    attentionVersion: revision.optional(),
    transcriptRevision: revision.optional(),
  }),
  // `manual` marks a user's explicit "Mark as unread"; automatic marks omit it.
  z.strictObject({
    type: z.literal('chat.mark_unread'),
    chatId: id,
    manual: z.literal(true).optional(),
  }),
  z.strictObject({
    type: z.literal('chat.mark_archive_read'),
    archiveEntryId: id,
    unread: z.boolean(),
  }),
  z.strictObject({ type: z.literal('chat.mark_all_archives_read') }),
  z.strictObject({
    type: z.literal('chat.dismiss_attention'),
    chatId: id,
    attentionVersion: revision.optional(),
    transcriptRevision: revision.optional(),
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
  }),
  z.strictObject({
    type: z.literal('chat.restore_archive'),
    archiveEntryId: id,
    targetTabId: id.optional(),
  }),
]);
const deleteAction = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chat.close_tab'),
    tabId: id,
    mode: closeMode,
    /** Revision 2, with mode `archive`: this tab alone, even a task's first. */
    scope: z.literal('tab').optional(),
    ...replacement,
  }),
  z.strictObject({
    type: z.literal('chat.close_tabs'),
    targets: z
      .array(z.strictObject({ tabId: id, mode: closeMode }))
      .min(1)
      .max(1_000),
    ...replacement,
  }),
]);
// Legacy fork carries only an empty destination tab, so its create shape is closed to seeds.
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
  syncWarning: z.string().optional(),
  /**
   * `continuation` clones into a new tab (desktop OpenCode); `in-place`
   * continues an ended cloud chat on its own tab from `sourceSdkSessionId`,
   * the ended session the client saw (CAN-6106).
   */
  cloneMode: z.enum(['continuation', 'in-place']).optional(),
  /** Fast mode for the session an `in-place` continue creates. */
  fastMode: z.boolean().optional(),
  destinationCreate: forkDestination.optional(),
  /**
   * `false` commits the fork without making it the scope's active tab
   * (CAN-10546: a background Bot turn's fork). Absent or `true` activates it.
   */
  activate: z.boolean().optional(),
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

/**
 * The minor schema revision `core.chat.create` serves (protocol rule 5,
 * CAN-6924): revision 2 takes the cloud create's fields (sidebar group, Auto,
 * repository worktree, a null thinking level) and answers the created chat
 * and the sidebar groups as `POST /cloud/workspaces/:id/chats` answers them.
 * Sent only when advertised; a client that does not send it gets revision 1.
 */
export const CORE_CHAT_CREATE_SCHEMA_REVISION = 2;

export const CoreChatCreateParamsSchema = z.strictObject({
  ...envelope,
  action: createAction,
  /** Revision 2, sent only when the runtime advertises it. */
  revision: z.literal(CORE_CHAT_CREATE_SCHEMA_REVISION).optional(),
});
/**
 * The minor schema revision `core.chat.update` serves (protocol rule 5,
 * CAN-6092): revision 2 adds a `pluginSelections` patch's `capabilities`. A
 * runtime advertises it in its manifest; a client asks for it with `revision`
 * only when it is advertised, and a client that does not ask gets revision 1
 * output.
 */
export const CORE_CHAT_UPDATE_SCHEMA_REVISION = 2;

/**
 * Revision 3 of `core.chat.update` (CAN-6924): everything revision 2 takes,
 * and `chat.set_model`'s `model` may be null, which clears the chat's chosen
 * model as `PATCH /cloud/chats/:id` with a null `modelDefinitionId` does.
 * Its output is revision 2's.
 */
export const CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION = 3;

/**
 * The minor schema revision `core.chat.message.send` serves (protocol rule 5,
 * CAN-6092): revision 2 adds what the web core's send accepted the turn with
 * (its session, model, routing and capability state). Asked for with
 * `revision` only when advertised; a client that does not ask gets revision
 * 1 output.
 */
export const CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION = 2;

/**
 * Revision 3 of `core.chat.message.send` (CAN-6828): the send may carry
 * `expectedPrincipalId`, the account it was pressed under, as the runtime's
 * `core.runtime.initialize` names it. The runtime refuses it with
 * `core.chat.message.accountChanged` when the connection serves another
 * account, before it sends anything. Its output is revision 2's.
 */
export const CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION = 3;

/**
 * Revision 4 of `core.chat.message.send` (CAN-6924): everything revision 3
 * takes, and `modelConfig.thinkingLevel` may be null, the reset to the
 * model's default, and `retryUncertain` marks a resend whose first answer
 * was lost, so the runtime looks for the turn it accepted under the key
 * before anything else. Its output is revision 2's.
 */
export const CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION = 4;

const capabilityBundleRef = z.strictObject({
  version: z.number().int(),
  digest: z.string().min(1),
});

/**
 * A chat's capability state, with the fields `PUT /cloud/chats/:id/capabilities`
 * answers (CAN-6092): what a selection patch or a send left on the web core.
 * Output only; the desktop core never sets it.
 */
export const CoreChatCapabilityStateSchema = z.strictObject({
  capabilityBundles: z.strictObject({
    activeBundle: capabilityBundleRef.optional(),
    pendingBundle: capabilityBundleRef.optional(),
  }),
  capabilityBundleStateVersion: z.number().int().nonnegative(),
  capabilitySelections: capabilityStateJson.optional(),
  inheritedCapabilitySelections: capabilityStateJson.optional(),
  /** The stamp of the defaults the selections used (CAN-9977). */
  capabilityDefaultsRevision: z.string().min(1).max(64).optional(),
  capabilityUnavailable: capabilityStateJson.optional(),
  capabilityPruned: capabilityStateJson.optional(),
  warnings: z.array(z.string()),
});

export const CoreChatUpdateParamsSchema = z
  .strictObject({
    ...envelope,
    action: updateAction,
    /** Revision 2 or 3, sent only when the runtime advertises it. */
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
  // Zod refinements do not emit JSON Schema; publish the same wire rule.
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
/**
 * Revision 2 of `core.chat.delete` (CAN-6924): `chat.close_tab` may carry
 * `scope: 'tab'` with mode `archive`, which closes that tab alone, even a
 * task's first chat, whose remaining tab then leads the task, as `DELETE
 * /cloud/chats/:id?scope=tab` does. Without it, closing a task's first chat
 * archives the task. Its output is revision 1's.
 */
export const CORE_CHAT_DELETE_TAB_SCOPE_REVISION = 2;

export const CoreChatDeleteParamsSchema = z
  .strictObject({
    ...envelope,
    action: deleteAction,
    /** Revision 2, sent only when the runtime advertises it. */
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
  // Zod refinements do not emit JSON Schema; publish the same wire rule.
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
/**
 * The minor schema revision `core.chat.fork` serves (protocol rule 5,
 * CAN-6924): revision 2 answers the forked or continued cloud chat as
 * `POST /cloud/chats/:id/fork` answers it. Asked for with `revision` only
 * when advertised; a client that does not ask gets revision 1 output.
 */
export const CORE_CHAT_FORK_SCHEMA_REVISION = 2;

export const CoreChatForkParamsSchema = z.strictObject({
  ...envelope,
  action: forkAction,
  /** Revision 2 output, sent only when the runtime advertises it. */
  revision: z.literal(CORE_CHAT_FORK_SCHEMA_REVISION).optional(),
});

/**
 * Typed reason of a refused Primary chat operation (`PrimaryChatRefusal` in
 * `@canopy/protocol/chat-targets`). Kept as a type-only import of that module,
 * as `core/bots/record.ts` does (CAN-6351); the check below keeps both in
 * agreement in both directions.
 */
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
    /**
     * Set with `outcome: 'rejected'` when the command would delete, archive,
     * fork, close, move or auto-archive a Bot's Primary chat (BOTS-04).
     */
    refusal: PrimaryChatRefusalSchema.optional(),
    entityId: id.optional(),
    messageId: id.optional(),
    /** Set when the command archived chats: the archive entries' `archivedAt`. */
    archivedAt: z.string().optional(),
    /**
     * A `chat.set_model` change's model as the chat now has it, when the
     * core reports it (CAN-6092): the resolved id (a gateway row's new id on
     * its first pick) and the settings the change confirmed.
     */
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
      // CAN-9199 S27a: the daemon chat host refused before admitting the
      // command, since its scope's storage did not resolve while a deletion
      // fence was held (kind unavailable, retry never).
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
