import { mainHostedRequests, mainHostedAnswers } from './chat-turn-main-hosted';
import { CORE_CHAT_PINNED_RESUME_REFUSALS } from '../core/chat/pinned-resume';
import {
  WorkerAgentTurnMcpLeaseSchema,
  WorkerAgentTurnMcpServersReleaseRequestSchema,
  WORKER_AGENT_TURN_MCP_SERVERS_MAX,
  WorkerAgentTurnMcpServersSchema,
} from './agent-turn-mcp-servers';
import {
  WorkerAgentCopilotSignInAnswerSchema,
  WorkerAgentCopilotSignInRequestSchema,
} from './agent-copilot-sign-in';
import {
  WorkerAgentOpenCodeSignInRequestSchema,
  WorkerAgentOpenCodeSignInVariablesSchema,
} from './agent-opencode-sign-in';
import {
  WorkerAgentTurnShellVariablesRequestSchema,
  WorkerAgentTurnShellVariablesSchema,
} from './agent-turn-shell-variables';
import { VoiceBridgeIdentitySchema } from '../core/voice/conversation';
import { z } from 'zod';
import { AGENT_SECRET_NAME_PATTERN } from '../../agent-secrets/names';
import { BotTurnOriginsSchema } from '../core/bots/approvals';
import { BOT_TURN_AGENTS } from '../core/bots/turn-context';
import { servedRevisionGated } from '../served-revision-gate';
import { SKIPPED_PICKS_MAX, SkippedPickSchema } from '../../skipped-picks';
import { THINKING_LEVELS } from '../../thinking';
import { boundedRecord } from '../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../errors';
import { AnnotationFileRefSchema } from '../core/annotation/schemas';
import { INTERFACE_TOOL_INPUT_MAX_BYTES } from '../core/client/tools';
import { utf8ByteLength } from '../core/ledger/text';
import { CoreApprovalPendingPresentationSchema } from '../core/approval/pending-operations';
import {
  CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
  CoreTerminalClaudePromptOriginSchema,
} from '../core/terminal/claude-hooks';
import { CLAUDE_HOOK_EVENT_NAMES } from './agent-claude-worker';
import {
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_HELPER_FAILED_CODE,
  WORKER_AGENT_HELPER_MODEL_MAX,
  isBotHelperKind,
  type BotHelperKind,
  WorkerAgentHelperUsageSchema,
  type WorkerAgentHelperKind,
} from './agent-helpers';
import { WORKER_AGENT_PROVIDER_IDS } from './agent-providers';
import {
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_HARNESSES,
  WorkerAgentTurnLaunchSchema,
} from './agent-turns';
import {
  WorkerVisualPageParamsSchema,
  WorkerVisualPageResultSchema,
} from './visual';

export const WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION = 30 as const;
export const WORKER_AGENT_HOST_REQUEST_COPILOT_TURNS_REVISION = 52 as const;
export const WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION = 54 as const;
export const WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION = 57 as const;
export const WORKER_AGENT_HOST_REQUEST_CLOUD_PAYERS_REVISION = 58 as const;
export const WORKER_AGENT_HOST_REQUEST_SETTINGS_VARIABLES_REVISION =
  59 as const;
export const WORKER_AGENT_HOST_REQUEST_COWORK_CLAUDE_FOLDER_REVISION =
  60 as const;
export const WORKER_AGENT_HOST_REQUEST_COPILOT_SIGN_IN_REVISION = 61 as const;
export const WORKER_AGENT_HOST_REQUEST_CODEX_OWN_KEY_REVISION = 62 as const;
export const WORKER_AGENT_HOST_REQUEST_SKIPPED_PICKS_REVISION = 63 as const;
export const WORKER_AGENT_HOST_REQUEST_UNRECORDED_STARTERS_REVISION =
  64 as const;
export const WORKER_AGENT_HOST_REQUEST_LOGIN_PICKS_REVISION = 65 as const;
export const WORKER_AGENT_HOST_REQUEST_BILLED_HELPERS_REVISION = 66 as const;
export const WORKER_AGENT_HOST_REQUEST_UNREADY_PICKS_REVISION = 67 as const;

export const WORKER_AGENT_HOST_REQUEST_KINDS = [
  'helper.policy.check',
  'helper.route.resolve',
  'helper.route.release',
  'helper.route.waitForQuota',
  'owner.claudeMod.surfacePush',
  'chatTurn.mainHosted.history',
  'chatTurn.mainHosted.capabilities',
  'chatTurn.mainHosted.steer',
  'chatTurn.mainHosted.stop',
  'chatTurn.mainHosted.offer',
  'owner.voice.pairing',
  'owner.app.isPackaged',
  'owner.wakeLock.acquire',
  'owner.wakeLock.release',
  'owner.model.routing',
  'owner.model.invocation',
  'claudeWorker.approval.open',
  'claudeWorker.approval.check',
  'claudeWorker.approval.close',
  'owner.turnCredential.attest',
  'owner.turnCredential.release',
  'owner.model.default',
  'claudeTerminal.launch.credentials',
  'claudeTerminal.approval.card',
  'claudeTerminal.prompt.facts',
  'claudeTerminal.botMode.check',
  'claudeTerminal.hook.observed',
  'owner.promptSuggestion.offer',
  'owner.interface.fileCommentsChanged',
  'owner.interface.planCommentsChanged',
  'owner.interface.showFiles',
  'owner.turn.capabilities',
  'owner.appTool.run',
  'owner.turn.mcpServers.release',
  'owner.agentSecrets',
  'owner.botTool.run',
  'owner.turn.modelGateway',
  'owner.visual.render',
  'owner.delegate.agentItems',
  'owner.turn.shellVariables',
  'owner.openCode.signIn',
  'owner.copilot.signIn',
  'owner.cursor.feedback',
] as const;
export type WorkerAgentHostRequestKind =
  (typeof WORKER_AGENT_HOST_REQUEST_KINDS)[number];

export const WORKER_AGENT_HOST_REQUEST_ERROR_CODES = [
  'worker.agent.hostRequestNotFound',
] as const;

export const MAIN_HOSTED_OFFER_ANSWER_MS = 28_000;

export const WORKER_AGENT_PROMPT_SUGGESTION_TEXT_MAX = 8_192;

export const WORKER_AGENT_HOST_REQUESTS_PENDING_MAX = 256;

const id = z.string().min(1).max(512);
const optId = id.optional();
const model = z.string().min(1).max(256);
const timestamp = z.iso.datetime({ offset: true });
const message = z.string().min(1).max(1_024);
const flag = z.boolean();

export const WorkerAgentHostWorkOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: z.string().min(1).max(128),
  }),
]);

const boundOwner = WorkerAgentHostWorkOwnerSchema.nullable().optional();

export function isLeasedHelperKind(
  kind: string,
): kind is
  | 'cron_generation'
  | 'automation_if_command_generation'
  | 'pr_split_planning'
  | BotHelperKind {
  return (
    kind === 'cron_generation' ||
    kind === 'automation_if_command_generation' ||
    kind === 'pr_split_planning' ||
    isBotHelperKind(kind)
  );
}

export const WorkerAgentHelperRoutingSchema = z.strictObject({
  proxyTicket: z.uuid().optional(),
  onDeviceOnly: flag,
  preserveModelSelection: flag.optional(),
  personalGatewaySwap: flag.optional(),
  allowNoNativeAuthFallback: flag.optional(),
});

export const WorkerAgentHelperPolicyCheckRequestSchema = z.strictObject({
  kind: z.literal('helper.policy.check'),
  model,
  workspaceId: optId,
  workOwner: boundOwner,
});

export const WorkerAgentVoiceRouteSchema = z.strictObject({
  chat: z.strictObject({
    projectId: id,
    worktreeId: id,
    chatId: id,
    executionContext: WorkerAgentTurnLaunchSchema.shape.executionContext
      .unwrap()
      .optional(),
  }),
  thinkingLevel: z.enum(THINKING_LEVELS),
  chatCredits: z
    .strictObject({
      activatedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      untilReset: z.literal(true).optional(),
    })
    .optional(),
  chatSubscription: z.literal(true).optional(),
  chatProvider: z.enum(['claude', 'codex']).optional(),
});
export type WorkerAgentVoiceRoute = z.output<
  typeof WorkerAgentVoiceRouteSchema
>;
export type WorkerAgentVoiceChatBilling = Pick<
  WorkerAgentVoiceRoute,
  'chatCredits' | 'chatSubscription' | 'chatProvider'
>;

export const WorkerAgentHelperRouteResolveRequestSchema = z.strictObject({
  kind: z.literal('helper.route.resolve'),
  model,
  workspaceId: optId,
  workOwner: boundOwner,
  routing: WorkerAgentHelperRoutingSchema,
  voice: WorkerAgentVoiceRouteSchema.optional(),
  leaseBilledRoute: z.literal(true).optional(),
});

export const WorkerAgentHelperRouteReleaseRequestSchema = z.strictObject({
  kind: z.literal('helper.route.release'),
  leaseId: id,
});

const ownerModelHarness = z.enum(['claude', 'codex']);
export type WorkerAgentOwnerModelHarness = z.output<typeof ownerModelHarness>;

const ownerModelStoredProvider = z.enum([...WORKER_AGENT_HARNESSES, 'ollama']);
export type WorkerAgentOwnerModelStoredProvider = z.output<
  typeof ownerModelStoredProvider
>;

const ownerModelDefaultHarness = z.enum(WORKER_AGENT_HARNESSES);

const ownerModelReqBase = {
  turnRunId: id,
  model: model.optional(),
  routeSessionId: id,
  workspaceId: optId,
  worktreeId: optId,
  workOwner: boundOwner,
};

