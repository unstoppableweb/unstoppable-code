import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

/**
 * Search reads the local catalog; load asks the chat's reload lifecycle
 * (CAN-4127) to enable items, so it carries the chat write grant. `host`
 * gates the launching desktop's proven-peer reverse host-request bridge
 * (`core.agent.deferredTools.hostRequests` / `.hostRequest.respond`, CAN-9909).
 */
export const CORE_AGENT_DEFERRED_TOOLS_GRANTS = {
  search: 'core.catalog.read',
  load: 'core.chat.write',
  host: 'core.agent.deferredTools.host',
} as const;

const ID = z.string().min(1).max(512);
/** At most twenty queries or fifty refs, with room to spare. */
export const DEFERRED_TOOLS_REQUEST_JSON_MAX_BYTES = 65_536;
/** A chat's plugin selections: refs, collections and MCP auth preferences. */
export const DEFERRED_TOOLS_SELECTIONS_JSON_MAX_BYTES = 1_048_576;
/** The most top-level keys a request's tool input may hold (CAN-9223). */
export const DEFERRED_TOOLS_REQUEST_MAX_ENTRIES = 1_000;
/** The most top-level keys a request's plugin selections may hold (CAN-9223). */
export const DEFERRED_TOOLS_SELECTIONS_MAX_ENTRIES = 1_000;

/** A deferred tool input as a JSON object. */
export const DeferredToolsJsonObjectSchema = z
  .record(
    z.string(),
    canopyJsonValueSchemaWithin(DEFERRED_TOOLS_REQUEST_JSON_MAX_BYTES),
  )
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).length <=
      DEFERRED_TOOLS_REQUEST_JSON_MAX_BYTES,
    'A deferred tools request is too large.',
  );
/** A chat's plugin selections as a JSON object. */
export const DeferredToolsSelectionsJsonSchema = z
  .record(
    z.string(),
    canopyJsonValueSchemaWithin(DEFERRED_TOOLS_SELECTIONS_JSON_MAX_BYTES),
  )
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).length <=
      DEFERRED_TOOLS_SELECTIONS_JSON_MAX_BYTES,
    'The chat selections are too large.',
  );

/**
 * The chat whose tools a call searches or loads: its project, worktree and
 * chat (a managed delegate's own `delegation-<id>` chat). The host supplies
 * it from the calling session, never from tool input.
 */
export const DeferredToolsRecipientSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  chatId: ID,
});
export type DeferredToolsRecipient = z.output<
  typeof DeferredToolsRecipientSchema
>;

/**
 * The calling session's provider and selections, which decide what the
 * catalog offers it; host-local, from the session, never from tool input.
 */
export const DeferredToolsSessionSchema = z.strictObject({
  providerType: z
    .enum([
      'claude',
      'codex',
      'ollama',
      'cursor',
      'opencode',
      'copilot',
      'antigravity',
    ])
    .optional(),
  interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).optional(),
  assistantMode: z
    .enum(['default', 'app-advisor', 'pipeline-editor'])
    .optional(),
  pluginSelections: boundedRecord(
    DeferredToolsSelectionsJsonSchema,
    DEFERRED_TOOLS_SELECTIONS_MAX_ENTRIES,
  ).optional(),
});
export type DeferredToolsSession = z.output<typeof DeferredToolsSessionSchema>;

const requestInput = boundedRecord(
  DeferredToolsJsonObjectSchema,
  DEFERRED_TOOLS_REQUEST_MAX_ENTRIES,
);

