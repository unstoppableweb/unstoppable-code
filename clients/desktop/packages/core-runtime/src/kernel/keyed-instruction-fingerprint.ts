import { createHash } from 'node:crypto';
import { stableStringify } from '@canopy/protocol/plans';
import type { WorkerExecutorReplay } from '../runtime/worker-executor-receipts';

export function fingerprintKeyedInstructionParams(params: unknown): string {
  return createHash('sha256')
    .update(stableStringify(params) ?? 'null')
    .digest('base64url');
}

export function digestKeyedInstructionKey(key: string): string {
  return createHash('sha256')
    .update(key)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

export function keyedInstructionReplay(
  operations: ReadonlySet<string>,
): WorkerExecutorReplay {
  return {
    operations,
    fingerprint: fingerprintKeyedInstructionParams,
    keyDigest: digestKeyedInstructionKey,
  };
}
