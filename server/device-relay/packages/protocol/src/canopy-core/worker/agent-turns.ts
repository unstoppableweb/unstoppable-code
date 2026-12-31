import {
  subagentRunParamsSchema,
  WorkerAgentSubagentOutputSchema,
} from './agent-subagent-dispatch';
import { z } from 'zod';
import { CODEX_SPEEDS } from '../../automations';
import { CHAT_STEER_BLOCKED_REASONS } from '../../remote-control/shell/input-delivery';
import {
  AGENT_DELEGATION_INPUT_LIMITS,
  AGENT_DELEGATION_LINEAGE_DEPTH_LIMIT,
} from '../../delegation/limits';
import { CHAT_THINKING_LEVELS, THINKING_LEVELS } from '../../thinking';
import { CanopyQueryRequestMetadataSchema } from '../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { WORKER_AGENT_GRANTS } from './agent-helpers';
import { WorkerCodeGraphJsonValueSchema } from './code-graph-reads';

export const WORKER_AGENT_RUN_ERROR_CODES = [
  'worker.agent.runLaunchUnavailable',
  'worker.agent.idempotencyKeyReused',
] as const;
export const WORKER_AGENT_TURN_RUN_ERROR_CODES = [
  ...WORKER_AGENT_RUN_ERROR_CODES,
  'worker.agent.launchCapabilityUnavailable',
] as const;
export const WORKER_AGENT_TURN_FAILED_CODE = 'worker.agent.turnFailed';
export const WORKER_AGENT_TURN_SESSION_MISSING = 'session_missing';
export const WORKER_AGENT_TURN_HISTORY_UNAVAILABLE = 'history_unavailable';
export const WORKER_AGENT_TURN_FAILED_MESSAGE =
  'The chat turn ended with an error.';
export const WORKER_AGENT_SUBAGENT_FAILED_CODE = 'worker.agent.subagentFailed';
export const WORKER_AGENT_SUBAGENT_FAILED_MESSAGE =
  'The subagent run ended with an error.';
export const WORKER_AGENT_TURN_PAYLOAD_FORMAT = 'canopy.chat-event.v1';
export const WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES = 1_048_576;
export const WORKER_AGENT_TURN_OUTCOMES = [
  'completed',
  'failed',
  'cancelled',
] as const;
export type WorkerAgentTurnOutcome =
  (typeof WORKER_AGENT_TURN_OUTCOMES)[number];
export const WORKER_AGENT_TURN_WAIT_KINDS = [
  'approval',
  'question',
  'deferred_tools',
  'plan_review',
] as const;
export type WorkerAgentTurnWaitKind =
  (typeof WORKER_AGENT_TURN_WAIT_KINDS)[number];
export const WORKER_AGENT_TURN_WAIT_RESOLUTIONS = [
  'answered',
  'cancelled',
  'expired',
] as const;
export type WorkerAgentTurnWaitResolution =
  (typeof WORKER_AGENT_TURN_WAIT_RESOLUTIONS)[number];
export const WORKER_AGENT_TURN_QUESTION_LIMITS = Object.freeze({
  questions: 20,
  bytes: 65_536,
});

const id = z.string().min(1).max(512);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const utf8 = new TextEncoder();

export const WorkerAgentTurnScopeSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  chatId: id,
});
export type WorkerAgentTurnScope = z.output<typeof WorkerAgentTurnScopeSchema>;

export const WORKER_AGENT_TURN_LAUNCH_FORMAT = 'canopy.agent-turn-launch.v1';
export const WORKER_AGENT_HARNESSES = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
] as const;
export type WorkerAgentHarness = (typeof WORKER_AGENT_HARNESSES)[number];
export const WORKER_AGENT_TURN_SURFACES = [
  'worktree',
  'cowork',
  'standalone',
  'app_advisor',
  'pipeline_editor',
  'hook',
] as const;
export const WORKER_AGENT_APPROVAL_MODES = [
  'ask',
  'auto',
  'full-access',
] as const;
export const WORKER_AGENT_ROUTE_KINDS = [
  'ai_credits',
  'account_proxy',
  'organization_gateway',
] as const;
export const WORKER_AGENT_TURN_ROUTING_ROUTES = [
  'native_subscription',
  'ai_credits',
  'account_proxy',
  'model_gateway',
] as const;
export type WorkerAgentTurnRoutingRoute =
  (typeof WORKER_AGENT_TURN_ROUTING_ROUTES)[number];