export const DeferredToolsSearchParamsSchema = z.strictObject({
  recipient: DeferredToolsRecipientSchema,
  session: DeferredToolsSessionSchema,
  /** SearchDeferredTools input, re-validated with the tool's schema. */
  input: requestInput,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const DeferredToolsLoadParamsSchema = z.strictObject({
  recipient: DeferredToolsRecipientSchema,
  session: DeferredToolsSessionSchema,
  /** LoadDeferredTools input, re-validated with the tool's schema. */
  input: requestInput,
  /** The provider's id for this tool call; the reload waits for its result. */
  toolCallId: ID.optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

/** What a deferred tools call reports back to the agent that made it. */
export const DeferredToolsReportSchema = z.strictObject({
  accepted: z.boolean(),
  /** The agent-facing report: the search results or the load result. */
  report: z.string().max(1_000_000),
});
export type DeferredToolsReport = z.output<typeof DeferredToolsReportSchema>;

export const DeferredToolsProviderSchema = z.enum([
  'claude',
  'codex',
  'ollama',
  'opencode',
  'copilot',
  'antigravity',
]);
export type DeferredToolsProvider = z.output<
  typeof DeferredToolsProviderSchema
>;

export const DeferredToolsResourceKindSchema = z.enum([
  'skill',
  'plugin',
  'mcp',
]);
export type DeferredToolsResourceKind = z.output<
  typeof DeferredToolsResourceKindSchema
>;

export const DeferredToolsSearchToolInputSchema = z.object({
  queries: z
    .array(
      z.object({
        text: z.string().trim().min(1),
        kinds: z
          .array(DeferredToolsResourceKindSchema)
          .min(1)
          .max(3)
          .optional(),
        limit: z.number().int().min(1).max(20).optional(),
      }),
    )
    .min(1)
    .max(20),
});
export type DeferredToolsSearchToolInput = z.output<
  typeof DeferredToolsSearchToolInputSchema
>;

export const DeferredToolsLoadToolInputSchema = z.object({
  items: z
    .array(
      z.object({
        ref: z.string().trim().min(1),
      }),
    )
    .min(1)
    .max(50),
});
export type DeferredToolsLoadToolInput = z.output<
  typeof DeferredToolsLoadToolInputSchema
>;

export const DeferredToolsSkillRefSchema = z.strictObject({
  sourceId: ID,
  skillName: ID,
});
export type DeferredToolsSkillRef = z.output<
  typeof DeferredToolsSkillRefSchema
>;

export const DeferredToolsPluginRefSchema = z.strictObject({
  marketplaceId: ID,
  pluginName: ID,
});
export type DeferredToolsPluginRef = z.output<
  typeof DeferredToolsPluginRefSchema
>;

export const DeferredToolsMcpServerOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('personal') }),
  z.strictObject({ type: z.literal('organization'), organizationId: ID }),
]);
export type DeferredToolsMcpServerOwner = z.output<
  typeof DeferredToolsMcpServerOwnerSchema
>;

export const DeferredToolsMcpServerRefSchema = z.strictObject({
  serverId: ID,
  configId: ID,
  owner: DeferredToolsMcpServerOwnerSchema.optional(),
});
export type DeferredToolsMcpServerRef = z.output<
  typeof DeferredToolsMcpServerRefSchema
>;

export const DeferredToolsPlainMcpServerRefSchema = z.strictObject({
  serverId: ID,
  configId: ID,
});
export type DeferredToolsPlainMcpServerRef = z.output<
  typeof DeferredToolsPlainMcpServerRefSchema
>;

export const DeferredToolsNormalizedSelectionsSchema = z.strictObject({
  collectionIds: z.array(ID).max(512),
  skillRefs: z.array(DeferredToolsSkillRefSchema).max(2_000),
  pluginRefs: z.array(DeferredToolsPluginRefSchema).max(2_000),
  mcpServerRefs: z.array(DeferredToolsMcpServerRefSchema).max(2_000).optional(),
});
export type DeferredToolsNormalizedSelections = z.output<
  typeof DeferredToolsNormalizedSelectionsSchema
>;

export const DeferredToolsEffectiveSelectionsSchema = z.strictObject({
  skillRefs: z.array(DeferredToolsSkillRefSchema).max(4_096),
  pluginRefs: z.array(DeferredToolsPluginRefSchema).max(4_096),
  mcpServerRefs: z.array(DeferredToolsPlainMcpServerRefSchema).max(4_096),
});
export type DeferredToolsEffectiveSelections = z.output<
  typeof DeferredToolsEffectiveSelectionsSchema
>;

export const DeferredToolsPluginMemberSchema = z.strictObject({
  kind: z.enum(['skill', 'command']),
  name: z.string().min(1).max(512),
  description: z.string().max(4096),
});
export type DeferredToolsPluginMember = z.output<
  typeof DeferredToolsPluginMemberSchema
>;

export const DeferredToolsPluginHarnessSchema = z.strictObject({
  supported: z.boolean(),
  enabled: z.boolean(),
  installed: z.boolean(),
  members: z.array(DeferredToolsPluginMemberSchema).max(1_024),
});
export type DeferredToolsPluginHarness = z.output<
  typeof DeferredToolsPluginHarnessSchema
>;

const DeferredToolsEntryAvailabilitySchema = z.enum([
  'available',
  'auth_required',
  'incompatible',
  'missing',
  'disabled',
]);