export const WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX = 64;
export const WORKER_AGENT_CLAUDE_WORKER_TOOL_INPUT_MAX = 1_048_576;

export const WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES = [
  'toolSearch',
  'reportStructuredResult',
  'ledgerTools',
  'pipelineAgentActions',
] as const;
export type WorkerAgentClaudeWorkerApprovalAllowance =
  (typeof WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES)[number];

const workerSessionId = z.string().min(1).max(128);

export const WorkerAgentClaudeWorkerApprovalOpenRequestSchema = z.strictObject({
  kind: z.literal('claudeWorker.approval.open'),
  workerSessionId,
  workspaceId: optId,
  worktreeId: optId,
  cwd: z.string().min(1).max(4_096),
  mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
  planMode: flag,
  allowances: z
    .array(z.enum(WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES))
    .max(WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES.length),
});

export const WorkerAgentClaudeWorkerApprovalCheckRequestSchema = z.strictObject(
  {
    kind: z.literal('claudeWorker.approval.check'),
    workerSessionId,
    toolName: z.string().min(1).max(256),
    toolInput: canopyJsonValueSchemaWithin(
      WORKER_AGENT_CLAUDE_WORKER_TOOL_INPUT_MAX,
    ),
    toolUseId: optId,
  },
);

export const WORKER_AGENT_TURN_CREDENTIAL_ROUTES = [
  'native',
  'apiKey',
  'accountProxy',
  'modelGateway',
  'aiCredits',
] as const;
export type WorkerAgentTurnCredentialRoute =
  (typeof WORKER_AGENT_TURN_CREDENTIAL_ROUTES)[number];

export const WORKER_AGENT_TURN_CREDENTIALS_MAX = 64;

const DELEGATE_ATTEMPT_PREFIX = 'delegate:';

export const delegateAttemptRef = (
  delegationId: string,
  runGeneration: number,
): string => `${DELEGATE_ATTEMPT_PREFIX}${delegationId}:${runGeneration}`;

export const isDelegateAttemptRef = (attemptRef: string): boolean =>
  attemptRef.startsWith(DELEGATE_ATTEMPT_PREFIX);

export const WORKER_AGENT_TURN_CREDENTIAL_PROVIDERS = [
  'claude',
  'codex',
  'opencode',
] as const;

export const WorkerAgentTurnCredentialBindingSchema = z.strictObject({
  attemptRef: id,
  admissionGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  scope: z.strictObject({
    workspaceId: id,
    worktreeId: id,
    chatId: id,
  }),
  provider: servedRevisionGated(
    z.enum(WORKER_AGENT_TURN_CREDENTIAL_PROVIDERS),
    {
      opencode: {
        revision: WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION,
        golden:
          'apps/core-daemon/src/__tests__/turn-capabilities-suite.ts :: CAN-9905: asks an app that knows only Claude and Codex Bots to vouch for no OpenCode turn',
      },
    },
  ),
  route: z.enum(WORKER_AGENT_TURN_CREDENTIAL_ROUTES),
});
export type WorkerAgentTurnCredentialBinding = z.output<
  typeof WorkerAgentTurnCredentialBindingSchema
>;

export const WorkerAgentTurnChatRoutingSchema = z.strictObject({
  active: z.boolean(),
  scope: z.enum(['session', 'persistent']),
  activatedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  resetsAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  modelId: model.optional(),
});
export type WorkerAgentTurnChatRouting = z.output<
  typeof WorkerAgentTurnChatRoutingSchema
>;

export const WorkerAgentTurnCredentialAttestRequestSchema = z.strictObject({
  kind: z.literal('owner.turnCredential.attest'),
  binding: WorkerAgentTurnCredentialBindingSchema,
  model: model.optional(),
  chatRouting: WorkerAgentTurnChatRoutingSchema.optional(),
  subscriptionBillingOverride: z.literal(true).optional(),
  requiredAccountProxyConnectionId: id.optional(),
  executionContext: WorkerAgentTurnLaunchSchema.shape.executionContext
    .unwrap()
    .optional(),
});

export const WorkerAgentModelDefaultRequestSchema = z
  .strictObject({
    kind: z.literal('owner.model.default'),
    workspaceId: id,
    provider: ownerModelStoredProvider.optional(),
    anyProvider: z.literal(true).optional(),
  })
  .refine(
    (request) =>
      request.anyProvider === true ||
      request.provider === 'claude' ||
      request.provider === 'codex',
    {
      message:
        'A model default request names Claude or Codex unless it is for any provider.',
    },
  );

const claudeTerminalScope = {
  sessionKey: id,
  projectId: id,
  worktreeId: id,
  chatId: id,
};

export const WorkerAgentClaudeTerminalCredentialsRequestSchema = z.strictObject(
  {
    kind: z.literal('claudeTerminal.launch.credentials'),
    ...claudeTerminalScope,
    launchId: id,
  },
);

export const WorkerAgentClaudeTerminalRuleTargetSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('command'),
      pattern: z.string().min(1).max(4_096),
    }),
    z.strictObject({
      kind: z.literal('file-write'),
      path: z.string().min(1).max(4_096),
    }),
    z.strictObject({
      kind: z.literal('mcp'),
      server: z.string().min(1).max(256),
      tool: z.string().min(1).max(256).optional(),
    }),
    z.strictObject({
      kind: z.literal('network'),
      host: z.string().min(1).max(253),
    }),
    z.strictObject({
      kind: z.literal('tool'),
      toolName: z.string().min(1).max(256),
    }),
  ],
);

export const WorkerAgentClaudeTerminalCardDecisionSchema = z.strictObject({
  behavior: z.enum(['allow', 'deny']),
  scope: z.enum(['once', 'session', 'project', 'global']),
  target: WorkerAgentClaudeTerminalRuleTargetSchema.optional(),
  message: z.string().max(4_096).optional(),
  stopTurn: z.literal(true).optional(),
});

export const WorkerAgentClaudeTerminalApprovalCardRequestSchema =
  z.strictObject({
    kind: z.literal('claudeTerminal.approval.card'),
    sessionKey: id,
    presentation: CoreApprovalPendingPresentationSchema.omit({
      suggestedTarget: true,
    }),
    suggestedTarget: WorkerAgentClaudeTerminalRuleTargetSchema.optional(),
  });

export const WORKER_AGENT_CLAUDE_TERMINAL_ADVISORY_MAX = 65_536;

export const WorkerAgentClaudeTerminalPromptFactsRequestSchema = z.strictObject(
  {
    kind: z.literal('claudeTerminal.prompt.facts'),
    ...claudeTerminalScope,
  },
);

export const WorkerAgentClaudeTerminalBotModeCheckRequestSchema =
  z.strictObject({
    kind: z.literal('claudeTerminal.botMode.check'),
    ...claudeTerminalScope,
    toolName: z.string().min(1).max(256),
    toolInput: canopyJsonValueSchemaWithin(
      WORKER_AGENT_CLAUDE_WORKER_TOOL_INPUT_MAX,
    ),
    toolUseId: optId,
  });

export const WorkerAgentClaudeTerminalHookObservedRequestSchema =
  z.strictObject({
    kind: z.literal('claudeTerminal.hook.observed'),
    ...claudeTerminalScope,
    hookEventName: z.enum(CLAUDE_HOOK_EVENT_NAMES),
    hookPayload: canopyJsonValueSchemaWithin(
      CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
    ),
    origin: CoreTerminalClaudePromptOriginSchema.optional(),
    receivedAt: z.number().int().min(0),
  });