export const WORKER_AGENT_DELEGATION_SURFACES = [
  'worktree-chat',
  'cowork-chat',
  'app-advisor-chat',
] as const;
export const WORKER_AGENT_DELEGATION_MODES = [
  'off',
  'explicit-only',
  'proactive',
] as const;
export const WORKER_AGENT_CONTEXT_WINDOW_PRESETS = [
  'model-default',
  'standard-pricing',
  'maximum',
] as const;
export const WORKER_AGENT_TURN_LAUNCH_LIMITS = Object.freeze({
  promptBlocks: 64,
  promptTextChars: 1_000_000,
  instructionChars: 1_000_000,
  forkToolResults: 256,
  forkToolResultChars: 1_000_000,
  routes: 4,
});

const executionContext = z
  .string()
  .regex(
    /^(personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );
const instruction = z
  .string()
  .max(WORKER_AGENT_TURN_LAUNCH_LIMITS.instructionChars)
  .nullable();
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const WorkerAgentTurnPromptBlockSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('text'),
    text: z.string().max(WORKER_AGENT_TURN_LAUNCH_LIMITS.promptTextChars),
  }),
  z.strictObject({
    type: z.literal('attachment'),
    attachmentId: id,
    name: z.string().min(1).max(512),
    mimeType: z.string().min(1).max(128),
  }),
]);

