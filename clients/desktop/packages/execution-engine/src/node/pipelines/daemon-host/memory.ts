import {
  createProcessTableReader,
  hostPlatformOperatingSystem,
} from '@canopy/core-platform';
import {
  ExecutionAccounting,
  type ExecutionAccountingLimits,
  type GenericResourceMetadata,
} from '@canopy/core-runtime';
import type { PipelineHostMemoryBudget } from '@canopy/core-runtime/node/pipeline/host';
import type { ExecutionMemoryReading } from '../executor/types';

export const PIPELINE_HOST_MEMORY_SAMPLE_MAX_AGE_MS = 1_000;

export interface PipelineHostMemoryReaderOptions {
  readonly budget: PipelineHostMemoryBudget;
}

function linuxAvailableMemory(): number | undefined {
  if (hostPlatformOperatingSystem() !== 'linux') return undefined;
  const available = process.availableMemory();
  return Number.isFinite(available) && available >= 0 ? available : undefined;
}

export function isPipelineHostMemoryBudget(
  value: unknown,
): value is PipelineHostMemoryBudget {
  if (typeof value !== 'object' || value === null) return false;
  const budgetBytes: unknown = Reflect.get(value, 'budgetBytes');
  const chatReserveBytes: unknown = Reflect.get(value, 'chatReserveBytes');
  return (
    typeof budgetBytes === 'number' &&
    Number.isSafeInteger(budgetBytes) &&
    budgetBytes > 0 &&
    (chatReserveBytes === undefined ||
      (typeof chatReserveBytes === 'number' &&
        Number.isSafeInteger(chatReserveBytes) &&
        chatReserveBytes >= 0 &&
        chatReserveBytes < budgetBytes))
  );
}

export function createPipelineHostMemoryReader(
  options: PipelineHostMemoryReaderOptions,
): () => Promise<ExecutionMemoryReading | undefined> {
  const { budgetBytes, chatReserveBytes } = options.budget;
  const accounting = new ExecutionAccounting<GenericResourceMetadata>({
    rootPid: process.pid,
    readProcessTable: createProcessTableReader(hostPlatformOperatingSystem()),
    limits: (): ExecutionAccountingLimits => ({
      maxActive: {},
      memoryGuardEnabled: true,
      warningMemoryBytes: Math.floor(budgetBytes * 0.8),
      criticalMemoryBytes: budgetBytes,
    }),
    productName: 'Pipeline host',
    groupLabel: (): string => 'Pipeline host',
    executionIdOf: (): undefined => undefined,
    now: Date.now,
  });
  let sampledAt = Number.NEGATIVE_INFINITY;

  return async (): Promise<ExecutionMemoryReading | undefined> => {
    if (Date.now() - sampledAt >= PIPELINE_HOST_MEMORY_SAMPLE_MAX_AGE_MS) {
      try {
        await accounting.sample();
        sampledAt = Date.now();
      } catch {}
    }
    const headroom = accounting.memoryHeadroom();
    const machine = linuxAvailableMemory();
    if (headroom === undefined && machine === undefined) return undefined;
    return {
      availableBytes: Math.min(
        headroom?.availableBytes ?? Number.POSITIVE_INFINITY,
        machine ?? Number.POSITIVE_INFINITY,
      ),
      totalBytes: budgetBytes,
      sampledAt: headroom?.sampledAt ?? Date.now(),
      ...(chatReserveBytes === undefined ? {} : { chatReserveBytes }),
    };
  };
}
