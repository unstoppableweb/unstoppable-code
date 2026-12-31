import { z } from 'zod';
import { AGENT_SECRET_NAME_PATTERN } from '@canopy/protocol/agent-secrets';

const secretNameSchema = z.string().regex(AGENT_SECRET_NAME_PATTERN);
const secretStateSchema = z.enum(['provided', 'skipped', 'unavailable']);

export interface CoreSecretSubmission {
  readonly submissionId: string;
  readonly action: 'provide' | 'decline';
  readonly values?: Readonly<Record<string, string>>;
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

export const SECRET_REQUEST_INVALID = 'SECRET_REQUEST_INVALID';
export const SECRET_NOT_FOUND = 'SECRET_NOT_FOUND';

const invalidMetadataSchema = z.object({
  field: z.string().max(256),
  reason: z.string().max(256),
});

export function secretRequestInvalidDetails(
  metadata: unknown,
): { readonly field: string; readonly reason: string } | undefined {
  const parsed = invalidMetadataSchema.safeParse(metadata);
  return parsed.success
    ? { field: parsed.data.field, reason: parsed.data.reason }
    : undefined;
}

export const AGENT_CONVERSATION_CAPABILITIES_HEADER =
  'x-agent-conversation-capabilities';
export const SECRET_REQUESTS_CAPABILITY = 'secret_requests';

export function announcesSecretRequests(headers: Headers): boolean {
  return (headers.get(AGENT_CONVERSATION_CAPABILITIES_HEADER) ?? '')
    .split(',')
    .some((token) => token.trim() === SECRET_REQUESTS_CAPABILITY);
}