export const WorkerAgentTurnLaunchSchema = z.strictObject({
  format: z.literal(WORKER_AGENT_TURN_LAUNCH_FORMAT),
  cwdRootId: id,
  repoId: id.nullable(),
  surface: z.enum(WORKER_AGENT_TURN_SURFACES),
  executionHarness: z.enum(WORKER_AGENT_HARNESSES).nullable(),
  model: z.strictObject({
    selectedModelId: z.string().min(1).max(256).nullable(),
    thinkingLevel: z.enum(CHAT_THINKING_LEVELS).nullable(),
    speed: z.enum(CODEX_SPEEDS).nullable(),
    contextWindow: z
      .union([z.enum(WORKER_AGENT_CONTEXT_WINDOW_PRESETS), positive])
      .nullable(),
    quick: z
      .strictObject({
        model: z.string().min(1).max(256).nullable(),
        thinkingLevel: z.enum(THINKING_LEVELS),
        fast: z.boolean(),
      })
      .optional(),
  }),
  mode: z.strictObject({
    planMode: z.boolean().nullable(),
    codexProposalMode: z.enum(['optional', 'required']).nullable(),
  }),
  approval: z.strictObject({
    mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
    policyRevision: count,
    admissionId: id,
  }),
  session: z.strictObject({
    providerSessionId: z.string().min(1).max(512).nullable(),
    reconstructionSeedId: id.nullable(),
    fork: z
      .strictObject({
        forkSession: z.boolean().nullable(),
        resumeAt: z.string().min(1).max(512).nullable(),
        startsFresh: z.boolean().nullable(),
        toolResults: z
          .array(
            z.strictObject({
              toolUseId: id,
              content: z
                .string()
                .max(WORKER_AGENT_TURN_LAUNCH_LIMITS.forkToolResultChars),
            }),
          )
          .max(WORKER_AGENT_TURN_LAUNCH_LIMITS.forkToolResults)
          .nullable(),
      })
      .nullable(),
  }),
  instructions: z.strictObject({
    systemPromptAppend: instruction,
    globalInstructionsBlock: instruction,
    globalInstructionsSnapshot: instruction,
  }),
  capabilities: z.strictObject({
    applyGlobalPluginDefaults: z.boolean().nullable(),
    deferredToolsAllowed: z.boolean().nullable(),
    codeGraphToolsAdvertised: z.boolean().nullable(),
    rtkEnabled: z.boolean().nullable(),
  }),
  delegation: z
    .strictObject({
      surface: z.enum(WORKER_AGENT_DELEGATION_SURFACES),
      mode: z.enum(WORKER_AGENT_DELEGATION_MODES).nullable(),
      maxConcurrent: positive.nullable(),
      maxDepth: positive.nullable(),
      lifetimeLimit: positive.nullable(),
    })
    .nullable(),
  claude: z
    .strictObject({
      preferencesRevision: count,
      pluginDefaultsRevision: count,
      pluginSelection: z.null(),
      modAdmissionRevision: z.null(),
      mcp: z.literal('none'),
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .optional(),
  codex: z
    .strictObject({
      appServerIdleTimeoutMinutes: positive.nullable(),
      multiAgentEnabled: z.boolean().nullable(),
      maxConcurrentSubagents: z.union([positive, z.literal('none')]).nullable(),
    })
    .nullable(),
  executionContext: executionContext.nullable(),
  routing: z
    .strictObject({
      route: z.enum(WORKER_AGENT_TURN_ROUTING_ROUTES),
      quota: z.enum(['clear', 'reached']),
      userCredential: z.boolean(),
      nativeAccountChangedAtMs: count.nullable(),
      modAdmission: z.boolean(),
      modSurface: z.boolean(),
      accountProxyConnectionId: id.optional(),
    })
    .optional(),
  billing: z.strictObject({
    routes: z
      .array(
        z.strictObject({
          kind: z.enum(WORKER_AGENT_ROUTE_KINDS),
          routeId: id,
        }),
      )
      .max(WORKER_AGENT_TURN_LAUNCH_LIMITS.routes),
    subscriptionOverride: z.boolean().nullable(),
    accountProxy: z.enum(['proxy', 'off']).nullable(),
    requiredAccountProxyConnectionId: id.nullable(),
  }),
  prompt: z.strictObject({
    messageId: id,
    blocks: z
      .array(WorkerAgentTurnPromptBlockSchema)
      .min(1)
      .max(WORKER_AGENT_TURN_LAUNCH_LIMITS.promptBlocks),
  }),
});
export type WorkerAgentTurnLaunch = z.output<
  typeof WorkerAgentTurnLaunchSchema
>;

export const WorkerAgentTurnRunParamsSchema = z.strictObject({
  turnRunId: id,
  scope: WorkerAgentTurnScopeSchema,
  turnId: id,
  eventNamespace: z.string().min(1).max(256),
  providerId: z.string().min(1).max(64),
  model: z.string().min(1).max(256).nullable(),
  materializationId: id.nullable(),
  launch: WorkerAgentTurnLaunchSchema.optional(),
  admission: z
    .strictObject({ attemptRef: id, admissionGeneration: positive })
    .optional(),
});
export type WorkerAgentTurnRunParams = z.output<
  typeof WorkerAgentTurnRunParamsSchema
>;

export const DesktopAgentTurnRunParamsSchema =
  WorkerAgentTurnRunParamsSchema.extend({
    launch: WorkerAgentTurnLaunchSchema,
    admission: WorkerAgentTurnRunParamsSchema.shape.admission.unwrap(),
  }).refine(({ turnId, launch }) => launch.prompt.messageId === turnId, {
    path: ['launch', 'prompt', 'messageId'],
    message: 'The prompt must belong to this turn.',
  });

const turnBase = { turnRunId: id, eventCount: count };
export const WorkerAgentTurnRunResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...turnBase, status: z.literal('completed') }),
  z.strictObject({
    ...turnBase,
    status: z.literal('failed'),
    error: z.strictObject({
      code: z.literal(WORKER_AGENT_TURN_FAILED_CODE),
      message: z.string().min(1).max(1_024),
      reason: z
        .enum([
          WORKER_AGENT_TURN_SESSION_MISSING,
          WORKER_AGENT_TURN_HISTORY_UNAVAILABLE,
        ])
        .optional(),
    }),
  }),
  z.strictObject({ ...turnBase, status: z.literal('cancelled') }),
]);
export type WorkerAgentTurnRunResult = z.output<
  typeof WorkerAgentTurnRunResultSchema
>;

function fitsTranscriptPayload(value: unknown): boolean {
  try {
    return (
      utf8.encode(JSON.stringify(value) ?? 'null').byteLength <=
      WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES
    );
  } catch {
    return false;
  }
}
const transcriptPayload = WorkerCodeGraphJsonValueSchema.refine(
  fitsTranscriptPayload,
  { message: 'The transcript payload is too large.' },
);