export const DeferredToolsCatalogSnapshotEntrySchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('skill'),
      name: z.string().min(1).max(512),
      description: z.string().max(4096),
      sourceLabel: z.string().max(512).optional(),
      availability: DeferredToolsEntryAvailabilitySchema,
      selectionRef: DeferredToolsSkillRefSchema,
    }),
    z.strictObject({
      kind: z.literal('plugin'),
      name: z.string().min(1).max(512),
      description: z.string().max(4096),
      sourceLabel: z.string().max(512).optional(),
      availability: DeferredToolsEntryAvailabilitySchema,
      selectionRef: DeferredToolsPluginRefSchema,
      harness: DeferredToolsPluginHarnessSchema,
    }),
    z.strictObject({
      kind: z.literal('mcp_server'),
      name: z.string().min(1).max(512),
      description: z.string().max(4096),
      sourceLabel: z.string().max(512).optional(),
      configName: z.string().max(512).optional(),
      transport: z.enum(['stdio', 'http', 'sse']).optional(),
      selectionRef: DeferredToolsPlainMcpServerRefSchema,
    }),
  ],
);
export type DeferredToolsCatalogSnapshotEntry = z.output<
  typeof DeferredToolsCatalogSnapshotEntrySchema
>;

export const DeferredToolsResourceSummarySchema = z.strictObject({
  ref: ID,
  kind: DeferredToolsResourceKindSchema,
  name: z.string().min(1).max(512),
  sourceLabel: z.string().max(512).optional(),
});
export type DeferredToolsResourceSummary = z.output<
  typeof DeferredToolsResourceSummarySchema
>;

export const DeferredToolsReloadAdditionsSchema = z.strictObject({
  skillRefs: z.array(DeferredToolsSkillRefSchema).max(256),
  pluginRefs: z.array(DeferredToolsPluginRefSchema).max(256),
  mcpServerRefs: z.array(DeferredToolsPlainMcpServerRefSchema).max(256),
});
export type DeferredToolsReloadAdditions = z.output<
  typeof DeferredToolsReloadAdditionsSchema
>;

export const DeferredToolsReloadStateSchema = z.enum([
  'idle',
  'result_pending',
  'ui_prepared',
  'interrupting',
  'enabling',
  'resuming',
  'completed',
]);
export type DeferredToolsReloadState = z.output<
  typeof DeferredToolsReloadStateSchema
>;

export const DeferredToolsReloadFailureSchema = z.enum([
  'rejected',
  'cancelled',
  'enable_failed',
  'resume_failed',
]);
export type DeferredToolsReloadFailure = z.output<
  typeof DeferredToolsReloadFailureSchema
>;

export const DeferredToolsReloadLifecycleSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('state'),
    state: DeferredToolsReloadStateSchema,
  }),
  z.strictObject({
    kind: z.literal('outcome'),
    outcome: DeferredToolsReloadFailureSchema,
  }),
]);
export type DeferredToolsReloadLifecycle = z.output<
  typeof DeferredToolsReloadLifecycleSchema
>;

export const DeferredToolsReloadRejectionSchema = z.strictObject({
  code: z.enum([
    'reload_in_progress',
    'stale_request',
    'unknown_request',
    'invalid_request',
  ]),
  message: z.string().min(1).max(4096),
});
export type DeferredToolsReloadRejection = z.output<
  typeof DeferredToolsReloadRejectionSchema
>;

export const DeferredToolsReloadAckSchema = z.strictObject({
  requestId: ID,
  accepted: z.boolean(),
  lifecycle: DeferredToolsReloadLifecycleSchema,
  rejection: DeferredToolsReloadRejectionSchema.optional(),
});
export type DeferredToolsReloadAck = z.output<
  typeof DeferredToolsReloadAckSchema
>;

