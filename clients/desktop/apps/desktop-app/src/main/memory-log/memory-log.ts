import { createHash } from 'node:crypto';
import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';
import {
  readMemoryComponents,
  type HeapShedEvent,
  type HeapShedListener,
  type MemoryComponentReaders,
} from '@canopy/core-runtime/node/heap-guard';
import {
  onChatEventBacklogCap,
  type ChatEventBacklogCapEvent,
} from '@canopy/core-runtime/node/heap-guard/chat-event-backlog';
import type { ResourceMonitorSnapshot } from '@canopy/desktop-shared/types';
import type { AllocationRecord } from './allocation-sampler';

export const MEMORY_LOG_FILE_NAME = 'memory.log';
export const MEMORY_LOG_FILE_LIMIT_BYTES = 1024 * 1024;
export const MEMORY_LOG_SAMPLE_INTERVAL_MS = 30_000;
export const MEMORY_LOG_ALLOCATIONS_EVERY_SAMPLES = 10;
export const MEMORY_LOG_ALLOCATIONS_HEAP_FRACTION = 0.5;
export const MEMORY_LOG_ALLOCATIONS_GROWTH_FRACTION = 0.02;
const ALLOCATIONS_MIN_FREE_HEAP_BYTES = 32 * 1024 * 1024;
const ALLOCATIONS_MIN_FREE_HEAP_FRACTION = 0.05;

const MIB = 1024 * 1024;

export interface MemoryLogPorts {
  readonly directory: string;
  readonly resourceSnapshot: () => ResourceMonitorSnapshot | undefined;
  readonly heapGuard: () => { level: string; shedEvents: number } | undefined;
  readonly onHeapShed?: (listener: HeapShedListener) => () => void;
  readonly components: MemoryComponentReaders;
  readonly allocations?: () => Promise<AllocationRecord | null>;
  readonly warn: (message: string, details?: Record<string, unknown>) => void;
  readonly now?: () => Date;
}

export interface MemoryLog {
  sample(): Promise<void>;
  flush(): Promise<void>;
  stop(): void;
}

const mib = (bytes: number): number => Math.round((bytes / MIB) * 10) / 10;

export function memoryLogChatRef(chatKey: string): string {
  return createHash('sha256').update(chatKey).digest('hex').slice(0, 12);
}

function processesRecord(
  snapshot: ResourceMonitorSnapshot | undefined,
): Record<string, unknown> | undefined {
  if (!snapshot) return undefined;
  const groups: Record<string, { rssMiB: number; processes: number }> = {};
  const kindTotals = new Map<string, { rssBytes: number; processes: number }>();
  for (const group of snapshot.groups) {
    groups[group.id] = {
      rssMiB: mib(group.memoryRssBytes),
      processes: group.processCount,
    };
    for (const item of group.items) {
      const kind = kindTotals.get(item.kind) ?? { rssBytes: 0, processes: 0 };
      kind.rssBytes += item.memoryRssBytes;
      kind.processes += item.processCount;
      kindTotals.set(item.kind, kind);
    }
  }
  const kinds: Record<string, { rssMiB: number; processes: number }> = {};
  for (const [kind, total] of kindTotals)
    kinds[kind] = { rssMiB: mib(total.rssBytes), processes: total.processes };
  return {
    sampledAt: snapshot.sampledAt,
    rssMiB: mib(snapshot.memoryRssBytes),
    processes: snapshot.processCount,
    pressure: snapshot.pressure.level,
    groups,
    kinds,
  };
}

function shedRecord(event: HeapShedEvent): Record<string, unknown> {
  return {
    level: event.level,
    heapUsedBeforeMiB: mib(event.before.usedHeapSizeBytes),
    heapUsedAfterMiB: mib(event.after.usedHeapSizeBytes),
    reclaimedMiB: mib(event.reclaimedBytes),
    hooks: event.hooks.map((hook) => ({
      id: hook.id,
      status: hook.status,
      durationMs: Math.round(hook.durationMs),
      ...(hook.bytesEstimated !== undefined
        ? { freedMiB: mib(hook.bytesEstimated) }
        : {}),
      ...(hook.entriesShed !== undefined ? { entries: hook.entriesShed } : {}),
    })),
  };
}

function capRecord(event: ChatEventBacklogCapEvent): Record<string, unknown> {
  const base = {
    chat: memoryLogChatRef(event.chatKey),
    provider: event.providerType,
    mergedEvents: event.mergedEvents,
  };
  return event.kind === 'capped'
    ? {
        ...base,
        scope: event.scope,
        chatMiB: mib(event.chatBytes),
        chatEvents: event.chatEvents,
        totalMiB: mib(event.totalBytes),
        limitMiB: mib(event.limitBytes),
      }
    : {
        ...base,
        cappedMs: event.cappedMs,
        peakChatMiB: mib(event.peakChatBytes),
      };
}

