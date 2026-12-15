import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isE2eBuild } from '../../lib/e2e-gate';
import { consolidateMemoryInDaemon } from '../../lib/daemon-memory-consolidation-run-route';
import { requestChatLearning } from './transcript-learning-request';

const requestSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('user') }).strict(),
  z
    .object({
      scope: z.literal('workspace'),
      workspaceId: z.string().trim().min(1),
    })
    .strict(),
]);

/** Main-process evaluation only; no renderer, IPC, Portal or production route. */
export async function runChatLearningPassForE2e(input: unknown): Promise<void> {
  if (!isE2eBuild()) throw new Error('Test-only memory pass unavailable');
  const target = requestSchema.parse(input);
  // CAN-9910 O6: one learning pass, then one manual daemon run (test only).
  await requestChatLearning(target);
  await consolidateMemoryInDaemon(
    target,
    { idempotencyKey: randomUUID() },
    () => Promise.reject(new Error('Test-only memory pass needs core-daemon')),
    true,
  );
}
