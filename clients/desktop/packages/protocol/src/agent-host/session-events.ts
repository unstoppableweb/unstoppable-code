import { z } from 'zod';
import {
  WorkerAgentSessionEventSchema,
  type WorkerAgentSessionEvent,
  type SessionEventScope,
} from '../canopy-core/worker/agent-session-events';

export const SessionEventPostSchema = z
  .strictObject({
    kind: z.literal('session.event'),
    turnRunId: z.string().min(1).max(512),
    event: WorkerAgentSessionEventSchema,
  })
  .refine(
    (post) => new TextEncoder().encode(JSON.stringify(post)).length <= 512,
  );
export type SessionEventPost = z.output<typeof SessionEventPostSchema>;

export function matchesTurn(
  scope: SessionEventScope,
  turnId: string,
  event: WorkerAgentSessionEvent,
): boolean {
  if (event.kind === 'transientRetry' && event.turnId !== turnId) return false;
  const s = event.scope;
  return (
    !s ||
    (s.workspaceId === scope.workspaceId &&
      s.worktreeId === scope.worktreeId &&
      s.chatId === scope.chatId &&
      s.turnRunId === scope.turnRunId)
  );
}

/** No provider payload, error string or unbound display data leaves the host. */
export function createSessionEventProducer(
  scope: SessionEventScope,
  turnId: string,
  post: (value: SessionEventPost) => void,
) {
  return (event: WorkerAgentSessionEvent): boolean => {
    const parsed = SessionEventPostSchema.safeParse({
      kind: 'session.event',
      turnRunId: scope.turnRunId,
      event,
    });
    if (!parsed.success || !matchesTurn(scope, turnId, parsed.data.event))
      return false;
    post(parsed.data);
    return true;
  };
}