function fitsQuestion(value: unknown): boolean {
  try {
    return (
      utf8.encode(JSON.stringify(value)).byteLength <=
      WORKER_AGENT_TURN_QUESTION_LIMITS.bytes
    );
  } catch {
    return false;
  }
}
export const WorkerAgentTurnQuestionSchema = z
  .strictObject({
    questions: z
      .array(WorkerCodeGraphJsonValueSchema)
      .min(1)
      .max(WORKER_AGENT_TURN_QUESTION_LIMITS.questions),
    toolUseId: id.optional(),
  })
  .refine(fitsQuestion, { message: 'The question is too large.' });
export type WorkerAgentTurnQuestion = z.output<
  typeof WorkerAgentTurnQuestionSchema
>;
export const WorkerAgentTurnApprovalSchema = z.strictObject({
  title: z.string().min(1).max(512),
  action: z.enum(['command', 'file-write', 'network', 'tool']),
  target: z.string().min(1).max(8_192),
  toolUseId: id.optional(),
});
export type WorkerAgentTurnApproval = z.output<
  typeof WorkerAgentTurnApprovalSchema
>;

const eventBase = { turnRunId: id, sequence: count };
export const WorkerAgentTurnEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...eventBase, kind: z.literal('accepted') }),
  z.strictObject({
    ...eventBase,
    kind: z.literal('transcript'),
    format: z.literal(WORKER_AGENT_TURN_PAYLOAD_FORMAT),
    terminal: z.boolean(),
    payload: transcriptPayload,
  }),
  z
    .strictObject({
      ...eventBase,
      kind: z.literal('wait_opened'),
      waitId: id,
      waitKind: z.enum(WORKER_AGENT_TURN_WAIT_KINDS),
      question: WorkerAgentTurnQuestionSchema.optional(),
      approval: WorkerAgentTurnApprovalSchema.optional(),
    })
    .refine(
      (event) =>
        (event.question === undefined || event.waitKind === 'question') &&
        (event.approval === undefined || event.waitKind === 'approval'),
      { message: 'The wait body does not match its kind.' },
    ),
  z.strictObject({
    ...eventBase,
    kind: z.literal('wait_resolved'),
    waitId: id,
    resolution: z.enum(WORKER_AGENT_TURN_WAIT_RESOLUTIONS),
  }),
  z.strictObject({
    ...eventBase,
    kind: z.literal('terminal'),
    outcome: z.enum(WORKER_AGENT_TURN_OUTCOMES),
  }),
  z.strictObject({
    ...eventBase,
    kind: z.literal('steering'),
    provider: z.enum(['claude', 'codex']),
    generation: z.string().min(1).max(256),
    steer: z.boolean(),
    withdraw: z.boolean(),
    interrupt: z.boolean(),
    steerBlockedReason: z.enum(CHAT_STEER_BLOCKED_REASONS).optional(),
  }),
]);
export type WorkerAgentTurnEvent = z.output<typeof WorkerAgentTurnEventSchema>;
export type WorkerAgentTurnEventKind = WorkerAgentTurnEvent['kind'];

export const WORKER_AGENT_SUBAGENT_LAUNCH_FORMAT =
  'canopy.agent-subagent-launch.v1';
export const WORKER_AGENT_SUBAGENT_EXECUTION_MODES = [
  'background',
  'foreground',
] as const;
export const WORKER_AGENT_SUBAGENT_ISOLATIONS = [
  'shared_worktree',
  'worktree',
] as const;
export const WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS = Object.freeze({
  promptBlocks: 64,
  promptTextChars: AGENT_DELEGATION_INPUT_LIMITS.promptCharacters,
  descriptionChars: AGENT_DELEGATION_INPUT_LIMITS.descriptionCharacters,
  nameChars: AGENT_DELEGATION_INPUT_LIMITS.nameCharacters,
  writePaths: 64,
  writePathChars: 4_095,
  maxDepth: AGENT_DELEGATION_LINEAGE_DEPTH_LIMIT - 1,
});