export const DeferredToolsReloadStatusParamsSchema = z.strictObject({
  recipient: DeferredToolsRecipientSchema,
  toolCallId: ID,
  requestId: ID,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type DeferredToolsReloadStatusParams = z.output<
  typeof DeferredToolsReloadStatusParamsSchema
>;

export const DeferredToolsReloadCancelParamsSchema = z.strictObject({
  recipient: DeferredToolsRecipientSchema,
  toolCallId: ID,
  requestId: ID,
  reason: z.string().max(4096).optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type DeferredToolsReloadCancelParams = z.output<
  typeof DeferredToolsReloadCancelParamsSchema
>;

export const CoreAgentDeferredToolsHostRequestPayloadSchema =
  z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('catalog.read'),
      provider: DeferredToolsProviderSchema,
      pluginSelections: DeferredToolsNormalizedSelectionsSchema.optional(),
    }),
    z.strictObject({
      action: z.literal('reload.request'),
      recipient: DeferredToolsRecipientSchema,
      toolCallId: ID,
      providerType: DeferredToolsSessionSchema.shape.providerType,
      interfaceMode: DeferredToolsSessionSchema.shape.interfaceMode,
      assistantMode: DeferredToolsSessionSchema.shape.assistantMode,
      additions: DeferredToolsReloadAdditionsSchema,
      enabledResources: z.array(DeferredToolsResourceSummarySchema).max(256),
    }),
    z.strictObject({
      action: z.literal('reload.begin'),
      recipient: DeferredToolsRecipientSchema,
      toolCallId: ID,
      requestId: ID,
    }),
    z.strictObject({
      action: z.literal('reload.finish'),
      recipient: DeferredToolsRecipientSchema,
      toolCallId: ID,
      requestId: ID,
    }),
    z.strictObject({
      action: z.literal('reload.cancel'),
      recipient: DeferredToolsRecipientSchema,
      toolCallId: ID,
      requestId: ID,
      reason: z.string().max(4096).optional(),
    }),
  ]);
export type CoreAgentDeferredToolsHostRequestPayload = z.output<
  typeof CoreAgentDeferredToolsHostRequestPayloadSchema
>;

export const CoreAgentDeferredToolsHostRequestsItemSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('request'),
      requestId: ID,
      payload: CoreAgentDeferredToolsHostRequestPayloadSchema,
    }),
    z.strictObject({
      kind: z.literal('withdrawal'),
      requestId: ID,
      reason: z.enum(['cancelled', 'timed_out', 'closed']),
    }),
  ]);
export type CoreAgentDeferredToolsHostRequestsItem = z.output<
  typeof CoreAgentDeferredToolsHostRequestsItemSchema
>;

export function isCoreAgentDeferredToolsHostRequestWithdrawal(
  item: CoreAgentDeferredToolsHostRequestsItem,
): item is Extract<
  CoreAgentDeferredToolsHostRequestsItem,
  { readonly kind: 'withdrawal' }
> {
  return item.kind === 'withdrawal';
}

export const CoreAgentDeferredToolsReloadAdmissionSchema = z.discriminatedUnion(
  'accepted',
  [
    z.strictObject({
      accepted: z.literal(true),
      requestId: ID,
    }),
    z.strictObject({
      accepted: z.literal(false),
      reason: z.enum(['reload_in_progress', 'unavailable']),
    }),
  ],
);
export type CoreAgentDeferredToolsReloadAdmission = z.output<
  typeof CoreAgentDeferredToolsReloadAdmissionSchema
>;

export const CoreAgentDeferredToolsHostResponsePayloadSchema =
  z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('catalog.read'),
      entries: z.array(DeferredToolsCatalogSnapshotEntrySchema).max(4_096),
      effectiveSelections: DeferredToolsEffectiveSelectionsSchema,
    }),
    z.strictObject({
      action: z.literal('reload.request'),
      admission: CoreAgentDeferredToolsReloadAdmissionSchema,
    }),
    z.strictObject({
      action: z.literal('reload.begin'),
      ack: DeferredToolsReloadAckSchema,
    }),
    z.strictObject({
      action: z.literal('reload.finish'),
      ack: DeferredToolsReloadAckSchema,
    }),
    z.strictObject({
      action: z.literal('reload.cancel'),
      ack: DeferredToolsReloadAckSchema,
    }),
  ]);
export type CoreAgentDeferredToolsHostResponsePayload = z.output<
  typeof CoreAgentDeferredToolsHostResponsePayloadSchema
>;

export const CoreAgentDeferredToolsHostErrorSchema = z.strictObject({
  kind: z.enum([
    'invalid_argument',
    'failed_precondition',
    'unavailable',
    'permission_denied',
    'internal',
  ]),
  code: z.string().min(1).max(256).optional(),
  message: z.string().min(1).max(4096),
});
export type CoreAgentDeferredToolsHostError = z.output<
  typeof CoreAgentDeferredToolsHostErrorSchema
>;

export const CoreAgentDeferredToolsHostRequestsParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreAgentDeferredToolsHostRequestsParams = z.output<
  typeof CoreAgentDeferredToolsHostRequestsParamsSchema
>;

export const CoreAgentDeferredToolsHostRequestsOpenResultSchema =
  z.strictObject({
    subscriptionId: ID,
    acceptedCursor: z.null(),
  });
export type CoreAgentDeferredToolsHostRequestsOpenResult = z.output<
  typeof CoreAgentDeferredToolsHostRequestsOpenResultSchema
