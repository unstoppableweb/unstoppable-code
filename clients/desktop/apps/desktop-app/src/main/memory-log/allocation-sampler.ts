import type { Session } from 'node:inspector';

export const ALLOCATION_SAMPLING_INTERVAL_BYTES = 512 * 1024;
const SITE_LIMIT = 12;
const LARGEST_LIMIT = 5;
const SITE_STACK_DEPTH = 4;
const LARGEST_STACK_DEPTH = 8;
const FUNCTION_NAME_LIMIT = 120;
const MIB = 1024 * 1024;
const KIB = 1024;

export interface SamplingProfileCallFrame {
  readonly functionName: string;
  readonly url: string;
  readonly lineNumber: number;
  readonly columnNumber: number;
}

export interface SamplingProfileNode {
  readonly id: number;
  readonly selfSize: number;
  readonly callFrame: SamplingProfileCallFrame;
  readonly children: readonly SamplingProfileNode[];
}

export interface SamplingProfileSample {
  readonly size: number;
  readonly nodeId: number;
}

export interface SamplingProfile {
  readonly head: SamplingProfileNode;
  readonly samples: readonly SamplingProfileSample[];
}

export interface AllocationSite {
  readonly MiB: number;
  readonly samples: number;
  readonly stack: readonly string[];
}

export interface LargestAllocation {
  readonly KiB: number;
  readonly stack: readonly string[];
}

export interface AllocationRecord {
  readonly intervalKiB: number;
  readonly sampledMiB: number;
  readonly samples: number;
  readonly sites: readonly AllocationSite[];
  readonly largest: readonly LargestAllocation[];
}

export interface AllocationSampler {
  readonly active: () => boolean;
  readonly unavailableReason: () => string | null;
  start(): Promise<boolean>;
  readProfile(): Promise<SamplingProfile | null>;
  stop(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCallFrame(value: unknown): value is SamplingProfileCallFrame {
  return (
    isRecord(value) &&
    typeof value.functionName === 'string' &&
    typeof value.url === 'string' &&
    typeof value.lineNumber === 'number' &&
    typeof value.columnNumber === 'number'
  );
}

function isProfileNode(value: unknown): value is SamplingProfileNode {
  return (
    isRecord(value) &&
    typeof value.id === 'number' &&
    typeof value.selfSize === 'number' &&
    isCallFrame(value.callFrame) &&
    Array.isArray(value.children)
  );
}

function isSample(value: unknown): value is SamplingProfileSample {
  return (
    isRecord(value) &&
    typeof value.size === 'number' &&
    typeof value.nodeId === 'number'
  );
}

function readSamplingProfileResult(value: unknown): SamplingProfile | null {
  if (!isRecord(value) || !isRecord(value.profile)) return null;
  const { head, samples } = value.profile;
  if (!isProfileNode(head)) return null;
  const checked: SamplingProfileSample[] = [];
  if (Array.isArray(samples))
    for (const sample of samples) if (isSample(sample)) checked.push(sample);
  return { head, samples: checked };
}

function post(
  session: Session,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  return new Promise((resolvePost, rejectPost) => {
    const callback = (error: Error | null, result?: object): void => {
      if (error) rejectPost(error);
      else resolvePost(result ?? {});
    };
    if (params === undefined) session.post(method, callback);
    else session.post(method, params, callback);
  });
}

export function createAllocationSampler(
  intervalBytes = ALLOCATION_SAMPLING_INTERVAL_BYTES,
): AllocationSampler {
  let session: Session | null = null;
  let starting: Promise<boolean> | null = null;
  let reason: string | null = null;

  const start = (): Promise<boolean> => {
    if (session) return Promise.resolve(true);
    if (starting) return starting;
    starting = (async (): Promise<boolean> => {
      let opened: Session | null = null;
      try {
        const inspector = process.getBuiltinModule('node:inspector');
        opened = new inspector.Session();
        opened.connect();
        await post(opened, 'HeapProfiler.enable');
        await post(opened, 'HeapProfiler.startSampling', {
          samplingInterval: intervalBytes,
        });
        session = opened;
        reason = null;
        return true;
      } catch (error) {
        reason =
          error instanceof Error && error.message.length > 0
            ? error.message
            : 'The allocation sampling profiler could not start.';
        try {
          opened?.disconnect();
        } catch {}
        return false;
      } finally {
        starting = null;
      }
    })();
    return starting;
  };

  return {
    active: () => session !== null,
    unavailableReason: () => reason,
    start,
    async readProfile(): Promise<SamplingProfile | null> {
      if (!session) return null;
      return readSamplingProfileResult(
        await post(session, 'HeapProfiler.getSamplingProfile'),
      );
    },
    async stop(): Promise<void> {
      const current = session;
      session = null;
      if (!current) return;
      await post(current, 'HeapProfiler.stopSampling').catch(() => undefined);
      await post(current, 'HeapProfiler.disable').catch(() => undefined);
      try {
        current.disconnect();
      } catch {}
    },
  };
}

export const HEAP_PRESSURE_SAMPLER_HOLDER = 'heap-pressure';

export interface AllocationSamplerHolds {
  hold(holder: string): Promise<boolean>;
  release(holder: string): Promise<void>;
}

export function createAllocationSamplerHolds(
  sampler: AllocationSampler,
): AllocationSamplerHolds {
  const holders = new Set<string>();
  let reconciled = Promise.resolve();
  const reconcile = (): Promise<void> => {
    reconciled = reconciled.then(() =>
      holders.size > 0 ? sampler.start().then(() => undefined) : sampler.stop(),
    );
    return reconciled;
  };
  return {
    async hold(holder: string): Promise<boolean> {
      holders.add(holder);
      await reconcile();
      return sampler.active();
    },
    release(holder: string): Promise<void> {
      holders.delete(holder);
      return reconcile();
    },
  };
}

export function followHeapPressure(
  holds: AllocationSamplerHolds,
  level: string,
): void {
  if (level === 'normal') void holds.release(HEAP_PRESSURE_SAMPLER_HOLDER);
  else void holds.hold(HEAP_PRESSURE_SAMPLER_HOLDER);
}

export function codeLocation(url: string): string {
  if (url.length === 0) return '(native)';
  if (url.startsWith('node:')) return url;
  let path = url;
  if (url.startsWith('file://')) {
    try {
      path = decodeURIComponent(new URL(url).pathname);
    } catch {
      path = url.slice('file://'.length);
    }
  } else if (!url.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(url))
    return '(unknown)';
  const normalized = path.split('\\').join('/');
  for (const marker of ['/out/', '/node_modules/']) {
    const at = normalized.lastIndexOf(marker);
    if (at >= 0) return normalized.slice(at + 1);
  }
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  return name.length > 0 ? name : '(unknown)';
}

function describeFrame(frame: SamplingProfileCallFrame): string {
  const name =
    frame.functionName.length > 0
      ? frame.functionName.slice(0, FUNCTION_NAME_LIMIT)
      : '(anonymous)';
  const location = codeLocation(frame.url);
  if (frame.lineNumber < 0) return `${name} (${location})`;
  return `${name} (${location}:${frame.lineNumber + 1}:${frame.columnNumber + 1})`;
}

const round = (value: number): number => Math.round(value * 10) / 10;

export function summarizeAllocations(
  profile: SamplingProfile,
  intervalBytes = ALLOCATION_SAMPLING_INTERVAL_BYTES,
): AllocationRecord {
  const parents = new Map<number, SamplingProfileNode | null>();
  const byId = new Map<number, SamplingProfileNode>();
  const pending: [SamplingProfileNode, SamplingProfileNode | null][] = [
    [profile.head, null],
  ];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, parent] = next;
    byId.set(node.id, node);
    parents.set(node.id, parent);
    for (const child of node.children) pending.push([child, node]);
  }