const subagentText = (max: number): z.ZodString => z.string().min(1).max(max);
const artifactId = id.regex(/^[^/\\\0]+$/);
const writePath = z
  .string()
  .min(1)
  .max(WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS.writePathChars)
  .refine(
    (path) =>
      !/^(?:\/|~|[A-Za-z]:)/.test(path) &&
      !path.includes('\\') &&
      ![...path].some((char) => char <= '\u001f' || char === '\u007f') &&
      !path.split('/').includes('..'),
    { message: 'A write path must be relative to the worktree.' },
  );

export const WorkerAgentSubagentLaunchSchema = z.strictObject({
  format: z.literal(WORKER_AGENT_SUBAGENT_LAUNCH_FORMAT),
  cwdRootId: id,
  repoId: id.nullable(),
  surface: z.enum(WORKER_AGENT_DELEGATION_SURFACES),
  executionHarness: z.enum(WORKER_AGENT_HARNESSES),
  delegation: z
    .strictObject({
      delegationId: id,
      runGeneration: positive,
      launchKey: id,
      depth: z
        .number()
        .int()
        .min(0)
        .max(WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS.maxDepth),
      parentTurnId: id.nullable(),
      parentDelegationId: id.nullable(),
      parentRunGeneration: positive.nullable(),
      toolCallId: id,
    })
    .refine(
      ({ depth, parentDelegationId, parentRunGeneration }) =>
        depth === 0
          ? parentDelegationId === null && parentRunGeneration === null
          : parentDelegationId !== null && parentRunGeneration !== null,
      {
        message:
          'A delegated parent is named exactly when the lineage is nested.',
      },
    ),
  task: z.strictObject({
    description: subagentText(
      WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS.descriptionChars,
    ),
    name: subagentText(
      WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS.nameChars,
    ).nullable(),
    executionMode: z.enum(WORKER_AGENT_SUBAGENT_EXECUTION_MODES),
    contextPolicy: z.literal('task_only'),
    isolation: z.enum(WORKER_AGENT_SUBAGENT_ISOLATIONS),
    writePaths: z
      .array(writePath)
      .max(WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS.writePaths),
    allowNestedDelegation: z.boolean(),
  }),
  model: z.strictObject({
    selectedModelId: z.string().min(1).max(256),
    runtimeModelId: z.string().min(1).max(256),
    thinkingLevel: z.enum(THINKING_LEVELS).nullable(),
    fastMode: z.boolean().nullable(),
  }),
  route: z.strictObject({
    routeId: id.nullable(),
    runnerRegistrationId: id,
    runtimeKind: id,
    runtimeVersion: id,
    adapterVersion: id,
    assignmentRevision: id,
    policyRevision: id,
    capabilitySnapshotHash: id,
    capabilityGeneration: count,
  }),
  agent: z
    .strictObject({
      artifactId,
      formatVersion: z.union([z.literal(1), z.literal(2)]),
      manifestHash: id,
    })
    .nullable(),
  approval: z.strictObject({
    mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
    policyRevision: count,
    admissionId: id,
  }),
  session: z.strictObject({
    providerSessionId: z.string().min(1).max(512).nullable(),
  }),
  executionContext: executionContext.nullable(),
  billing: z.strictObject({
    routes: z
      .array(
        z.strictObject({
          kind: z.enum(WORKER_AGENT_ROUTE_KINDS),
          routeId: id,
        }),
      )
      .max(WORKER_AGENT_TURN_LAUNCH_LIMITS.routes),
  }),
  effectivePermission: z.literal('read-only'),
  prompt: z.strictObject({
    blocks: z
      .array(
        z.strictObject({
          type: z.literal('text'),
          text: subagentText(
            WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS.promptTextChars,
          ),
        }),
      )
      .min(1)
      .max(WORKER_AGENT_SUBAGENT_LAUNCH_LIMITS.promptBlocks),
  }),
});
export type WorkerAgentSubagentLaunch = z.output<
  typeof WorkerAgentSubagentLaunchSchema
>;

export const WorkerAgentSubagentRunParamsSchema = subagentRunParamsSchema(
  WorkerAgentTurnScopeSchema,
  WorkerAgentSubagentLaunchSchema,
);
export type WorkerAgentSubagentRunParams = z.output<
  typeof WorkerAgentSubagentRunParamsSchema
