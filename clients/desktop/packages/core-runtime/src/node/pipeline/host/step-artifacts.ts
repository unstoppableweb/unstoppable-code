import { createHash } from 'node:crypto';
import * as path from 'node:path';

export const REPLY_READ_MARGIN_MINUTES = 2;

export function hostArtifactsDir(
  executionsDir: string,
  executionId: string,
  idempotencyKey: string,
): string {
  const digest = createHash('sha256').update(idempotencyKey).digest('hex');
  return path.join(executionsDir, executionId, 'host', digest);
}