>;

export const CoreAgentDeferredToolsHostErrorEnvelopeSchema =
  inherentOperationErrorSchema(['core.agent.deferredTools.unavailable']);

export const CoreAgentDeferredToolsHostRequestsEndSchema =
  CanopyStreamEndSchema.extend({
    error: CoreAgentDeferredToolsHostErrorEnvelopeSchema.nullable(),
  });
export type CoreAgentDeferredToolsHostRequestsEnd = z.output<
  typeof CoreAgentDeferredToolsHostRequestsEndSchema
>;

export const CoreAgentDeferredToolsHostRequestRespondParamsSchema =
  z.strictObject({
    requestId: ID,
    outcome: z.discriminatedUnion('ok', [
      z.strictObject({
        ok: z.literal(true),
        value: CoreAgentDeferredToolsHostResponsePayloadSchema,
      }),
      z.strictObject({
        ok: z.literal(false),
        error: CoreAgentDeferredToolsHostErrorSchema,
      }),
    ]),
    _meta: CanopyRequestMetadataSchema.optional(),
  });
export type CoreAgentDeferredToolsHostRequestRespondParams = z.output<
  typeof CoreAgentDeferredToolsHostRequestRespondParamsSchema
>;

export const CoreAgentDeferredToolsHostRequestRespondResultSchema =
  z.strictObject({
    settled: z.boolean(),
  });
export type CoreAgentDeferredToolsHostRequestRespondResult = z.output<
  typeof CoreAgentDeferredToolsHostRequestRespondResultSchema
>;

const BASE = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
} as const;

// Served by core-daemon for the launching desktop's proven peer (CAN-9909),
// and by the desktop dispatcher's thin adapter. Not composed into the shared
// web registries: the web core does not serve them.
export const CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.agent.deferredTools.search': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.search],
      params: DeferredToolsSearchParamsSchema,
      result: DeferredToolsReportSchema,
      error: inherentOperationErrorSchema([
        'core.agent.deferredTools.unavailable',
      ]),
    }),
  });

export const CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.deferredTools.load': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.load],
      params: DeferredToolsLoadParamsSchema,
      result: DeferredToolsReportSchema,
      error: keyedOperationErrorSchema([
        'core.agent.deferredTools.unavailable',
      ]),
    }),
  });

// Reload lifecycle controls composed only on core-daemon (never on Electron
// main's in-process dispatcher). Kept separate from
// CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS so
// desktop-instruction-definitions.ts never installs them in process.
export const CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.deferredTools.reload.begin': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.load],
      params: DeferredToolsReloadStatusParamsSchema,
      result: DeferredToolsReloadAckSchema,
      error: inherentOperationErrorSchema([
        'core.agent.deferredTools.unavailable',
      ]),
    }),
    'core.agent.deferredTools.reload.finish': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.load],
      params: DeferredToolsReloadStatusParamsSchema,
      result: DeferredToolsReloadAckSchema,
      error: inherentOperationErrorSchema([
        'core.agent.deferredTools.unavailable',
      ]),
    }),
    'core.agent.deferredTools.reload.cancel': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.load],
      params: DeferredToolsReloadCancelParamsSchema,
      result: DeferredToolsReloadAckSchema,
      error: inherentOperationErrorSchema([
        'core.agent.deferredTools.unavailable',
        'core.chat.scopeReadOnly',
      ]),
    }),
  });

// Reverse host-request bridge composed only on core-daemon (never on Electron
// main's in-process dispatcher). Kept in separate registries so
// desktop-instruction-definitions.ts never installs them in process.
export const CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.deferredTools.hostRequest.respond': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.host],
      params: CoreAgentDeferredToolsHostRequestRespondParamsSchema,
      result: CoreAgentDeferredToolsHostRequestRespondResultSchema,
      error: inherentOperationErrorSchema([
        'core.agent.deferredTools.unavailable',
      ]),
    }),
  });

export const CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.agent.deferredTools.hostRequests': defineCanopyStream({
      ...BASE,
      // Version 2 adds reload.begin, reload.finish and reload.cancel stream items.
      version: 2,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.host],
      params: CoreAgentDeferredToolsHostRequestsParamsSchema,
      openResult: CoreAgentDeferredToolsHostRequestsOpenResultSchema,
      item: CoreAgentDeferredToolsHostRequestsItemSchema,
      end: CoreAgentDeferredToolsHostRequestsEndSchema,
      error: CoreAgentDeferredToolsHostErrorEnvelopeSchema,
    }),
  });