export const WorkerAgentPromptSuggestionRequestSchema = z.strictObject({
  kind: z.literal('owner.promptSuggestion.offer'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  turnUserMessageId: id,
  text: z.string().min(1).max(WORKER_AGENT_PROMPT_SUGGESTION_TEXT_MAX),
});
export type WorkerAgentPromptSuggestionRequest = z.output<
  typeof WorkerAgentPromptSuggestionRequestSchema
>;

export const WorkerAgentFileCommentsChangedRequestSchema = z.strictObject({
  kind: z.literal('owner.interface.fileCommentsChanged'),
  projectId: id,
  worktreeId: id,
  file: AnnotationFileRefSchema,
});
export type WorkerAgentFileCommentsChangedRequest = z.output<
  typeof WorkerAgentFileCommentsChangedRequestSchema
>;

export const WorkerAgentPlanCommentsChangedRequestSchema = z.strictObject({
  kind: z.literal('owner.interface.planCommentsChanged'),
  projectId: id,
  worktreeId: id,
  planId: id,
});
export type WorkerAgentPlanCommentsChangedRequest = z.output<
  typeof WorkerAgentPlanCommentsChangedRequestSchema
>;

const lineNumber = z.number().int().positive();

export const WorkerAgentShowFilesRequestSchema = z
  .strictObject({
    kind: z.literal('owner.interface.showFiles'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    cwd: z.string().min(1).max(4_096),
    target: z.strictObject({ projectId: id, worktreeId: id }).optional(),
    startedBy: z.enum(['person', 'other']),
    files: z
      .array(
        z.strictObject({
          path: z.string().min(1),
          view: z.enum(['rich', 'raw']).optional(),
          line: lineNumber.optional(),
          annotations: z
            .array(
              z.strictObject({
                startLine: lineNumber,
                endLine: lineNumber.optional(),
                title: z.string().max(200).optional(),
                comment: z.string().max(10_000).optional(),
              }),
            )
            .max(50)
            .optional(),
        }),
      )
      .min(1)
      .max(10),
  })
  .refine(
    (request) =>
      utf8ByteLength(JSON.stringify(request)) <= INTERFACE_TOOL_INPUT_MAX_BYTES,
    { message: 'The files to show are too large.' },
  );
export type WorkerAgentShowFilesRequest = z.output<
  typeof WorkerAgentShowFilesRequestSchema
>;

const fileCount = z.number().int().min(0);

export const WorkerAgentShowFilesResultSchema = z.strictObject({
  presentation: z.enum(['foreground', 'background', 'deferred']).optional(),
  reason: z
    .enum(['automation_turn', 'browser_handoff', 'unknown_turn'])
    .optional(),
  handoffId: id.optional(),
  activated: flag.optional(),
  opened: fileCount,
  failed: fileCount,
  deferred: fileCount.optional(),
  files: z
    .array(
      z.strictObject({
        path: z.string(),
        ok: flag,
        opened: flag.optional(),
        activated: flag.optional(),
        deferred: flag.optional(),
        absolutePath: z.string().optional(),
        tabId: z.string().optional(),
        browserId: z.string().optional(),
        openedIn: z.literal('browser').optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
      }),
    )
    .max(10),
});
export type WorkerAgentShowFilesResult = z.output<
  typeof WorkerAgentShowFilesResultSchema
>;

export const WORKER_AGENT_TURN_CAPABILITY_ITEMS_MAX = 512;
export const WORKER_AGENT_TURN_CAPABILITY_REASONS_MAX = 32;
export const WORKER_AGENT_TURN_CAPABILITY_REASON_MAX = 1_024;
export const WORKER_AGENT_TURN_UNREADY_PICK_NAME_MAX = 200;
export const WORKER_AGENT_TURN_CAPABILITY_DESCRIPTION_MAX = 16_384;
export const WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED =
  "The app couldn't check this chat's skills and plugins.";
export const WORKER_AGENT_HOST_REQUEST_UNANSWERED =
  'The desktop could not answer this agent host request.';

const capabilityPicks = canopyJsonValueSchemaWithin(262_144);
const capabilityFolder = z.string().min(1).max(4_096);

export const WorkerAgentTurnCapabilitiesRequestSchema = z.strictObject({
  kind: z.literal('owner.turn.capabilities'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  provider: z.enum(['claude', 'codex', 'opencode']),
  selections: capabilityPicks.optional(),
  turnedOff: capabilityPicks.optional(),
  inheritsProjectDefaults: flag,
  mcp: WorkerAgentTurnMcpLeaseSchema.extend({
    cowork: z
      .strictObject({
        harness: servedRevisionGated(
          z.enum(['cursor', 'copilot', 'opencode', 'antigravity']),
          {
            copilot: {
              revision: WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION,
              golden:
                'apps/core-daemon/src/__tests__/copilot-turns-suite.ts :: asks only an app that knows Copilot Cowork chats for their MCP servers',
            },
          },
        ),
        planMode: flag,
      })
      .optional(),
  }).optional(),
  automation: z
    .strictObject({
      packageOverlay: capabilityPicks.optional(),
      sharedConnectionWrites: z
        .record(id, z.array(id).max(512))
        .refine((writes) => Object.keys(writes).length <= 64, {
          message: 'An automation names too many connections.',
        })
        .optional(),
    })
    .optional(),
});
export type WorkerAgentTurnCapabilitiesRequest = z.output<
  typeof WorkerAgentTurnCapabilitiesRequestSchema
>;

const delegateItemRef = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('skill'), sourceId: id, skillName: id }),
  z.strictObject({
    kind: z.literal('plugin'),
    marketplaceId: id,
    pluginName: id,
  }),
  z.strictObject({
    kind: z.literal('mcp'),
    serverId: id,
    configId: id,
    organizationId: optId,
  }),
]);
export type WorkerAgentDelegateItemRef = z.output<typeof delegateItemRef>;

const DELEGATE_ITEMS_MAX = 512;
const delegateItems = <T extends z.ZodType>(item: T): z.ZodArray<T> =>
  z.array(item).max(DELEGATE_ITEMS_MAX);

export const WorkerAgentDelegateItemSchema = z.strictObject({
  ref: delegateItemRef,
  name: id,
  inChat: flag,
  servers: delegateItems(
    z.strictObject({
      name: id,
      digests: z
        .array(z.string().regex(/^[0-9a-f]{8,64}$/))
        .min(1)
        .max(8),
    }),
  ),
});
export type WorkerAgentDelegateItem = z.output<
  typeof WorkerAgentDelegateItemSchema
>;

export const WorkerAgentDelegateItemsRequestSchema = z.strictObject({
  kind: z.literal('owner.delegate.agentItems'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  provider: z.enum(['claude', 'codex']),
  agent: capabilityPicks,
  selections: capabilityPicks.optional(),
  turnedOff: capabilityPicks.optional(),
  inheritsProjectDefaults: flag,
  load: z
    .strictObject({
      refs: delegateItems(delegateItemRef),
      mcp: WorkerAgentTurnMcpLeaseSchema,
    })
    .optional(),
});
export type WorkerAgentDelegateItemsRequest = z.output<
  typeof WorkerAgentDelegateItemsRequestSchema
>;

export const WorkerAgentTurnModelGatewayRequestSchema = z.strictObject({
  kind: z.literal('owner.turn.modelGateway'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  provider: z.enum(WORKER_AGENT_PROVIDER_IDS),
  model,
});
export type WorkerAgentTurnModelGatewayRequest = z.output<
  typeof WorkerAgentTurnModelGatewayRequestSchema
>;

const turnMcpServerMark = z.string().regex(/^[0-9a-f]{64}$/);

export const WorkerAgentTurnCapabilitiesSchema = z.strictObject({
  skills: z
    .array(
      z.strictObject({
        name: id,
        description: z
          .string()
          .max(WORKER_AGENT_TURN_CAPABILITY_DESCRIPTION_MAX),
        sourceDir: capabilityFolder,
        plugin: z
          .strictObject({ marketplaceId: id, pluginName: id })
          .optional(),
      }),
    )
    .max(WORKER_AGENT_TURN_CAPABILITY_ITEMS_MAX),
  plugins: z
    .array(
      z.strictObject({
        marketplaceId: id,
        pluginName: id,
        path: capabilityFolder,
        provider: ownerModelHarness,
        mode: z.enum(['native', 'compat']),
        category: z.string().max(512),
        removeMcpServers: z.literal(true).optional(),
      }),
    )
    .max(WORKER_AGENT_TURN_CAPABILITY_ITEMS_MAX),
  mcpServers: WorkerAgentTurnMcpServersSchema.optional(),
  skippedMcpServers: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        reason: z.enum(['path', 'absolute', 'relative', 'tool-policy']),
      }),
    )
    .max(WORKER_AGENT_TURN_CAPABILITY_ITEMS_MAX)
    .optional(),
  skippedPicks: z.array(SkippedPickSchema).max(SKIPPED_PICKS_MAX).optional(),
  mcpServerMarks: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        mark: turnMcpServerMark,
      }),
    )
    .max(WORKER_AGENT_TURN_MCP_SERVERS_MAX)
    .optional(),
  unreadyPicks: z
    .array(
      z.strictObject({
        kind: z.enum(['skill', 'plugin', 'mcp-server']),
        name: z.string().min(1).max(WORKER_AGENT_TURN_UNREADY_PICK_NAME_MAX),
        reason: z.string().min(1).max(WORKER_AGENT_TURN_CAPABILITY_REASON_MAX),
        mark: turnMcpServerMark.optional(),
      }),
    )
    .min(1)
    .max(WORKER_AGENT_TURN_CAPABILITY_REASONS_MAX)
    .optional(),
  unprepared: z
    .array(z.string().min(1).max(WORKER_AGENT_TURN_CAPABILITY_REASON_MAX))
    .max(WORKER_AGENT_TURN_CAPABILITY_REASONS_MAX),
});
export type WorkerAgentTurnCapabilities = z.output<
  typeof WorkerAgentTurnCapabilitiesSchema
>;

const { skills, plugins, mcpServers, unprepared } =
  WorkerAgentTurnCapabilitiesSchema.shape;

export const WorkerAgentDelegateItemsSchema = z.strictObject({
  items: delegateItems(WorkerAgentDelegateItemSchema),
  leftOut: delegateItems(z.strictObject({ kind: id, name: id })),
  loaded: z
    .strictObject({
      skills: delegateItems(
        skills.element.extend({ ref: delegateItemRef }).strict(),
      ),
      plugins: delegateItems(
        plugins.element.extend({ ref: delegateItemRef }).strict(),
      ),
      mcpServers,
    })
    .optional(),
  unprepared,
});
export type WorkerAgentDelegateItems = z.output<
  typeof WorkerAgentDelegateItemsSchema
>;

export const WORKER_AGENT_CHAT_APP_TOOLS = [
  'dispatch_action',
  'search_actions',
  'start_forked_agent',
  'start_branched_agent',
  'show_capabilities',
  'set_work_entry_auto_delete',
  'set_base_branch',
] as const;
export const WORKER_AGENT_EDITOR_APP_TOOLS = [
  'pipeline_list',
  'pipeline_open',
  'pipeline_create',
  'pipeline_get_current',
  'pipeline_set_yaml',
  'pipeline_save',
  'navigation_to_list',
  'automation_list',
  'automation_get',
  'automation_create',
  'automation_update',
] as const;
export type WorkerAgentEditorAppTool =
  (typeof WORKER_AGENT_EDITOR_APP_TOOLS)[number];
export const WORKER_AGENT_APP_TOOLS = [
  ...WORKER_AGENT_CHAT_APP_TOOLS,
  ...WORKER_AGENT_EDITOR_APP_TOOLS,
] as const;