export function createMemoryLog(ports: MemoryLogPorts): MemoryLog {
  const file = join(ports.directory, MEMORY_LOG_FILE_NAME);
  const now = ports.now ?? ((): Date => new Date());
  let writes = Promise.resolve();
  let warned = false;

  const warnOnce = (message: string, error: unknown): void => {
    if (warned) return;
    warned = true;
    ports.warn(message, {
      code:
        error instanceof Error && 'code' in error
          ? String(error.code)
          : 'unknown',
    });
  };

  const append = (kind: string, facts: Record<string, unknown>): void => {
    const line = `${JSON.stringify({ v: 1, kind, at: now().toISOString(), ...facts })}\n`;
    writes = writes
      .then(async () => {
        await mkdir(ports.directory, { recursive: true, mode: 0o700 });
        const size = await stat(file).then(
          (stats) => stats.size,
          () => 0,
        );
        if (size + Buffer.byteLength(line) > MEMORY_LOG_FILE_LIMIT_BYTES) {
          await unlink(`${file}.1`).catch(() => undefined);
          await rename(file, `${file}.1`).catch(async (error: unknown) => {
            warnOnce('[memory-log] Could not rotate the memory log', error);
            await unlink(file);
          });
        }
        await appendFile(file, line, { mode: 0o600 });
      })
      .catch((error: unknown) => {
        warnOnce('[memory-log] Failed to write the memory log', error);
      });
  };

  let samplesSinceAllocations = MEMORY_LOG_ALLOCATIONS_EVERY_SAMPLES;
  let heapAtAllocations = 0;
  let readingAllocations = false;

  const appendAllocations = (trigger: string): void => {
    const read = ports.allocations;
    if (!read || readingAllocations) return;
    const heap = getHeapStatistics();
    const minFree = Math.max(
      ALLOCATIONS_MIN_FREE_HEAP_BYTES,
      heap.heap_size_limit * ALLOCATIONS_MIN_FREE_HEAP_FRACTION,
    );
    if (heap.heap_size_limit - heap.used_heap_size < minFree) return;
    readingAllocations = true;
    writes = writes
      .then(async () => {
        const record = await read();
        if (!record || record.samples === 0) return;
        samplesSinceAllocations = 0;
        heapAtAllocations = heap.used_heap_size;
        append('allocations', { trigger, ...record });
      })
      .catch((error: unknown) => {
        warnOnce('[memory-log] Failed to read allocation samples', error);
      })
      .finally(() => {
        readingAllocations = false;
      });
  };

  const writeSample = (): void => {
    const heap = getHeapStatistics();
    const usage = process.memoryUsage();
    const spaces: Record<string, number> = {};
    for (const space of getHeapSpaceStatistics())
      spaces[space.space_name] = mib(space.space_used_size);
    const components: Record<string, Record<string, number>> = {};
    for (const [id, reading] of Object.entries(
      readMemoryComponents(ports.components),
    )) {
      if (!reading) continue;
      const { bytes, ...figures } = reading;
      components[id] = { MiB: mib(bytes), ...figures };
    }
    append('sample', {
      main: {
        heapUsedMiB: mib(heap.used_heap_size),
        heapTotalMiB: mib(heap.total_heap_size),
        heapLimitMiB: mib(heap.heap_size_limit),
        externalMiB: mib(usage.external),
        arrayBuffersMiB: mib(usage.arrayBuffers),
        rssMiB: mib(usage.rss),
        spaces,
        guard: ports.heapGuard(),
      },
      components,
      processes: processesRecord(ports.resourceSnapshot()),
    });
    samplesSinceAllocations += 1;
    const high =
      heap.heap_size_limit > 0 &&
      heap.used_heap_size >=
        heap.heap_size_limit * MEMORY_LOG_ALLOCATIONS_HEAP_FRACTION;
    const grew =
      heap.used_heap_size - heapAtAllocations >=
      heap.heap_size_limit * MEMORY_LOG_ALLOCATIONS_GROWTH_FRACTION;
    const due = samplesSinceAllocations >= MEMORY_LOG_ALLOCATIONS_EVERY_SAMPLES;
    if (high && (grew || due)) appendAllocations('high-heap');
    else if (due) appendAllocations('periodic');
  };

  const sample = (): Promise<void> => {
    try {
      writeSample();
    } catch (error: unknown) {
      warnOnce('[memory-log] Failed to sample memory', error);
    }
    return writes;
  };

  const unsubscribe = onChatEventBacklogCap((event) => {
    append(`chat_backlog_${event.kind}`, capRecord(event));
  });
  const unsubscribeShed = ports.onHeapShed?.((event) => {
    append('heap_shed', shedRecord(event));
    appendAllocations(`heap-${event.level}`);
  });
  const timer = setInterval(() => {
    void sample();
  }, MEMORY_LOG_SAMPLE_INTERVAL_MS);
  timer.unref();

  return {
    sample,
    flush: () => writes,
    stop(): void {
      clearInterval(timer);
      unsubscribe();
      unsubscribeShed?.();
    },
  };
}

let activeLog: MemoryLog | undefined;

export function activateMemoryLog(log: MemoryLog): void {
  activeLog = log;
}

export async function flushActiveMemoryLog(): Promise<void> {
  if (activeLog) await activeLog.sample();
}
