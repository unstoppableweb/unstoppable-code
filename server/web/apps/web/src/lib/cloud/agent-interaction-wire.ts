/**
 * Agentic Core's agent session interactions (REG-3105), and what the cloud
 * chat routes expose of them (CAN-4162). A question or tool approval the agent
 * raised waits as a `PENDING` interaction until the first answer, a timeout or
 * a cancellation settles it; Core rejects every later answer with 409.
 * Browser-safe: the chat client imports the presented types and answer schema.
 */
import { z } from 'zod';
import type { ApprovalRequestDetails } from '@canopy/protocol/approvals';
import { AGENT_SECRET_NAME_PATTERN } from '@canopy/protocol/agent-secrets';
import type { RemoteControlAskUserQuestion } from '@canopy/protocol/remote-control/shell';

const coreInteractionSchema = z.object({
  id: z.string().min(1),
  // SECRET_REQUEST: an agent's RequestSecrets call (agent secret requests).
  type: z.enum(['USER_INPUT', 'APPROVAL_REQUEST', 'SECRET_REQUEST']),
  status: z.enum([
    'PENDING',
    'SUBMITTED',
    'APPROVED',
    'REJECTED',
    'EXPIRED',
    'CANCELLED',
  ]),
  runnerInteractionKey: z.string(),
  toolCallId: z.string().nullable(),
  toolName: z.string().nullable(),
  requestPayload: z.unknown(),
  // Set once it outlived its turn's held wait (REG-3134); old Core omits it.
  deferredAt: z.string().nullable().optional(),
  createdAt: z.string(),
});

export type CoreAgentSessionInteraction = z.infer<typeof coreInteractionSchema>;