export function isWorkerAgentEditorAppTool(
  tool: string,
): tool is WorkerAgentEditorAppTool {
  return WORKER_AGENT_EDITOR_APP_TOOLS.some((name) => name === tool);
}
export type WorkerAgentAppTool = (typeof WORKER_AGENT_APP_TOOLS)[number];

export const WORKER_AGENT_APP_TOOL_INPUT_MAX = 1_048_576;
export const WORKER_AGENT_APP_TOOL_RESULT_MAX_BYTES = 6 * 1_048_576;

export const WorkerAgentAppToolRunRequestSchema = z.strictObject({
  kind: z.literal('owner.appTool.run'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  messageId: id,
  toolUseId: id,
  cwd: z.string().min(1).max(4_096),
  repoId: optId,
  approvalMode: z.enum(WORKER_AGENT_APPROVAL_MODES),
  startedBy: z.enum(['person', 'other']),
  botModeOrigins: z.tuple([]).optional(),
  origins: BotTurnOriginsSchema.optional(),
  starterUnrecorded: z.literal(true).optional(),
  republishAutomationId: optId,
  tool: z.enum(WORKER_AGENT_APP_TOOLS),
  input: canopyJsonValueSchemaWithin(WORKER_AGENT_APP_TOOL_INPUT_MAX),
});
export type WorkerAgentAppToolRunRequest = z.output<
  typeof WorkerAgentAppToolRunRequestSchema
>;

export const WorkerAgentAppToolResultSchema = z
  .strictObject({
    text: z.string(),
    isError: flag.optional(),
    imageDataUrl: z
      .string()
      .regex(/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/)
      .optional(),
  })
  .refine(
    ({ text, imageDataUrl }) =>
      utf8ByteLength(JSON.stringify(text)) + (imageDataUrl?.length ?? 0) <=
      WORKER_AGENT_APP_TOOL_RESULT_MAX_BYTES,
    { message: "The tool's result is too large." },
  );
export type WorkerAgentAppToolResult = z.output<
  typeof WorkerAgentAppToolResultSchema
>;

export const WorkerAgentSecretsInputSchema = canopyJsonValueSchemaWithin(
  256 * 1024,
);
const agentSecretPath = z.string().min(1).max(32_768);
const agentSecretUse = z.strictObject({
  tool: z.enum(['RunWithSecrets', 'WriteSecretsFile']),
  command: z.string().max(65_536).optional(),
  cwd: agentSecretPath.optional(),
  path: agentSecretPath.optional(),
  secretNames: z.array(z.string().regex(AGENT_SECRET_NAME_PATTERN)).max(64),
});
export type WorkerAgentSecretUse = z.output<typeof agentSecretUse>;

const agentSecretProvider = servedRevisionGated(
  z.enum(['claude', 'codex', 'cursor', 'opencode', 'copilot']),
  {
    copilot: {
      revision: WORKER_AGENT_HOST_REQUEST_COPILOT_TURNS_REVISION,
      golden:
        'apps/core-daemon/src/__tests__/copilot-turns-suite.ts :: asks an app that knows no Copilot turns for no secrets and no Bot tool',
    },
  },
);

export const WorkerAgentSecretsRequestSchema = z.strictObject({
  kind: z.literal('owner.agentSecrets'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  call: z.discriminatedUnion('op', [
    z.strictObject({
      op: z.literal('ask'),
      provider: agentSecretProvider.optional(),
      approvalMode: z.enum(WORKER_AGENT_APPROVAL_MODES),
      toolUseId: optId,
      input: WorkerAgentSecretsInputSchema,
    }),
    z.strictObject({
      op: z.literal('use'),
      provider: agentSecretProvider.optional(),
      tool: agentSecretUse.shape.tool,
      root: agentSecretPath,
      toolUseId: optId,
      input: WorkerAgentSecretsInputSchema,
      approved: z
        .strictObject({ use: agentSecretUse, byPerson: flag })
        .optional(),
    }),
    z.strictObject({ op: z.literal('ambient.codex'), launchId: z.uuid() }),
    z.strictObject({
      op: z.literal('ambient.open'),
      inheritedEnvFile: agentSecretPath.optional(),
    }),
    z.strictObject({
      op: z.literal('ambient.mode'),
      launchId: z.uuid(),
      fullAccess: flag,
    }),
    z.strictObject({ op: z.literal('ambient.close'), launchId: z.uuid() }),
  ]),
});
export type WorkerAgentSecretsRequest = z.output<
  typeof WorkerAgentSecretsRequestSchema
>;

const agentSecretName = z.string().regex(AGENT_SECRET_NAME_PATTERN);
const agentSecretText = z.string().max(65_536);

const WorkerAgentSecretsResultSchema = z.union([
  z.strictObject({
    status: z.enum(['provided', 'partial', 'declined', 'expired', 'cancelled']),
    secrets: z
      .array(
        z.strictObject({
          name: agentSecretName,
          state: z.enum(['provided', 'skipped', 'unavailable']),
          source: z.enum(['entered', 'saved', 'chat']).optional(),
          scope: z.enum(['chat', 'project']).optional(),
        }),
      )
      .max(10),
    usage: agentSecretText,
  }),
  z.strictObject({
    exitCode: z.number().int().nullable(),
    signal: z.string().max(32).optional(),
    timedOut: flag.optional(),
    stdout: agentSecretText,
    stderr: agentSecretText,
    redactions: z.number().int().min(0),
    missing: z.array(agentSecretName).max(64).optional(),
  }),
  z.strictObject({
    path: agentSecretPath,
    written: z.array(z.string().min(1).max(256)).max(64),
    gitExcluded: flag,
    warning: agentSecretText,
  }),
]);
export type WorkerAgentSecretsResult = z.output<
  typeof WorkerAgentSecretsResultSchema
>;

const WorkerAgentSecretsAnswerSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('result'),
    result: WorkerAgentSecretsResultSchema,
  }),
  z.strictObject({ outcome: z.literal('approval'), use: agentSecretUse }),
  z.strictObject({
    outcome: z.literal('refused'),
    message: z.string().min(1).max(65_536),
  }),
  z.strictObject({ outcome: z.literal('unavailable') }),
  z.strictObject({
    outcome: z.literal('ambient'),
    launchId: z.uuid(),
    envFile: agentSecretPath,
    valuesFile: agentSecretPath,
  }),
  z.strictObject({ outcome: z.literal('done') }),
]);
export type WorkerAgentSecretsAnswer = z.output<
  typeof WorkerAgentSecretsAnswerSchema
>;

export const WORKER_AGENT_BOT_APP_TOOLS = [
  'dispatch_action',
  'search_actions',
  'get_current_ui_state',
  'show_capabilities',
  'start_forked_agent',
  'run_approved_action',
  'run_check',
  'search_deferred_tools',
  'load_deferred_tools',
  'get_github_pull_request_status',
  'set_auto_archive',
  'set_work_entry_auto_delete',
  'set_project_work_entry_auto_delete',
  'save_memory',
  'search_memory',
  'read_memory',
] as const;
export type WorkerAgentBotAppTool = (typeof WORKER_AGENT_BOT_APP_TOOLS)[number];

export const WORKER_AGENT_BOT_DAEMON_TOOLS = [
  'get_script_output',
  'show_files',
  'get_file_comments',
  'respond_to_file_comment',
  'get_pipeline_debug_context',
  'add_ledger_entry',
  'search_ledger_entries',
  'update_ledger_entry',
  'record_decision',
  'track_work',
  'list_work',
  'suggest',
  'read_pipeline_yaml',
  'search_watchers',
  'setup_watchers',
  'watch_github_items',
  'schedule_wakeup',
  'watch_command',
] as const;
export type WorkerAgentBotDaemonTool =
  (typeof WORKER_AGENT_BOT_DAEMON_TOOLS)[number];
export type WorkerAgentBotTool =
  | WorkerAgentBotAppTool
  | WorkerAgentBotDaemonTool;

const LATER_BOT_AGENT = {
  revision: WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION,
  golden:
    "apps/core-daemon/src/__tests__/turn-capabilities-suite.ts :: CAN-9905: asks an app that knows only Claude and Codex Bots to run no other Bot's tool",
};
export const WorkerAgentBotToolRunRequestSchema = z.strictObject({
  kind: z.literal('owner.botTool.run'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  messageId: id,
  harness: servedRevisionGated(z.enum(BOT_TURN_AGENTS), {
    cursor: LATER_BOT_AGENT,
    opencode: LATER_BOT_AGENT,
    copilot: {
      revision: WORKER_AGENT_HOST_REQUEST_COPILOT_TURNS_REVISION,
      golden:
        'apps/core-daemon/src/__tests__/copilot-turns-suite.ts :: asks an app that knows no Copilot turns for no secrets and no Bot tool',
    },
  }),
  smallImages: z.literal(true).optional(),
  invocationId: z.string().min(1).max(2_048),
  toolUseId: id,
  approvalMode: z.enum(WORKER_AGENT_APPROVAL_MODES),
  startedBy: z.enum(['person', 'other']),
  ambient: flag,
  personInputs: z.array(id).min(1).max(1_024).nullable(),
  origins: BotTurnOriginsSchema,
  tool: z.enum(WORKER_AGENT_BOT_APP_TOOLS),
  input: canopyJsonValueSchemaWithin(WORKER_AGENT_APP_TOOL_INPUT_MAX),
});
export type WorkerAgentBotToolRunRequest = z.output<
  typeof WorkerAgentBotToolRunRequestSchema
>;

const cursorObservation = z.strictObject({
  epoch: z.string().uuid(),
  generation: z.number().int().nonnegative(),
  sequence: z.number().int().positive(),
});

const cursorFeedback = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('observe') }),
  z.strictObject({
    action: z.literal('refused'),
    observation: cursorObservation,
  }),
  z.strictObject({
    action: z.literal('config'),
    model: z.string().min(1).max(512),
  }),
]);

