import { createHash } from 'node:crypto';
import type {
  WorkerAgentHelperRunResult,
  WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type { StructuredHelperUsage } from '@canopy/core-runtime/node/agent/helpers';

/*
 * What a `worker.agent.helper.run` result carries about a helper's output:
 * bounded usage counts and a digest of the value. The value itself, and the
 * prompt that produced it, never reach the operation record.
 */

const USAGE_COUNTS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'reasoningOutputTokens',
  'messageCount',
  'assistantMessageCount',
] as const;

export function toWireHelperUsage(
  usage: StructuredHelperUsage | undefined,
): WorkerAgentHelperUsage {
  const wire: WorkerAgentHelperUsage = {};
  for (const field of USAGE_COUNTS) {
    const value = usage?.[field];
    if (
      value !== undefined &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= Number.MAX_SAFE_INTEGER
    )
      wire[field] = Math.trunc(value);
  }
  const cost = usage?.totalCostUsd;
  if (
    cost !== undefined &&
    Number.isFinite(cost) &&
    cost >= 0 &&
    cost <= 1_000_000
  )
    wire.totalCostUsd = cost;
  return wire;
}

export function digestHelperResult(
  value: unknown,
): Extract<WorkerAgentHelperRunResult, { status: 'succeeded' }>['result'] {
  const text = stableStringify(value);
  return {
    present: value !== null && value !== undefined,
    sha256:
      text === undefined
        ? null
        : `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
    bytes: text === undefined ? null : Buffer.byteLength(text, 'utf8'),
  };
}