  const stackOf = (node: SamplingProfileNode, depth: number): string[] => {
    const frames: string[] = [];
    for (
      let current: SamplingProfileNode | null | undefined = node;
      current && current !== profile.head && frames.length < depth;
      current = parents.get(current.id)
    )
      frames.push(describeFrame(current.callFrame));
    return frames;
  };

  const sampleCounts = new Map<number, number>();
  let sampledBytes = 0;
  for (const sample of profile.samples) {
    sampledBytes += sample.size;
    sampleCounts.set(sample.nodeId, (sampleCounts.get(sample.nodeId) ?? 0) + 1);
  }

  const sites = new Map<
    string,
    { bytes: number; samples: number; stack: string[] }
  >();
  for (const node of byId.values()) {
    if (node.selfSize <= 0) continue;
    const stack = stackOf(node, SITE_STACK_DEPTH);
    const key = stack.join('\n');
    const site = sites.get(key) ?? { bytes: 0, samples: 0, stack };
    site.bytes += node.selfSize;
    site.samples += sampleCounts.get(node.id) ?? 0;
    sites.set(key, site);
  }

  const largest = [...profile.samples]
    .sort((left, right) => right.size - left.size)
    .slice(0, LARGEST_LIMIT)
    .flatMap((sample): LargestAllocation[] => {
      const node = byId.get(sample.nodeId);
      return node
        ? [
            {
              KiB: Math.round(sample.size / KIB),
              stack: stackOf(node, LARGEST_STACK_DEPTH),
            },
          ]
        : [];
    });

  return {
    intervalKiB: Math.round(intervalBytes / KIB),
    sampledMiB: round(sampledBytes / MIB),
    samples: profile.samples.length,
    sites: [...sites.values()]
      .sort((left, right) => right.bytes - left.bytes)
      .slice(0, SITE_LIMIT)
      .map((site) => ({
        MiB: round(site.bytes / MIB),
        samples: site.samples,
        stack: site.stack,
      })),
    largest,
  };
}