export type WorkerAgentCursorFeedback = z.output<typeof cursorFeedback>;

export const WorkerAgentHostActionRequestSchema = z.discriminatedUnion('kind', [
  WorkerAgentHelperPolicyCheckRequestSchema,
  WorkerAgentHelperRouteResolveRequestSchema,
  WorkerAgentHelperRouteReleaseRequestSchema,
  z.strictObject({
    kind: z.literal('helper.route.waitForQuota'),
    leaseId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal('owner.claudeMod.surfacePush'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    push: canopyJsonValueSchemaWithin(256 * 1024),
  }),
  z.strictObject({
    kind: z.literal('owner.voice.pairing'),
    bridge: VoiceBridgeIdentitySchema,
    fullWindow: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal('owner.app.isPackaged') }),
  z.strictObject({
    kind: z.literal('owner.wakeLock.acquire'),
    key: id,
    reason: z.string().min(1).max(256),
  }),
  z.strictObject({ kind: z.literal('owner.wakeLock.release'), key: id }),
  z.strictObject({
    kind: z.literal('owner.model.routing'),
    provider: ownerModelHarness,
    ...ownerModelReqBase,
  }),
  z.strictObject({
    kind: z.literal('owner.model.invocation'),
    harness: ownerModelHarness,
    ...ownerModelReqBase,
  }),
  WorkerAgentClaudeWorkerApprovalOpenRequestSchema,
  WorkerAgentClaudeWorkerApprovalCheckRequestSchema,
  z.strictObject({
    kind: z.literal('claudeWorker.approval.close'),
    workerSessionId,
  }),
  WorkerAgentTurnCredentialAttestRequestSchema,
  z.strictObject({
    kind: z.literal('owner.turnCredential.release'),
    attestationId: z.uuid(),
    keepLease: z.literal(true).optional(),
  }),
  WorkerAgentModelDefaultRequestSchema,
  WorkerAgentClaudeTerminalCredentialsRequestSchema,
  WorkerAgentClaudeTerminalApprovalCardRequestSchema,
  WorkerAgentClaudeTerminalPromptFactsRequestSchema,
  WorkerAgentClaudeTerminalBotModeCheckRequestSchema,
  WorkerAgentClaudeTerminalHookObservedRequestSchema,
  WorkerAgentPromptSuggestionRequestSchema,
  WorkerAgentFileCommentsChangedRequestSchema,
  WorkerAgentPlanCommentsChangedRequestSchema,
  WorkerAgentShowFilesRequestSchema,
  WorkerAgentTurnCapabilitiesRequestSchema,
  WorkerAgentAppToolRunRequestSchema,
  WorkerAgentTurnMcpServersReleaseRequestSchema,
  WorkerAgentSecretsRequestSchema,
  WorkerAgentBotToolRunRequestSchema,
  WorkerAgentTurnModelGatewayRequestSchema,
  z.strictObject({
    kind: z.literal('owner.visual.render'),
    page: WorkerVisualPageParamsSchema,
  }),
  WorkerAgentDelegateItemsRequestSchema,
  WorkerAgentTurnShellVariablesRequestSchema,
  WorkerAgentOpenCodeSignInRequestSchema,
  WorkerAgentCopilotSignInRequestSchema,
  z.strictObject({
    kind: z.literal('owner.cursor.feedback'),
    feedback: cursorFeedback,
  }),
  ...mainHostedRequests,
]);
export type WorkerAgentHostActionRequest = z.output<
  typeof WorkerAgentHostActionRequestSchema
>;

export const WorkerAgentHostRequestSchema = z.strictObject({
  requestId: id,
  deadlineAt: timestamp,
  request: WorkerAgentHostActionRequestSchema,
});
export type WorkerAgentHostRequest = z.output<
  typeof WorkerAgentHostRequestSchema
>;

export const WorkerAgentHostWithdrawalSchema = z.strictObject({
  withdrawn: z.literal(true),
  requestId: id,
});
export type WorkerAgentHostWithdrawal = z.output<
  typeof WorkerAgentHostWithdrawalSchema
>;

export const WorkerAgentHostRequestsItemSchema = z.union([
  WorkerAgentHostRequestSchema,
  WorkerAgentHostWithdrawalSchema,
]);
export type WorkerAgentHostRequestsItem = z.output<
  typeof WorkerAgentHostRequestsItemSchema
>;

export function isWorkerAgentHostWithdrawal(
  item: WorkerAgentHostRequestsItem,
): item is WorkerAgentHostWithdrawal {
  return 'withdrawn' in item;
}

const ENV_ENTRIES_MAX = 64;

export const WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS = [
  'accountProxyRouted',
  'modelGatewayRouted',
  'aiCreditsRouted',
] as const;
export type WorkerAgentHelperRouteUnavailableReason =
  (typeof WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS)[number];

export function workerAgentHelperRouteUnavailableReason(route: {
  aiCreditsRouted: boolean;
  modelGatewayRouted?: boolean;
  accountProxyRouted?: boolean;
}): WorkerAgentHelperRouteUnavailableReason | null {
  if (route.accountProxyRouted === true) return 'accountProxyRouted';
  if (route.modelGatewayRouted === true) return 'modelGatewayRouted';
  if (route.aiCreditsRouted) return 'aiCreditsRouted';
  return null;
}

export const WorkerAgentHelperRouteLeaseSchema = z.strictObject({
  leaseId: id,
  harness: z.enum(['claude', 'codex']),
  providerType: z.enum(['claude', 'ollama', 'codex']),
  source: z.string().min(1).max(64),
  sdkModel: model.optional(),
  resolvedModel: model.optional(),
  envOverride: boundedRecord(
    z.record(z.string().min(1).max(128), z.string().max(4_096)),
    ENV_ENTRIES_MAX,
  ).optional(),
  codexConfig: boundedRecord(
    z.record(z.string().min(1).max(128), CanopyJsonValueSchema),
    ENV_ENTRIES_MAX,
  ).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  workOwner: WorkerAgentHostWorkOwnerSchema.optional(),
  aiCreditsRouted: flag,
  modelGatewayRouted: flag.optional(),
  accountProxyRouted: flag.optional(),
});
export type WorkerAgentHelperRouteLease = z.output<
  typeof WorkerAgentHelperRouteLeaseSchema
>;

const brokerUrl = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/codex-gateway\/[a-f0-9]{48}$/)
  .refine((value) => Number(value.split(':')[2]?.split('/')[0]) <= 65535);
const attributionName = z.enum([
  'x-canopy-model-library-protocol',
  'x-canopy-workspace',
  'x-canopy-worktree',
  'x-canopy-work-owner',
  'x-canopy-org-project',
]);
const attributionValue = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/);
const sideModel = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\r\n\0]+$/)
  .optional();
const brokerEnv = z.strictObject({
  ANTHROPIC_BASE_URL: brokerUrl,
  ANTHROPIC_AUTH_TOKEN: z.literal('canopy-loopback-broker'),
  ANTHROPIC_API_KEY: z.literal(''),
  ANTHROPIC_CUSTOM_HEADERS: z
    .string()
    .max(4096)
    .refine((value) =>
      value.split('\n').every((line) => {
        const [name, content, ...extra] = line.split(': ');
        return (
          !extra.length &&
          attributionName.safeParse(name).success &&
          attributionValue.safeParse(content).success
        );
      }),
    )
    .optional(),
  CLAUDE_CODE_USE_BEDROCK: z.literal('').optional(),
  CLAUDE_CODE_USE_VERTEX: z.literal('').optional(),
  CLAUDE_CODE_INLINE_TOOLS: z.literal('false').optional(),
  CLAUDE_CODE_SUBAGENT_MODEL_FORCE: z.literal('1').optional(),
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: z.literal('1').optional(),
  DISABLE_PROMPT_CACHING: z.literal('1').optional(),
  ANTHROPIC_DEFAULT_HAIKU_MODEL: sideModel,
  ANTHROPIC_DEFAULT_SONNET_MODEL: sideModel,
  ANTHROPIC_DEFAULT_OPUS_MODEL: sideModel,
  ANTHROPIC_SMALL_FAST_MODEL: sideModel,
  CLAUDE_CODE_SUBAGENT_MODEL: sideModel,
});

export function isLoopbackClaudeEnv(env: unknown): boolean {
  return brokerEnv.safeParse(env).success;
}

const brokerSignInEnv = brokerEnv.extend({
  ANTHROPIC_AUTH_TOKEN: z.literal(''),
  CLAUDE_CODE_OAUTH_TOKEN: z.literal('canopy-loopback-broker'),
});

export function isLoopbackClaudeSignInEnv(env: unknown): boolean {
  return brokerSignInEnv.safeParse(env).success;
}

