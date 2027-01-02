import { appendFile, mkdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { getLocalOnlyEgressLogPath } from '../lib/paths';

export type EgressWarnLogger = (message: string) => void;

const defaultWarnLogger: EgressWarnLogger = (message) => {
  try {
    process.stderr.write(`${message}\n`);
  } catch {}
};

let warnLogger: EgressWarnLogger = defaultWarnLogger;

export function setEgressLogWarn(logger: EgressWarnLogger): void {
  warnLogger = logger;
}

export type EgressSource = string;

export interface EgressLogEntry {
  readonly time: string;
  readonly host: string;
  readonly source: EgressSource;
  readonly stack: readonly string[];
}

const STACK_FRAMES = 6;
const MAX_PENDING = 64;
const WRITE_RETRY_MS = 1_000;
const DRAIN_TIMEOUT_MS = 1_000;
const recorded = new Set<string>();
const warnedHosts = new Set<string>();
const pending: EgressLogEntry[] = [];
let lastWriteFailureAt: number | null = null;
let warnedWriteFailure = false;
let warnedPendingFull = false;
let writing: Promise<void> | null = null;

export function summarizeStack(stack: string | undefined): string[] {
  if (!stack) return [];
  const frames: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const match = /^\s*at (?:(.+?) \()?(.+?)(?::(\d+))?(?::\d+)?\)?$/.exec(
      line,
    );
    if (!match) continue;
    const [, fn, location, lineNumber] = match;
    if (location === undefined) continue;
    if (location.includes('local-only/egress-') || location === 'native') {
      continue;
    }
    const file = basename(location.replace(/^file:\/\//, ''));
    frames.push(
      `${fn ?? '<anonymous>'} (${file}${lineNumber ? `:${lineNumber}` : ''})`,
    );
    if (frames.length >= STACK_FRAMES) break;
  }
  return frames;
}

export function recordBlockedEgress(
  host: string,
  source: EgressSource,
  captureStack?: () => string | undefined,
): void {
  const key = `${source}\u0000${host}`;
  if (recorded.has(key)) {
    flushPending();
    return;
  }
  if (!warnedHosts.has(host)) {
    warnedHosts.add(host);
    warnLogger(
      `[local-only] Blocked an outbound request to ${host} (${source}). See local-only-egress.jsonl.`,
    );
  }
  if (pending.length < MAX_PENDING) {
    recorded.add(key);
    pending.push({
      time: new Date().toISOString(),
      host,
      source,
      stack: summarizeStack(captureStack?.()),
    });
  } else if (!warnedPendingFull) {
    warnedPendingFull = true;
    warnLogger(
      `[local-only] local-only-egress.jsonl is unwritable and ${MAX_PENDING} lines are waiting; later blocked attempts aren't recorded there until it can be written.`,
    );
  }
  flushPending();
}

function flushPending(now = Date.now(), force = false): void {
  if (writing !== null || pending.length === 0) return;
  if (
    !force &&
    lastWriteFailureAt !== null &&
    now - lastWriteFailureAt < WRITE_RETRY_MS
  ) {
    return;
  }
  writing = appendHeld(pending.length).finally(() => {
    writing = null;
    if (lastWriteFailureAt === null) flushPending();
  });
}

async function appendHeld(count: number): Promise<void> {
  try {
    const path = getLocalOnlyEgressLogPath();
    await mkdir(dirname(path), { recursive: true });
    await appendFile(
      path,
      pending
        .slice(0, count)
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join(''),
      'utf8',
    );
    pending.splice(0, count);
    lastWriteFailureAt = null;
    warnedWriteFailure = false;
    warnedPendingFull = false;
  } catch (error) {
    lastWriteFailureAt = Date.now();
    if (warnedWriteFailure) return;
    warnedWriteFailure = true;
    warnLogger(
      `[local-only] Could not record a blocked request: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function drainEgressLog(
  timeoutMs = DRAIN_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  const drained = (async (): Promise<void> => {
    await settleWrites();
    flushPending(Date.now(), true);
    await settleWrites();
  })();
  try {
    await Promise.race([drained, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function settleWrites(): Promise<void> {
  const current = writing;
  if (current === null) return;
  await current;
  await settleWrites();
}
