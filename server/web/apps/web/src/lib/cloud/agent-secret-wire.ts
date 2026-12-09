/**
 * Agentic Core's agent secret routes (canopy `plans/agent-secret-requests`
 * CONTRACTS.md section 6, agentic-core #592): a person's submission for a
 * `SECRET_REQUEST` interaction, and a session's secret list. The submit body
 * holds values; nothing here parses, logs or returns one.
 */
import { z } from 'zod';
import { AGENT_SECRET_NAME_PATTERN } from '@canopy/protocol/agent-secrets';

const secretNameSchema = z.string().regex(AGENT_SECRET_NAME_PATTERN);
const secretStateSchema = z.enum(['provided', 'skipped', 'unavailable']);

/** `POST .../interactions/:interactionId/secrets` body. Holds values. */
export interface CoreSecretSubmission {
  readonly submissionId: string;
  readonly action: 'provide' | 'decline';
  readonly values?: Readonly<Record<string, string>>;
  /** The signed-in person answering, from the trusted session. */
  readonly answeredByPerson: { readonly userId: string };
}

const submitResultSchema = z.object({
  interactionId: z.string().min(1),
  status: z.enum(['SUBMITTED', 'REJECTED']),
  secrets: z.array(
    z.object({ name: secretNameSchema, state: secretStateSchema }),
  ),
});

export type CoreSecretSubmitResult = z.infer<typeof submitResultSchema>;

export function parseCoreSecretSubmitResult(
  body: unknown,
): CoreSecretSubmitResult | undefined {
  const parsed = submitResultSchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

const listItemSchema = z.object({
  name: secretNameSchema,
  createdAt: z.iso.datetime({ offset: true }),
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  expiresAt: z.iso.datetime({ offset: true }),
});

export type CoreSessionSecret = z.infer<typeof listItemSchema>;

export function parseCoreSessionSecrets(
  body: unknown,
): CoreSessionSecret[] | undefined {
  const parsed = z.array(listItemSchema).safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/** Core's 422 code for a submission it refused; `metadata` is `{ field, reason }`. */
export const SECRET_REQUEST_INVALID = 'SECRET_REQUEST_INVALID';
/** Core's 404 code for a revoke of a name the session never held. */
export const SECRET_NOT_FOUND = 'SECRET_NOT_FOUND';

const invalidMetadataSchema = z.object({
  field: z.string().max(256),
  reason: z.string().max(256),
});

/**
 * The field and reason of Core's `SECRET_REQUEST_INVALID`, read from its
 * error body's `metadata`. Neither ever quotes a value.
 */
export function secretRequestInvalidDetails(
  metadata: unknown,
): { readonly field: string; readonly reason: string } | undefined {
  const parsed = invalidMetadataSchema.safeParse(metadata);
  return parsed.success
    ? { field: parsed.data.field, reason: parsed.data.reason }
    : undefined;
}

/**
 * The header a client sends with a chat send (and over the web core, with
 * each call) to say it can answer secret requests: `secret_requests` in
 * `x-agent-conversation-capabilities`, the header Agentic Core reads. The
 * server forwards it only for a signed-in sender
 * (`senderAnswersSecretRequests`).
 */
export const AGENT_CONVERSATION_CAPABILITIES_HEADER =
  'x-agent-conversation-capabilities';
export const SECRET_REQUESTS_CAPABILITY = 'secret_requests';

/** Whether a client's request announced `secret_requests`. */
export function announcesSecretRequests(headers: Headers): boolean {
  return (headers.get(AGENT_CONVERSATION_CAPABILITIES_HEADER) ?? '')
    .split(',')
    .some((token) => token.trim() === SECRET_REQUESTS_CAPABILITY);
}