const cloudEnv = {
  ANTHROPIC_API_KEY: z.literal(''),
  ANTHROPIC_AUTH_TOKEN: z.literal(''),
  CLAUDE_CODE_OAUTH_TOKEN: z.literal(''),
  AWS_BEARER_TOKEN_BEDROCK: z.literal(''),
  ANTHROPIC_DEFAULT_HAIKU_MODEL: sideModel,
  ANTHROPIC_DEFAULT_SONNET_MODEL: sideModel,
  ANTHROPIC_DEFAULT_OPUS_MODEL: sideModel,
  ANTHROPIC_SMALL_FAST_MODEL: sideModel,
  CLAUDE_CODE_SUBAGENT_MODEL: sideModel,
};
const cloudPlace = z.string().regex(/^[a-z0-9-]{1,64}$/);
const brokerCloudEnv = z.union([
  z.strictObject({
    ...cloudEnv,
    CLAUDE_CODE_USE_BEDROCK: z.literal('1'),
    CLAUDE_CODE_USE_VERTEX: z.literal(''),
    CLAUDE_CODE_SKIP_BEDROCK_AUTH: z.literal('1'),
    ANTHROPIC_BEDROCK_BASE_URL: brokerUrl,
    AWS_REGION: cloudPlace,
  }),
  z.strictObject({
    ...cloudEnv,
    CLAUDE_CODE_USE_VERTEX: z.literal('1'),
    CLAUDE_CODE_USE_BEDROCK: z.literal(''),
    CLAUDE_CODE_SKIP_VERTEX_AUTH: z.literal('1'),
    ANTHROPIC_VERTEX_BASE_URL: brokerUrl,
    ANTHROPIC_VERTEX_PROJECT_ID: cloudPlace,
    CLOUD_ML_REGION: cloudPlace,
  }),
]);

export function isLoopbackClaudeCloudEnv(env: unknown): boolean {
  return brokerCloudEnv.safeParse(env).success;
}

const providerId = z.enum([
  'canopy_account_proxy',
  'canopy_org_gateway',
  'canopy_ai_credits',
]);
const brokerConfig = z.strictObject({
  model_provider: providerId,
  model: model.optional(),
  model_providers: z.partialRecord(
    providerId,
    z.strictObject({
      name: z.string().min(1).max(128),
      base_url: brokerUrl,
      wire_api: z.literal('responses'),
      requires_openai_auth: z.literal(false),
      http_headers: z
        .partialRecord(attributionName, attributionValue)
        .optional(),
    }),
  ),
});

export const CODEX_OWN_KEY_PROVIDER = 'canopy_own_key';

const codexOwnKeyConfig = z.strictObject({
  model_provider: z.literal(CODEX_OWN_KEY_PROVIDER),
  model_providers: z.strictObject({
    [CODEX_OWN_KEY_PROVIDER]: z.strictObject({
      name: z.literal('Own API key'),
      base_url: brokerUrl,
      wire_api: z.literal('responses'),
      requires_openai_auth: z.boolean(),
      request_max_retries: z.number().int().min(0).max(100).optional(),
      stream_max_retries: z.number().int().min(0).max(100).optional(),
      stream_idle_timeout_ms: z
        .number()
        .int()
        .min(1)
        .max(86_400_000)
        .optional(),
    }),
  }),
});
export type CodexOwnKeyConfig = z.output<typeof codexOwnKeyConfig>;

export function readCodexOwnKeyConfig(
  config: unknown,
): CodexOwnKeyConfig | undefined {
  return codexOwnKeyConfig.safeParse(config).data;
}

export function isWorkerHelperProxyLease(
  route: WorkerAgentHelperRouteLease,
): boolean {
  const account = route.accountProxyRouted === true;
  if (
    account === route.aiCreditsRouted ||
    (account && route.modelGatewayRouted)
  )
    return false;
  if (route.harness === 'claude')
    return (
      route.providerType === 'claude' &&
      !route.codexConfig &&
      brokerEnv.safeParse(route.envOverride).success
    );
  if (route.providerType !== 'codex' || route.envOverride) return false;
  const parsed = brokerConfig.safeParse(route.codexConfig);
  if (!parsed.success) return false;
  const expected = account
    ? 'canopy_account_proxy'
    : route.modelGatewayRouted
      ? 'canopy_org_gateway'
      : 'canopy_ai_credits';
  return (
    parsed.data.model_provider === expected &&
    Object.keys(parsed.data.model_providers).length === 1 &&
    !!parsed.data.model_providers[expected] &&
    parsed.data.model === (account ? undefined : route.sdkModel)
  );
}

const ownerModelRoutingOverride = z.strictObject({
  provider: ownerModelHarness,
  model,
  modelGatewayRouted: flag,
  accountProxyRouted: flag,
});
export type WorkerAgentOwnerModelRoutingOverride = z.output<
  typeof ownerModelRoutingOverride
>;

const ownerModelInvocation = z.strictObject({
  source: z.string().min(1).max(64),
  harness: ownerModelHarness,
  runtimeModel: z.string().max(512),
  aiCreditsRouted: flag,
  modelGatewayRouted: flag,
  accountProxyRouted: flag,
});
export type WorkerAgentOwnerModelInvocation = z.output<
  typeof ownerModelInvocation
>;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const WorkerAgentOpenCodeRouteLeaseSchema = z.strictObject({
  funding: z.enum(['ai-credits', 'org-gateway']),
  route: z.strictObject({
    bindingKey: sha256,
    selection: z.strictObject({ modelId: model, fundingKey: sha256 }),
    protocol: z.enum(['anthropic-messages', 'openai-responses']),
    baseUrl: z
      .string()
      .regex(
        /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/codex-gateway\/[a-f0-9]{48}$/,
      ),
    model: z.strictObject({
      id: model,
      contextWindow: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      outputLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      supportsVision: flag,
    }),
    headers: boundedRecord(
      z.record(z.string().min(1).max(128), z.string().max(2_048)),
      16,
    ),
  }),
});
export type WorkerAgentOpenCodeRouteLease = z.output<
  typeof WorkerAgentOpenCodeRouteLeaseSchema
>;

export const WorkerAgentTurnCredentialLeaseSchema = z.strictObject({
  leaseId: z.uuid(),
  envOverride: WorkerAgentHelperRouteLeaseSchema.shape.envOverride,
  codexConfig: WorkerAgentHelperRouteLeaseSchema.shape.codexConfig,
  codexProxyWindow: z
    .strictObject({
      model,
      maxTokens: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .nullable(),
    })
    .optional(),
  hiddenVariables: z.array(z.string().min(1).max(256)).max(64).optional(),
  sdkModel: WorkerAgentHelperRouteLeaseSchema.shape.sdkModel,
  openCode: WorkerAgentOpenCodeRouteLeaseSchema.optional(),
  accountProxyConnectionId: id.optional(),
});
export type WorkerAgentTurnCredentialLease = z.output<
  typeof WorkerAgentTurnCredentialLeaseSchema
>;

export const WorkerAgentTurnCredentialAttestationSchema = z.strictObject({
  attestationId: z.uuid(),
  binding: WorkerAgentTurnCredentialBindingSchema,
  profile: z.enum(['default', 'test']),
  lease: WorkerAgentTurnCredentialLeaseSchema.optional(),
  claudeRouting: WorkerAgentTurnLaunchSchema.shape.routing,
  claudeFolder: z.string().min(1).max(4_096).optional(),
  promptSuggestions: z.literal(true).optional(),
});
export type WorkerAgentTurnCredentialAttestation = z.output<
  typeof WorkerAgentTurnCredentialAttestationSchema
>;

export const WorkerAgentHostResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('policy'),
    blocked: flag,
  }),
  z.strictObject({
    status: z.literal('route'),
    route: WorkerAgentHelperRouteLeaseSchema,
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum(WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS),
  }),
  z.strictObject({
    status: z.literal('claudeMod.pushed'),
  }),
  z
    .strictObject({
      status: z.literal('voice.pairing'),
      paired: flag,
      connectionUnknown: z.literal(true).optional(),
      fullWindow: z.literal(true).optional(),
      senderLabel: z.string().max(64).optional(),
      reason: z.enum(['revoked', 'other_run']).optional(),
      devicePaired: z.literal(true).optional(),
    })
    .refine((reply) => !reply.connectionUnknown || !reply.paired)
    .refine(
      (reply) =>
        !reply.devicePaired ||
        (reply.connectionUnknown === true && reply.reason === 'other_run'),
    ),
  z.strictObject({ status: z.literal('released') }),
  z.strictObject({ status: z.literal('quota.ready') }),
  z.strictObject({
    status: z.literal('packaged'),
    isPackaged: flag,
  }),
  z.strictObject({ status: z.literal('wakeLock.acquired') }),
  z.strictObject({ status: z.literal('wakeLock.released') }),
  z.strictObject({
    status: z.literal('model.routing'),
    override: ownerModelRoutingOverride.nullable(),
  }),
  z.strictObject({
    status: z.literal('model.invocation'),
    invocation: ownerModelInvocation,
  }),
  z.strictObject({ status: z.literal('claudeWorker.approval.opened') }),
  z.strictObject({
    status: z.literal('claudeWorker.approval.decision'),
    decision: z.enum(['allow', 'deny']),
    message: message.optional(),
    stopTurn: z.literal(true).optional(),
  }),
  z.strictObject({ status: z.literal('claudeWorker.approval.closed') }),
  z.strictObject({
    status: z.literal('turnCredential.attested'),
    attestation: WorkerAgentTurnCredentialAttestationSchema,
  }),
  z.strictObject({ status: z.literal('turnCredential.released') }),
  z.strictObject({
    status: z.literal('model.default'),
    selection: z
      .strictObject({
        model,
        provider: ownerModelDefaultHarness,
      })
      .nullable(),
  }),
  z.strictObject({ status: z.literal('promptSuggestion.taken') }),
  z.strictObject({ status: z.literal('interface.fileCommentsAnnounced') }),
  z.strictObject({ status: z.literal('interface.planCommentsAnnounced') }),
  z.strictObject({
    status: z.literal('interface.filesShown'),
    result: WorkerAgentShowFilesResultSchema,
  }),
  z.strictObject({
    status: z.literal('turn.capabilities'),
    capabilities: WorkerAgentTurnCapabilitiesSchema,
  }),
  z.strictObject({ status: z.literal('turn.mcpServers.released') }),
  z.strictObject({
    status: z.literal('botTool.ran'),
    result: WorkerAgentAppToolResultSchema,
  }),
  z.strictObject({
    status: z.literal('appTool.ran'),
    result: WorkerAgentAppToolResultSchema,
  }),
  z.strictObject({
    status: z.literal('agentSecrets.answered'),
    answer: WorkerAgentSecretsAnswerSchema,
  }),
  z.strictObject({
    status: z.literal('turn.modelGateway'),
    refusal: message.nullable(),
  }),
  z.strictObject({
    status: z.literal('visual.rendered'),
    page: WorkerVisualPageResultSchema,
  }),
  z.strictObject({
    status: z.literal('delegate.agentItems'),
    answer: WorkerAgentDelegateItemsSchema,
  }),
  z.strictObject({
    status: z.literal('turn.shellVariables'),
    shellVariables: WorkerAgentTurnShellVariablesSchema,
  }),
  z.strictObject({
    status: z.literal('openCode.signIn'),
    variables: WorkerAgentOpenCodeSignInVariablesSchema,
  }),
  z.strictObject({
    status: z.literal('copilot.signIn'),
    answer: WorkerAgentCopilotSignInAnswerSchema,
  }),
  z.strictObject({
    status: z.literal('cursor.feedback'),
    observation: cursorObservation.optional(),
    message: z.string().max(512).optional(),
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.launch.credentials'),
    token: z.string().min(32).max(256),
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.approval.answer'),
    decision: WorkerAgentClaudeTerminalCardDecisionSchema.nullable(),
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.prompt.facts'),
    ledgerHint: z
      .string()
      .max(WORKER_AGENT_CLAUDE_TERMINAL_ADVISORY_MAX)
      .nullable(),
    botModesGovern: flag,
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.botMode.verdict'),
    refusal: z.string().min(1).max(4_096).nullable(),
  }),
  z.strictObject({ status: z.literal('claudeTerminal.hook.projected') }),
  z.strictObject({
    status: z.literal('failure'),
    message,
    reason: z
      .enum([
        'usage_limit',
        'credits_unavailable',
        'credits_apply',
        'app_token',
        'codex_settings_unread',
        'organization_key',
        ...CORE_CHAT_PINNED_RESUME_REFUSALS,
      ])
      .optional(),
    voiceRefused: z.literal(true).optional(),
  }),
  ...mainHostedAnswers,
]);
export type WorkerAgentHostResult = z.output<
  typeof WorkerAgentHostResultSchema