>;

export const WorkerAgentSubagentRunResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      subagentRunId: id,
      status: z.literal('completed'),
      output: WorkerAgentSubagentOutputSchema.optional(),
    }),
    z.strictObject({
      subagentRunId: id,
      status: z.literal('failed'),
      error: z.strictObject({
        code: z.literal(WORKER_AGENT_SUBAGENT_FAILED_CODE),
        message: z.string().min(1).max(1_024),
      }),
      output: WorkerAgentSubagentOutputSchema.optional(),
    }),
    z.strictObject({ subagentRunId: id, status: z.literal('cancelled') }),
  ],
);
export type WorkerAgentSubagentRunResult = z.output<
  typeof WorkerAgentSubagentRunResultSchema
>;

export const WorkerAgentRunErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_AGENT_TURN_RUN_ERROR_CODES).optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const WORKER_AGENT_TURN_RUN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.turn.run': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 2,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentTurnRunParamsSchema,
      result: WorkerAgentTurnRunResultSchema,
      error: WorkerAgentRunErrorSchema,
    }),
  });

export const WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.subagent.run': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentSubagentRunParamsSchema,
      result: WorkerAgentSubagentRunResultSchema,
      error: WorkerAgentRunErrorSchema.extend({
        code: z.enum(WORKER_AGENT_RUN_ERROR_CODES).optional(),
      }),
    }),
  });

export const WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    ...WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_TURN_RUN_INSTRUCTION_DEFINITIONS,
  });

export const WORKER_AGENT_TURN_EVENTS_ERROR_CODES = [
  'worker.agent.runNotFound',
  'worker.agent.eventsExpired',
] as const;

export const WorkerAgentTurnEventsParamsSchema = z.strictObject({
  turnRunId: id,
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type WorkerAgentTurnEventsParams = z.output<
  typeof WorkerAgentTurnEventsParamsSchema
>;

export const WorkerAgentTurnEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const WorkerAgentTurnEventsErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(WORKER_AGENT_TURN_EVENTS_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  },
);

export const WorkerAgentTurnEventsEndSchema = CanopyStreamEndSchema.extend({
  error: WorkerAgentTurnEventsErrorSchema.nullable(),
});

export const WORKER_AGENT_SUBAGENT_EVENT_PAYLOAD_FORMAT =
  'canopy.delegation-event.v1';

export const WorkerAgentSubagentEventsParamsSchema = z.strictObject({
  subagentRunId: id,
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type WorkerAgentSubagentEventsParams = z.output<
  typeof WorkerAgentSubagentEventsParamsSchema
>;

const subagentEventBase = { subagentRunId: id, sequence: count };
export const WorkerAgentSubagentEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...subagentEventBase,
    kind: z.literal('delegation'),
    format: z.literal(WORKER_AGENT_SUBAGENT_EVENT_PAYLOAD_FORMAT),
    payload: transcriptPayload,
  }),
  z.strictObject({
    ...subagentEventBase,
    kind: z.literal('terminal'),
    outcome: z.enum(WORKER_AGENT_TURN_OUTCOMES),
  }),
]);
export type WorkerAgentSubagentEvent = z.output<
  typeof WorkerAgentSubagentEventSchema
>;

export const WORKER_AGENT_RUN_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'worker',
  {
    'worker.agent.subagent.events': defineCanopyStream({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentSubagentEventsParamsSchema,
      openResult: WorkerAgentTurnEventsOpenResultSchema,
      item: WorkerAgentSubagentEventSchema,
      end: WorkerAgentTurnEventsEndSchema,
      error: WorkerAgentTurnEventsErrorSchema,
    }),
    'worker.agent.turn.events': defineCanopyStream({
      plane: 'worker',
      domain: 'agent',
      version: 4,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentTurnEventsParamsSchema,
      openResult: WorkerAgentTurnEventsOpenResultSchema,
      item: WorkerAgentTurnEventSchema,
      end: WorkerAgentTurnEventsEndSchema,
      error: WorkerAgentTurnEventsErrorSchema,
    }),
  },
);
