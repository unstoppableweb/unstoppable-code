import { z } from 'zod';
import type { ApprovalRequestDetails } from '@canopy/protocol/approvals';
import { AGENT_SECRET_NAME_PATTERN } from '@canopy/protocol/agent-secrets';
import type { RemoteControlAskUserQuestion } from '@canopy/protocol/remote-control/shell';

const coreInteractionSchema = z.object({
  id: z.string().min(1),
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

export const INTERACTION_ALREADY_RESOLVED = 'INTERACTION_ALREADY_RESOLVED';

export interface CloudSecretRequestItem {
  readonly name: string;
  readonly label?: string;
  readonly description?: string;
  readonly kind?: 'password' | 'token' | 'multiline';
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

export interface CloudSecretRequestForm {
  readonly reason: string;
  readonly agentName: string;
  readonly accessMode: 'cloud';
  readonly storage: 'encrypted';
  readonly secrets: readonly CloudSecretRequestItem[];
}

export const CLOUD_SECRET_REQUEST_AGENT_NAME = 'Agent';

export const CLOUD_SECRET_REQUEST_UPDATE_TEXT =
  'The agent is asking for secrets. Update to respond.';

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

export type CloudChatInteraction = {
  readonly deferredAt?: string | null;
} & (
  | {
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
      readonly title: string;
      readonly details: ApprovalRequestDetails;
      readonly explainable: boolean;
    }
);

export interface CloudChatInteractionList {
  readonly interactions: readonly CloudChatInteraction[];
  readonly canAnswerQuestions: boolean;
  readonly canApprove: boolean;
}

const MAX_TEXT = 16_384;

export const MAX_DENIAL_REASON = 2_000;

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
    reason: z.string().max(MAX_DENIAL_REASON).optional(),
    interrupt: z.literal(true).optional(),
  }),
]);

export type CloudInteractionAnswer = z.infer<
  typeof cloudInteractionAnswerSchema
>;