>;

export const WORKER_AGENT_HOST_REQUEST_TURN_SHELL_VARIABLES_REVISION =
  39 as const;
export const WORKER_AGENT_HOST_REQUEST_OPENCODE_SIGN_IN_REVISION = 40 as const;
export const WORKER_AGENT_HOST_REQUEST_DEVICE_PAIRED_REVISION = 41 as const;
export const WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION = 45 as const;
export const WORKER_AGENT_HOST_REQUEST_ACP_SECRETS_REVISION = 46 as const;
export const WORKER_AGENT_HOST_REQUEST_OWN_CREDENTIALS_REVISION = 47 as const;

export const WORKER_AGENT_HOST_REQUEST_CURSOR_FEEDBACK_REVISION = 48 as const;
export const WORKER_AGENT_HOST_REQUEST_CODEX_PROXY_WINDOW_REVISION =
  49 as const;
export const WORKER_AGENT_HOST_REQUEST_CODEX_AMBIENT_REVISION = 50;

export const WORKER_AGENT_HOST_REQUEST_COWORK_MCP_SERVERS_REVISION =
  53 as const;

export const WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS = {
  'worker.agent.hostRequests': WORKER_AGENT_HOST_REQUEST_UNREADY_PICKS_REVISION,
} as const;

export const WORKER_AGENT_HOST_REQUEST_OFFER_FLAGS_REVISION = 7 as const;

export const WORKER_AGENT_HOST_REQUEST_BOT_ORIGINS_REVISION = 10 as const;
export const WORKER_AGENT_HOST_REQUEST_SCHEDULE_OFFERS_REVISION = 12 as const;

export const WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION = 13 as const;
export const WORKER_AGENT_HOST_REQUEST_COMMENT_NOTICES_REVISION = 14 as const;
export const WORKER_AGENT_HOST_REQUEST_INTERFACE_REVISION = 15 as const;
export const WORKER_AGENT_HOST_REQUEST_TURN_CAPABILITIES_REVISION = 16 as const;
export const WORKER_AGENT_HOST_REQUEST_APP_TOOLS_REVISION = 19 as const;
export const WORKER_AGENT_HOST_REQUEST_VOICE_ROUTES_REVISION = 20 as const;
export const WORKER_AGENT_HOST_REQUEST_VOICE_CREDITS_UNTIL_RESET_REVISION =
  21 as const;
export const WORKER_AGENT_HOST_REQUEST_EDITOR_TOOLS_REVISION = 22 as const;
export const WORKER_AGENT_HOST_REQUEST_BOT_TOOLS_REVISION = 25 as const;
export const WORKER_AGENT_HOST_REQUEST_TURN_MODEL_GATEWAY_REVISION =
  26 as const;
export const WORKER_AGENT_HOST_REQUEST_TURN_MCP_SERVERS_REVISION = 28 as const;
export const WORKER_AGENT_HOST_REQUEST_AGENT_SECRETS_REVISION = 28 as const;
export const WORKER_AGENT_HOST_REQUEST_CODEX_SECRETS_REVISION = 33;
export const WORKER_AGENT_HOST_REQUEST_DIRECT_TOOLS_REVISION = 29 as const;
export const WORKER_AGENT_HOST_REQUEST_BASE_BRANCH_TOOL_REVISION = 32 as const;
export const WORKER_AGENT_HOST_REQUEST_DELEGATE_PAYERS_REVISION = 36 as const;
export const WORKER_AGENT_HOST_REQUEST_SKILL_PLUGINS_REVISION = 36 as const;
export const WORKER_AGENT_HOST_REQUEST_DELEGATE_ITEMS_REVISION = 37 as const;
export const WORKER_AGENT_HOST_REQUEST_APP_TOKEN_REVISION = 38 as const;

export const WORKER_AGENT_PROMPT_SUGGESTIONS_REVISION = 7 as const;

export function workerAdmitsPromptSuggestions(revision: number): boolean {
  return revision >= WORKER_AGENT_PROMPT_SUGGESTIONS_REVISION;
}

export const WORKER_AGENT_HOST_REQUEST_ANY_PROVIDER_DEFAULTS_REVISION =
  7 as const;

export const WorkerAgentHostRequestsParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  proxyFreeHelperRoutes: z.literal(true).optional(),
  claudeWorkerToolApprovals: z.literal(true).optional(),
  turnCredentialAttestations: z.literal(true).optional(),
  modelDefaults: z.literal(true).optional(),
  claudeTerminalHooks: z.literal(true).optional(),
  voicePairing: z.literal(true).optional(),
  persistentEffortOffers: z.literal(true).optional(),
  agentSenderOffers: z.literal(true).optional(),
  scheduleOffers: z.literal(true).optional(),
  inputHistory: z.literal(true).optional(),
  promptSuggestions: z.literal(true).optional(),
  botOriginOffers: z.literal(true).optional(),
  modelDefaultsAnyProvider: z.literal(true).optional(),
  turnBilling: z.literal(true).optional(),
  commentNotices: z.literal(true).optional(),
  interfaceRequests: z.literal(true).optional(),
  turnCapabilities: z.literal(true).optional(),
  appTools: z.literal(true).optional(),
  voiceRoutes: z.literal(true).optional(),
  voiceCreditsUntilReset: z.literal(true).optional(),
  botTools: z.literal(true).optional(),
  editorTools: z.literal(true).optional(),
  turnModelGateways: z.literal(true).optional(),
  turnMcpServers: z.literal(true).optional(),
  coworkMcpServers: z.literal(true).optional(),
  coworkCopilot: z.literal(true).optional(),
  agentSecrets: z.literal(true).optional(),
  codexSecretsRevision: z.number().int().positive().optional(),
  visualRenders: z.literal(true).optional(),
  autoDeleteTool: z.literal(true).optional(),
  baseBranchTool: z.literal(true).optional(),
  delegatePayers: z.literal(true).optional(),
  delegateItems: z.literal(true).optional(),
  botAgents: z.literal(true).optional(),
  turnShellVariables: z.literal(true).optional(),
  openCodeSignIn: z.literal(true).optional(),
  copilotSignIn: z.literal(true).optional(),
  cursorFeedback: z.literal(true).optional(),
  copilotTurns: z.literal(true).optional(),
  unrecordedStarters: z.literal(true).optional(),
  billedHelperRoutes: z.literal(true).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WorkerAgentHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const WorkerAgentHostRequestRespondParamsSchema = z.strictObject({
  requestId: id,
  result: WorkerAgentHostResultSchema,
});

export const WorkerAgentHostRequestRespondResultSchema = z.strictObject({
  requestId: id,
  outcome: z.enum(['applied', 'already_settled']),
  settledAt: timestamp,
});
export type WorkerAgentHostRequestRespondResult = z.output<
  typeof WorkerAgentHostRequestRespondResultSchema
>;

export const WorkerAgentHostRequestErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_AGENT_HOST_REQUEST_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerAgentHostRequestsEndSchema = CanopyStreamEndSchema.extend({
  error: WorkerAgentHostRequestErrorSchema.nullable(),
});