export function parseCoreAgentSessionInteractions(
  body: unknown,
): CoreAgentSessionInteraction[] | undefined {
  const parsed = z.array(coreInteractionSchema).safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/** Core's code for an answer to an interaction that is no longer pending. */
export const INTERACTION_ALREADY_RESOLVED = 'INTERACTION_ALREADY_RESOLVED';

/** One secret a `RequestSecrets` call asks for: metadata only. */
export interface CloudSecretRequestItem {
  readonly name: string;
  readonly label?: string;
  readonly description?: string;
  readonly kind?: 'password' | 'token' | 'multiline';
  /** Defaults to true. */
  readonly required?: boolean;
  readonly hint?: { readonly prefix?: string; readonly minLength?: number };
}

const secretRequestPayloadSchema = z.object({
  toolName: z.literal('RequestSecrets'),
  reason: z.string().min(1).max(300),
  secrets: z
    .array(
      z.object({
        name: z.string().regex(AGENT_SECRET_NAME_PATTERN),
        label: z.string().min(1).max(80).optional(),
        description: z.string().min(1).max(200).optional(),
        kind: z.enum(['password', 'token', 'multiline']).optional(),
        required: z.boolean().optional(),
        hint: z
          .object({
            prefix: z.string().min(1).max(32).optional(),
            minLength: z.number().int().min(1).max(4096).optional(),
          })
          .optional(),
      }),
    )
    .min(1)
    .max(10),
});

/**
 * A `SECRET_REQUEST` interaction's request: the agent's reason and the
 * secrets it asks for. Core keeps only these fields and never a value.
 */
export function parseSecretRequestPayload(
  payload: unknown,
):
  | { readonly reason: string; readonly secrets: CloudSecretRequestItem[] }
  | undefined {
  const parsed = secretRequestPayloadSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  return {
    reason: parsed.data.reason,
    secrets: parsed.data.secrets.map((secret) => ({
      name: secret.name,
      ...(secret.label === undefined ? {} : { label: secret.label }),
      ...(secret.description === undefined
        ? {}
        : { description: secret.description }),
      ...(secret.kind === undefined ? {} : { kind: secret.kind }),
      ...(secret.required === undefined ? {} : { required: secret.required }),
      ...(secret.hint === undefined
        ? {}
        : {
            hint: {
              ...(secret.hint.prefix === undefined
                ? {}
                : { prefix: secret.hint.prefix }),
              ...(secret.hint.minLength === undefined
                ? {}
                : { minLength: secret.hint.minLength }),
            },
          }),
    })),
  };
}

/**
 * What the form of a cloud secret request shows, in the shape desktop's
 * `McpSecretRequest` has: the agent is named generically (a cloud session
 * names no provider) and the footer says the values go to the cloud.
 */
export interface CloudSecretRequestForm {
  readonly reason: string;
  readonly agentName: string;
  readonly accessMode: 'cloud';
  readonly storage: 'encrypted';
  readonly secrets: readonly CloudSecretRequestItem[];
}

/** The agent name the cloud form shows. */
export const CLOUD_SECRET_REQUEST_AGENT_NAME = 'Agent';

/**
 * The question text a pending secret request carries for a client that
 * predates secret requests: it shows as a question it can't answer, so it
 * says to update instead.
 */
export const CLOUD_SECRET_REQUEST_UPDATE_TEXT =
  'The agent is asking for secrets. Update to respond.';

/**
 * A pending secret request as a pending question record (the snapshot's
 * `pendingQuestions`, `pending_question.upserted`): one question whose
 * `secretRequest` holds the form, as desktop's local requests carry it. A
 * client that knows secret requests shows the form; an older one shows the
 * question text, which asks it to update.
 */
export function secretRequestAsQuestions(
  request: Pick<
    Extract<CloudChatInteraction, { kind: 'secret_request' }>,
    'reason' | 'secrets'
  >,
): Array<
  RemoteControlAskUserQuestion & {
    readonly secretRequest: CloudSecretRequestForm;
  }
> {
  return [
    {
      id: 'secrets',
      header: 'Secrets',
      question: CLOUD_SECRET_REQUEST_UPDATE_TEXT,
      options: [],
      secretRequest: {
        reason: request.reason,
        agentName: CLOUD_SECRET_REQUEST_AGENT_NAME,
        accessMode: 'cloud',
        storage: 'encrypted',
        secrets: request.secrets,
      },
    },
  ];
}

/**
 * The secret request a pending question record carries, as
 * {@link secretRequestAsQuestions} wrote it; undefined for a question.
 */
export function secretRequestOfQuestions(
  questions: readonly unknown[],
):
  | { readonly reason: string; readonly secrets: CloudSecretRequestItem[] }
  | undefined {
  if (questions.length !== 1) return undefined;
  const [question] = questions;
  if (typeof question !== 'object' || question === null) return undefined;
  const form: unknown = Reflect.get(question, 'secretRequest');
  if (typeof form !== 'object' || form === null) return undefined;
  return parseSecretRequestPayload({
    toolName: 'RequestSecrets',
    reason: Reflect.get(form, 'reason'),
    secrets: Reflect.get(form, 'secrets'),
  });
}

/** A pending interaction as the cloud chat presents it. */
export type CloudChatInteraction = {
  /** When Core deferred it past its turn, so an answer resumes the chat. */
  readonly deferredAt?: string | null;
} & (
  | {
      /** An agent's RequestSecrets call: answered only by a secret submission. */
      readonly kind: 'secret_request';
      readonly id: string;
      readonly toolCallId: string | null;
      readonly reason: string;
      readonly secrets: readonly CloudSecretRequestItem[];
    }
  | {
      readonly kind: 'question';
      readonly id: string;
      readonly toolCallId: string | null;
      readonly questions: readonly RemoteControlAskUserQuestion[];
    }
  | {
      readonly kind: 'approval';
      readonly id: string;
      readonly toolCallId: string | null;
      readonly toolName: string;
      /** The card's title, such as "Agent wants to use Bash". */
      readonly title: string;
      /** The command, file change, or input the tool call would run with. */
      readonly details: ApprovalRequestDetails;
      /** Whether a denial's reason and stop reach the agent (harness turns only). */
      readonly explainable: boolean;
    }
);

export interface CloudChatInteractionList {
  readonly interactions: readonly CloudChatInteraction[];
  /** Whether this caller may answer questions: whoever may send in the chat. */
  readonly canAnswerQuestions: boolean;
  /** Whether this caller may decide approvals: a signed-in owner or `PROMPT` member. */
  readonly canApprove: boolean;
}

const MAX_TEXT = 16_384;

/** The longest reason a person may give for denying a tool call. */
export const MAX_DENIAL_REASON = 2_000;

/**
 * The answer body. The browser states its intent only; the server builds
 * Core's payload from the stored request, so a client never sends one.
 */
export const cloudInteractionAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('answer'),
    answers: z
      .array(
        z.strictObject({
          questionId: z.string().min(1).max(512),
          question: z.string().max(MAX_TEXT),
          selectedOptions: z.array(z.string().max(MAX_TEXT)).max(64),
          freeformText: z.string().max(MAX_TEXT).optional(),
        }),
      )
      .min(1)
      .max(64),
  }),
  z.strictObject({ kind: z.literal('dismiss') }),
  z.strictObject({
    kind: z.literal('approval'),
    approved: z.boolean(),
    /** Only with a denial; the server passes it to the agent. */
    reason: z.string().max(MAX_DENIAL_REASON).optional(),
    /** Only with a denial: also ends the turn ("Deny and stop", REG-3132). */
    interrupt: z.literal(true).optional(),
  }),
]);

export type CloudInteractionAnswer = z.infer<
  typeof cloudInteractionAnswerSchema
>;
