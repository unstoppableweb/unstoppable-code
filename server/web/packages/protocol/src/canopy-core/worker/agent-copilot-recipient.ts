import { z } from 'zod';
import { boundedRecord } from '../bounded-record';
import {
  COPILOT_RECIPIENT_LIMITS,
  CopilotRecipientAudienceSchema,
  CopilotRecipientPurposeSchema,
  CopilotRecipientRefusalSchema,
  CopilotSdkErrorTypeSchema,
} from '../../copilot-recipient';
import type { CORE_VAULT_COPILOT_CONNECTION_GRANT } from '../core/vault/copilot-connection';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorKindSchema,
  CanopyErrorReferenceIdSchema,
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../errors';

export const CORE_AGENT_COPILOT_RECIPIENT_CHANNELS_MAX =
  COPILOT_RECIPIENT_LIMITS.handles;
export const CORE_AGENT_COPILOT_RECIPIENT_POLICIES_MAX = 64;

export const CORE_AGENT_COPILOT_RECIPIENT_ERROR_CODE =
  'core.agent.copilotRecipientUnavailable' as const;

export const CORE_AGENT_COPILOT_RECIPIENT_ENCODED_MAX =
  Math.ceil(COPILOT_RECIPIENT_LIMITS.frameBytes / 3) * 4;
const encoded = z
  .string()
  .min(1)
  .max(CORE_AGENT_COPILOT_RECIPIENT_ENCODED_MAX)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/)
  .describe(
    'Base64 of the UTF-8 local frame JSON; decodes to at most 262144 bytes.',
  );

const channelId = z.uuid();
const key = z.uuid();
const path = z.string().min(1).max(4096);
const name = z.string().min(1).max(256);
const POLICY_JSON_BYTES = 262_144;

export const CopilotPolicyProjectionSchema = z.strictObject({
  workingDirectory: path,
  configDirectory: path,
  systemPrompt: z.string().max(1_048_576).optional(),
  mcpServers: boundedRecord(
    z.record(name, canopyJsonValueSchemaWithin(POLICY_JSON_BYTES)),
    256,
  ).optional(),
  skillDirectories: z.array(path).max(256).optional(),
  secretValues: z
    .array(z.string().min(1).max(65_536))
    .max(1024)
    .optional()
    .meta({ writeOnly: true })
    .describe('Values the driver redacts; never echoed, logged or returned.'),
  timeoutMs: z.int().positive().max(86_400_000).optional(),
  tools: z
    .array(
      z.strictObject({
        name,
        description: z.string().max(65_536).optional(),
        parameters: canopyJsonValueSchemaWithin(POLICY_JSON_BYTES).optional(),
        overridesBuiltInTool: z.boolean().optional(),
        skipPermission: z.boolean().optional(),
        defer: z.enum(['auto', 'never']).optional(),
      }),
    )
    .max(512)
    .optional(),
});
export type CopilotPolicyProjection = z.output<
  typeof CopilotPolicyProjectionSchema
>;

export const CopilotLaunchProjectionSchema = z.strictObject({
  owner: z.strictObject({
    kind: z.enum(['turn', 'subagent', 'helper', 'pipeline', 'discovery']),
    id: name,
  }),
  cwd: path.optional(),
  workspaceId: z.string().min(1).max(512).optional(),
  executionKind: z.enum(['agent', 'pipeline']).optional(),
  restrictedEnvironment: z.boolean().optional(),
  environment: boundedRecord(
    z.record(z.string().min(1).max(4096), z.string().max(131_072)),
    4096,
  )
    .optional()
    .meta({ writeOnly: true })
    .describe("Main's launch environment; never echoed, logged or returned."),
});
export type CopilotLaunchProjection = z.output<
  typeof CopilotLaunchProjectionSchema
>;

export const CoreAgentCopilotRecipientOpenedSchema = z.discriminatedUnion(
  'kind',
  [
    z.object({
      kind: z.literal('opened'),
      handle: name,
      generation: z.int().nonnegative(),
    }),
    z.object({
      kind: z.literal('refused'),
      reason: CopilotRecipientRefusalSchema,
      errorType: CopilotSdkErrorTypeSchema.optional(),
    }),
  ],
);

export const CoreAgentCopilotRecipientFrameItemSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('frame'),
      channelId,
      seq: z.int().positive(),
      encoded,
    }),
    z.strictObject({
      kind: z.literal('received'),
      channelId,
      token: z.uuid(),
      ok: z.boolean(),
    }),
    z.strictObject({ kind: z.literal('closed'), channelId }),
  ],
);
export type CoreAgentCopilotRecipientFrameItem = z.output<
  typeof CoreAgentCopilotRecipientFrameItemSchema
>;

const error = z.strictObject({
  kind: CanopyErrorKindSchema,
  message: z.string().min(1).max(4096),
  code: z.literal(CORE_AGENT_COPILOT_RECIPIENT_ERROR_CODE).optional(),
  referenceId: CanopyErrorReferenceIdSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
const grant =
  'core.vault.copilotConnection' satisfies typeof CORE_VAULT_COPILOT_CONNECTION_GRANT;
const common = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  requiredGrants: [grant],
  error,
} as const;
const deadlineAt = z.iso.datetime({ offset: true }).max(64).optional();
const _meta = z.strictObject({ deadlineAt }).optional();
const none = z.strictObject({});

export const CORE_AGENT_COPILOT_RECIPIENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.copilotRecipient.policy.project': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        policy: CopilotPolicyProjectionSchema.optional(),
        launch: CopilotLaunchProjectionSchema,
      }),
      result: z.object({ policyKey: key }),
    }),
    'core.agent.copilotRecipient.policy.release': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ policyKey: key }),
      result: none,
    }),
    'core.agent.copilotRecipient.open': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        channelId,
        purpose: CopilotRecipientPurposeSchema,
        audience: CopilotRecipientAudienceSchema,
        policyKey: key.optional(),
      }),
      result: z.object({ opened: CoreAgentCopilotRecipientOpenedSchema }),
    }),
    'core.agent.copilotRecipient.receive': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({ channelId, token: z.uuid(), encoded }),
      result: none,
    }),
    'core.agent.copilotRecipient.ack': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        channelId,
        seq: z.int().positive(),
        ok: z.boolean(),
      }),
      result: none,
    }),
    'core.agent.copilotRecipient.disconnect': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ channelId }),
      result: none,
    }),
  });

export const CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.agent.copilotRecipient.frames': defineCanopyStream({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ cursor: z.null().optional(), _meta }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item: CoreAgentCopilotRecipientFrameItemSchema,
      end: CanopyStreamEndSchema.extend({ error: error.nullable() }),
    }),
  });