export const WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.hostRequest.respond': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 5,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: WorkerAgentHostRequestRespondParamsSchema,
      result: WorkerAgentHostRequestRespondResultSchema,
      error: WorkerAgentHostRequestErrorSchema,
    }),
  });

export const WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('worker', {
    'worker.agent.hostRequests': defineCanopyStream({
      plane: 'worker',
      domain: 'agent',
      version: 55,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: WorkerAgentHostRequestsParamsSchema,
      openResult: WorkerAgentHostRequestsOpenResultSchema,
      item: WorkerAgentHostRequestsItemSchema,
      end: WorkerAgentHostRequestsEndSchema,
      error: WorkerAgentHostRequestErrorSchema,
    }),
  });

export const HELPER_DAEMON_KINDS = [
  'bot_avatar_generation',
  'bot_share_fix',
  'slack_relevance',
  'slack_agent_routing',
  'cron_generation',
  'automation_if_command_generation',
  'pr_split_planning',
  'bot_job_suggestion',
  'gmail_trigger_poll',
] as const satisfies readonly WorkerAgentHelperKind[];
export type HelperDaemonKind = (typeof HELPER_DAEMON_KINDS)[number];

export const WORKER_AGENT_HELPER_REQUEST_VERSION = 1;
export const WORKER_AGENT_HELPER_REQUEST_TEXT_MAX = 1_048_576;
export const WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX = 4;
export const WORKER_AGENT_HELPER_CONNECTOR_READ_DISALLOWED_TOOLS_MAX = 500;
export const WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX = 256;
export const WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX = 6_291_456;
export const WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX = 7_340_032;

export const WORKER_AGENT_HELPER_CONNECTOR_READ_ALLOWED_TOOLS: Readonly<
  Record<'gmail_trigger_poll', readonly string[]>
> = {
  gmail_trigger_poll: ['mcp__claude_ai_Gmail__search_threads'],
};

export const WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES = [
  'permission_mode',
  'api_key',
  'tool_missing',
  'no_init',
] as const;
export type WorkerAgentHelperConnectorReadUnavailableStatus =
  (typeof WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES)[number];

export const WORKER_AGENT_HELPER_REQUEST_ERROR_CODES = [
  'worker.agent.helperUnavailable',
  'worker.agent.helperPolicyBlocked',
  'worker.agent.helperConnectorReadRoute',
  WORKER_AGENT_HELPER_FAILED_CODE,
] as const;

const promptText = z.string().max(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX);
const CONNECTOR_TOOL_NAME = /^mcp__[A-Za-z0-9_-]+$/;
const connectorToolName = z.string().min(1).max(256).regex(CONNECTOR_TOOL_NAME);

function connectorServerRule(name: string): string | null {
  const end = name.indexOf('__', 'mcp__'.length);
  return name.startsWith('mcp__') && end > 'mcp__'.length
    ? name.slice(0, end)
    : null;
}

export const WorkerAgentHelperConnectorReadCustodySchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('signed_out'),
      admissionEpoch: z.uuid(),
      admissionGeneration: z.number().int().positive(),
    }),
    z.strictObject({
      kind: z.literal('signed_in'),
      admissionEpoch: z.uuid(),
      admissionGeneration: z.number().int().positive(),
      routeIdentity: z.string().min(1).max(256),
      credentialGeneration: z.number().int().min(1),
    }),
  ],
);
export type WorkerAgentHelperConnectorReadCustody = z.output<
  typeof WorkerAgentHelperConnectorReadCustodySchema
>;

export const WorkerAgentHelperConnectorReadParamsSchema = z
  .strictObject({
    tool: connectorToolName,
    disallowedTools: z
      .array(connectorToolName)
      .max(WORKER_AGENT_HELPER_CONNECTOR_READ_DISALLOWED_TOOLS_MAX),
    custody: WorkerAgentHelperConnectorReadCustodySchema.optional(),
  })
  .superRefine((read, ctx) => {
    const ownServer = connectorServerRule(read.tool)?.toLowerCase();
    if (ownServer === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['tool'],
        message: 'A connector read names one connector tool.',
      });
      return;
    }
    const ownTool = read.tool.toLowerCase();
    for (let i = 0; i < read.disallowedTools.length; i++) {
      const entry = read.disallowedTools[i];
      if (entry === undefined) continue;
      const lower = entry.toLowerCase();
      if (lower === ownTool || lower === ownServer) {
        ctx.addIssue({
          code: 'custom',
          path: ['disallowedTools', i],
          message: 'A connector read cannot disallow its own tool.',
        });
      }
    }
  });
export type WorkerAgentHelperConnectorReadParams = z.output<
  typeof WorkerAgentHelperConnectorReadParamsSchema
>;

export const WorkerAgentHelperConnectorReadResultSchema = z
  .strictObject({
    events: z
      .array(
        canopyJsonValueSchemaWithin(
          WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX,
        ),
      )
      .max(WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX),
    status: z.enum(['ok', 'unavailable', 'failed', 'overflow']),
    unavailableStatus: z
      .enum(WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES)
      .optional(),
  })
  .superRefine((result, ctx) => {
    if (
      result.status === 'unavailable' &&
      result.unavailableStatus === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['unavailableStatus'],
        message: 'An unavailable connector read must name its init status.',
      });
    } else if (
      result.status !== 'unavailable' &&
      result.unavailableStatus !== undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['unavailableStatus'],
        message:
          'Only an unavailable connector read carries unavailableStatus.',
      });
    }
    let totalBytes = 0;
    for (const event of result.events) {
      try {
        const serialized = JSON.stringify(event);
        totalBytes += utf8ByteLength(serialized);
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['events'],
          message: 'Connector read events must be JSON-serializable.',
        });
        return;
      }
      if (totalBytes > WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX) {
        ctx.addIssue({
          code: 'custom',
          path: ['events'],
          message: 'Connector read events exceed the total byte limit.',
        });
        return;
      }
    }
  });
export type WorkerAgentHelperConnectorReadResult = z.output<
  typeof WorkerAgentHelperConnectorReadResultSchema
>;

export const WorkerAgentHelperRequestParamsSchema = z
  .strictObject({
    version: z.literal(WORKER_AGENT_HELPER_REQUEST_VERSION),
    kind: z.enum(HELPER_DAEMON_KINDS),
    label: z.string().min(1).max(128),
    model: z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX),
    thinkingLevel: z.enum(THINKING_LEVELS).optional(),
    workspaceId: optId,
    workOwner: boundOwner,
    systemPrompt: promptText,
    userMessage: promptText.min(1),
    schema: boundedRecord(
      z.record(
        z.string().min(1).max(128),
        canopyJsonValueSchemaWithin(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX),
      ),
      64,
    ),
    maxTurns: z.number().int().min(1).max(10),
    timeoutMs: z.number().int().min(1_000).max(600_000),
    localMemoryEnabled: flag,
    routing: WorkerAgentHelperRoutingSchema,
    connectorRead: WorkerAgentHelperConnectorReadParamsSchema.optional(),
    _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
  })
  .superRefine((params, ctx) => {
    if (
      params.routing.proxyTicket &&
      (!isLeasedHelperKind(params.kind) || params.routing.onDeviceOnly)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['routing', 'proxyTicket'],
        message: 'This helper cannot use a proxy ticket.',
      });
    }
    const isConnectorRead = params.kind === 'gmail_trigger_poll';
    if (isConnectorRead !== (params.connectorRead !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['connectorRead'],
        message: isConnectorRead
          ? 'A connector-read helper kind requires connectorRead.'
          : 'Only a connector-read helper kind may carry connectorRead.',
      });
      return;
    }
    if (
      params.kind === 'gmail_trigger_poll' &&
      params.connectorRead !== undefined
    ) {
      if (
        !WORKER_AGENT_HELPER_CONNECTOR_READ_ALLOWED_TOOLS[params.kind].includes(
          params.connectorRead.tool,
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['connectorRead', 'tool'],
          message:
            'This helper kind does not permit the requested connector tool.',
        });
      }
      const allowedMaxTurns =
        params.connectorRead.disallowedTools.length === 0 ? 2 : 1;
      if (params.maxTurns > allowedMaxTurns) {
        ctx.addIssue({
          code: 'custom',
          path: ['maxTurns'],
          message:
            'A Gmail trigger poll allows at most 1 turn with a deny list or 2 turns without one.',
        });
      }
    }
  });
export type WorkerAgentHelperRequestParams = z.output<
  typeof WorkerAgentHelperRequestParamsSchema
>;

export const WorkerAgentHelperRequestResultSchema = z
  .strictObject({
    kind: z.enum(HELPER_DAEMON_KINDS),
    candidates: z
      .array(canopyJsonValueSchemaWithin(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX))
      .max(WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX),
    usage: WorkerAgentHelperUsageSchema,
    connectorRead: WorkerAgentHelperConnectorReadResultSchema.optional(),
  })
  .superRefine((result, ctx) => {
    const isConnectorRead = result.kind === 'gmail_trigger_poll';
    if (isConnectorRead !== (result.connectorRead !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['connectorRead'],
        message: isConnectorRead
          ? 'A connector-read helper result requires connectorRead.'
          : 'Only a connector-read helper result may carry connectorRead.',
      });
    }
  });
export type WorkerAgentHelperRequestResult = z.output<
  typeof WorkerAgentHelperRequestResultSchema
>;

export const WorkerAgentHelperRequestErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_AGENT_HELPER_REQUEST_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.helper.request': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 8,
      placement: 'target-selectable',
      idempotency: 'none',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: WorkerAgentHelperRequestParamsSchema,
      result: WorkerAgentHelperRequestResultSchema,
      error: WorkerAgentHelperRequestErrorSchema,
    }),
  });
