import { z } from 'zod';
import { CanopyErrorKindSchema } from '../canopy-core/errors';

/** Machine advice only: never carry operation diagnostics or refresh resources. */
export const RemoteOperationFailureSchema = z.object({
  status: CanopyErrorKindSchema,
  retry: z.object({
    kind: z.enum([
      'never',
      'same_request',
      'same_idempotency_key',
      'after_refresh',
    ]),
    delayMs: z.number().int().nonnegative().max(86_400_000).optional(),
  }),
});

/**
 * The refresh resource a controlling desktop names for after_refresh advice
 * from a paired computer (CAN-8569 part 3b-1). The session never carries the
 * host's own resource, so a refresh means rereading what this window shows
 * from that computer. Advice from this computer keeps its own resource.
 */
export const PAIRED_SESSION_REFRESH_RESOURCE = 'remote-control.paired-session';

export type RemoteOperationFailure = z.output<
  typeof RemoteOperationFailureSchema
>;

/** Untrusted thrown values may have accessors; invalid advice is omitted. */
export function readRemoteOperationFailure(
  error: unknown,
): RemoteOperationFailure | undefined {
  try {
    if (typeof error !== 'object' || error === null) return undefined;
    const parsed = RemoteOperationFailureSchema.safeParse(
      Reflect.get(error, 'operationFailure'),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
