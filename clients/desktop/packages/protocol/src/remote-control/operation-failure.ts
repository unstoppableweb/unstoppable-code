import { z } from 'zod';
import { CanopyErrorKindSchema } from '../canopy-core/errors';

export const RemoteOperationFailureSchema = z.object({
  status: CanopyErrorKindSchema,
  code: z
    .enum([
      'core.workspace.localRepository.notGitRepository',
      'core.workspace.localRepository.checkFailed',
    ])
    .optional()
    .catch(undefined),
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

export const PAIRED_SESSION_REFRESH_RESOURCE = 'remote-control.paired-session';

export type RemoteOperationFailure = z.output<
  typeof RemoteOperationFailureSchema
>;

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
