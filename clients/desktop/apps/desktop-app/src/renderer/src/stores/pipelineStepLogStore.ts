import type {
  IPCResult,
  StepLogLocator,
  StepLogReadResult,
  StepOutputEvent,
} from '@canopy/execution-engine/types/pipeline';
import {
  applyStepLogOutputEvent,
  getReconciledStepLogLines,
  reconcileStepLogSnapshot,
  type ReconciledStepLog,
  type StepLogIdentity,
  type StepLogSnapshot,
} from '../lib/pipelineRunOutput';

export const STEP_LOG_PENDING_MAX_BYTES = 2 * 1024 * 1024;

export const STEP_LOG_HEURISTIC_LIVE_MAX_BYTES = 4 * 1024 * 1024;

export const STEP_LOG_DESCENDANT_MAX_BYTES = 4 * 1024 * 1024;

export interface StepLogReadFailure {
  retrying: boolean;
  retry: () => void;
}

export interface StepLogView {
  status: 'loading' | 'ready';
  lines: string[];
  failure?: StepLogReadFailure;
}

export interface StepLogInterestRequest {
  identity: StepLogIdentity;
  logFilePath?: string;
  terminal: boolean;
  acceptsLiveOutput?: boolean;
}

export interface StepLogInterest {
  readonly key: string;
  setTerminal: (terminal: boolean) => void;
  release: () => void;
}

interface SequencedOutput {
  seq: number;
  event: StepOutputEvent;
  bytes: number;
}

interface StepLogEntry {
  readonly key: string;
  readonly identity: StepLogIdentity;
  readonly locator: StepLogLocator;
  readonly acceptsLiveOutput: boolean;
  refCount: number;
  terminal: boolean;
  log: ReconciledStepLog | null;
  nextSeq: number;
  pending: SequencedOutput[];
  pendingBytes: number;
  descendants: SequencedOutput[];
  descendantBytes: number;
  heuristicLiveBytes: number;
  overflowed: boolean;
  readInFlight: boolean;
  rereadRequested: boolean;
  readToken: number;
  upgradeAttempted: boolean;
  readFailed: boolean;
  loaded: boolean;
  publishedLog: ReconciledStepLog | null;
  view: StepLogView;
  released: boolean;
}

const LOADING_VIEW: StepLogView = Object.freeze({
  status: 'loading',
  lines: [],
});

const EMPTY_SNAPSHOT: StepLogSnapshot = { lines: [] };

const entriesByKey = new Map<string, StepLogEntry>();
const entriesByExecution = new Map<string, Set<StepLogEntry>>();
const listenersByKey = new Map<string, Set<() => void>>();

function normalizeIdentity(identity: StepLogIdentity): StepLogIdentity {
  return {
    executionId: identity.executionId,
    jobId: identity.jobId,
    stepId: identity.stepId,
    attempt: identity.attempt,
    iteration: identity.iteration ?? 1,
    recovery: identity.recovery ?? 0,
  };
}

export function stepLogInterestKey(request: StepLogInterestRequest): string {
  const identity = normalizeIdentity(request.identity);
  return [
    identity.executionId,
    identity.jobId,
    identity.stepId,
    String(identity.attempt),
    String(identity.iteration),
    String(identity.recovery),
    request.logFilePath ?? '',
    request.acceptsLiveOutput === false ? 'snapshot' : 'live',
  ].join('\0');
}

function estimateUtf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function eventBytes(event: StepOutputEvent): number {
  return event.logPosition?.byteLength ?? estimateUtf8Bytes(event.data);
}

function eventTargetsEntry(
  event: StepOutputEvent,
  identity: StepLogIdentity,
): boolean {
  return (
    event.executionId === identity.executionId &&
    event.jobId === identity.jobId &&
    event.attempt === identity.attempt &&
    (event.iteration ?? 1) === identity.iteration &&
    (event.recovery ?? 0) === identity.recovery &&
    (event.stepId === identity.stepId ||
      event.stepId.startsWith(`${identity.stepId}/`))
  );
}

function isStale(log: ReconciledStepLog | null): boolean {
  return log?.mode === 'positioned' && log.stale;
}

function isDescendantEvent(
  event: StepOutputEvent,
  identity: StepLogIdentity,
): boolean {
  return event.stepId !== identity.stepId;
}

function eventsForJoin(entry: StepLogEntry): StepOutputEvent[] {
  const events: StepOutputEvent[] = [];
  let descendantIndex = 0;
  let pendingIndex = 0;
  let lastSeq = -1;
  while (
    descendantIndex < entry.descendants.length ||
    pendingIndex < entry.pending.length
  ) {
    const descendant = entry.descendants[descendantIndex];
    const pending = entry.pending[pendingIndex];
    const next =
      pending === undefined ||
      (descendant !== undefined && descendant.seq <= pending.seq)
        ? descendant
        : pending;
    if (next === descendant) descendantIndex += 1;
    else pendingIndex += 1;
    if (next.seq !== lastSeq) {
      events.push(next.event);
      lastSeq = next.seq;
    }
  }
  return events;
}

function ownPendingBytes(entry: StepLogEntry): number {
  let bytes = 0;
  for (const output of entry.pending) {
    if (!isDescendantEvent(output.event, entry.identity)) {
      bytes += output.bytes;
    }
  }
  return bytes;
}

function retainDescendant(
  entry: StepLogEntry,
  output: SequencedOutput,
): boolean {
  entry.descendants.push(output);
  entry.descendantBytes += output.bytes;
  if (entry.descendantBytes <= STEP_LOG_DESCENDANT_MAX_BYTES) {
    return false;
  }
  const target = Math.floor((STEP_LOG_DESCENDANT_MAX_BYTES * 3) / 4);
  let dropCount = 0;
  while (
    entry.descendantBytes > target &&
    dropCount < entry.descendants.length - 1
  ) {
    entry.descendantBytes -= entry.descendants[dropCount].bytes;
    dropCount += 1;
  }
  entry.descendants = entry.descendants.slice(dropCount);
  return true;
}

function publish(entry: StepLogEntry): void {
  if (entry.released || entry.log === null) return;
  const retrying = entry.loaded ? undefined : entry.readInFlight;
  if (
    entry.log === entry.publishedLog &&
    retrying === entry.view.failure?.retrying
  )
    return;
  entry.view = {
    status: 'ready',
    lines:
      entry.log === entry.publishedLog
        ? entry.view.lines
        : getReconciledStepLogLines(entry.log),
    ...(retrying === undefined
      ? {}
      : {
          failure: {
            retrying,
            retry: (): void => {
              requestRead(entry);
              publish(entry);
            },
          },
        }),
  };
  entry.publishedLog = entry.log;
  const listeners = listenersByKey.get(entry.key);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

function requestRead(entry: StepLogEntry): void {
  if (entry.released) return;
  if (entry.readInFlight) {
    entry.rereadRequested = true;
    return;
  }
  startRead(entry);
}

function startRead(entry: StepLogEntry): void {
  entry.readInFlight = true;
  entry.rereadRequested = false;
  entry.overflowed = false;
  entry.readFailed = false;
  entry.readToken += 1;
  const token = entry.readToken;
  let request: Promise<IPCResult<StepLogReadResult> | undefined>;
  try {
    request = Promise.resolve(
      window.pipelines.readStepLog(entry.locator, { format: 'text' }),
    );
  } catch (error: unknown) {
    request = Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  void request.then(
    (result) => {
      finishRead(
        entry,
        token,
        result?.success && result.data ? result.data : null,
      );
    },
    () => {
      finishRead(entry, token, null);
    },
  );
}

function finishRead(
  entry: StepLogEntry,
  token: number,
  snapshot: StepLogSnapshot | null,
): void {
  if (entry.released || token !== entry.readToken) return;
  entry.readInFlight = false;

  if (entry.overflowed) {
    startRead(entry);
    return;
  }

  if (snapshot === null && entry.log !== null) {
    entry.readFailed = true;
    if (entry.rereadRequested) startRead(entry);
    publish(entry);
    return;
  }

  const next = reconcileStepLogSnapshot(
    snapshot ?? EMPTY_SNAPSHOT,
    eventsForJoin(entry),
    entry.identity,
    entry.log ?? undefined,
  );
  entry.readFailed = snapshot === null;
  if (snapshot !== null) entry.loaded = true;
  entry.heuristicLiveBytes =
    next.mode === 'heuristic' ? ownPendingBytes(entry) : 0;
  if (!isStale(next)) {
    entry.pending = [];
    entry.pendingBytes = 0;
  }
  entry.log = next;

  if (isStale(next)) {
    requestRead(entry);
  } else if (
    next.mode === 'heuristic' &&
    next.upgradeAvailable &&
    !entry.upgradeAttempted
  ) {
    entry.upgradeAttempted = true;
    requestRead(entry);
  } else if (entry.rereadRequested) {
    startRead(entry);
  }
  publish(entry);
}

function bufferEvent(entry: StepLogEntry, output: SequencedOutput): void {
  if (entry.pendingBytes + output.bytes <= STEP_LOG_PENDING_MAX_BYTES) {
    entry.pending.push(output);
    entry.pendingBytes += output.bytes;
    return;
  }
  entry.pending = [];
  entry.pendingBytes = 0;
  if (entry.readInFlight) {
    entry.overflowed = true;
    return;
  }
  startRead(entry);
}

function applyEvent(entry: StepLogEntry, event: StepOutputEvent): boolean {
  if (!entry.acceptsLiveOutput || !eventTargetsEntry(event, entry.identity)) {
    return false;
  }
  const output: SequencedOutput = {
    seq: entry.nextSeq,
    event,
    bytes: eventBytes(event),
  };
  entry.nextSeq += 1;
  const descendant = isDescendantEvent(event, entry.identity);
  const trimmedDescendants = descendant && retainDescendant(entry, output);
  let changed = false;
  if (entry.log !== null) {
    const next = applyStepLogOutputEvent(entry.log, event, entry.identity);
    if (next !== entry.log) {
      if (next.mode === 'heuristic' && !descendant) {
        entry.heuristicLiveBytes += output.bytes;
      }
      entry.log = next;
      changed = true;
    }
  }
  const stale = isStale(entry.log);
  if (entry.readInFlight || entry.log === null || stale) {
    bufferEvent(entry, output);
  }
  if (!entry.readInFlight && !entry.readFailed) {
    if (stale) {
      startRead(entry);
    } else if (
      entry.log?.mode === 'heuristic' &&
      (entry.heuristicLiveBytes > STEP_LOG_HEURISTIC_LIVE_MAX_BYTES ||
        trimmedDescendants)
    ) {
      startRead(entry);
    }
  }
  return changed;
}

export function hasStepLogInterestForExecution(executionId: string): boolean {
  return entriesByExecution.has(executionId);
}

export function routeStepOutputEvents(
  events: readonly StepOutputEvent[],
): void {
  const changed = new Set<StepLogEntry>();
  for (const event of events) {
    const entries = entriesByExecution.get(event.executionId);
    if (!entries) continue;
    entries.forEach((entry) => {
      if (applyEvent(entry, event)) {
        changed.add(entry);
      }
    });
  }
  changed.forEach(publish);
}

function releaseEntry(entry: StepLogEntry): void {
  entry.refCount -= 1;
  if (entry.refCount > 0) return;
  entry.released = true;
  entry.readToken += 1;
  entry.pending = [];
  entry.pendingBytes = 0;
  entry.descendants = [];
  entry.descendantBytes = 0;
  entriesByKey.delete(entry.key);
  const executionEntries = entriesByExecution.get(entry.identity.executionId);
  executionEntries?.delete(entry);
  if (executionEntries?.size === 0) {
    entriesByExecution.delete(entry.identity.executionId);
  }
}

export function acquireStepLogInterest(
  request: StepLogInterestRequest,
): StepLogInterest {
  const key = stepLogInterestKey(request);
  let entry = entriesByKey.get(key);
  if (!entry) {
    const identity = normalizeIdentity(request.identity);
    const created: StepLogEntry = {
      key,
      identity,
      locator: {
        executionId: identity.executionId,
        jobId: identity.jobId,
        stepId: identity.stepId,
        attempt: identity.attempt,
        iteration: identity.iteration,
        recovery: identity.recovery,
        ...(request.logFilePath !== undefined
          ? { logFilePath: request.logFilePath }
          : {}),
      },
      acceptsLiveOutput: request.acceptsLiveOutput !== false,
      refCount: 0,
      terminal: request.terminal,
      log: null,
      nextSeq: 0,
      pending: [],
      pendingBytes: 0,
      descendants: [],
      descendantBytes: 0,
      heuristicLiveBytes: 0,
      overflowed: false,
      readInFlight: false,
      rereadRequested: false,
      readToken: 0,
      upgradeAttempted: false,
      readFailed: false,
      loaded: false,
      publishedLog: null,
      view: LOADING_VIEW,
      released: false,
    };
    entriesByKey.set(key, created);
    let executionEntries = entriesByExecution.get(identity.executionId);
    if (!executionEntries) {
      executionEntries = new Set<StepLogEntry>();
      entriesByExecution.set(identity.executionId, executionEntries);
    }
    executionEntries.add(created);
    startRead(created);
    entry = created;
  }
  const held = entry;
  held.refCount += 1;
  let released = false;
  return {
    key,
    setTerminal: (terminal: boolean): void => {
      if (released || held.released || held.terminal === terminal) return;
      held.terminal = terminal;
      held.readFailed = false;
      requestRead(held);
    },
    release: (): void => {
      if (released) return;
      released = true;
      releaseEntry(held);
    },
  };
}

export function subscribeStepLog(
  key: string,
  listener: () => void,
): () => void {
  let listeners = listenersByKey.get(key);
  if (!listeners) {
    listeners = new Set<() => void>();
    listenersByKey.set(key, listeners);
  }
  listeners.add(listener);
  return (): void => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

export function getStepLogView(key: string): StepLogView {
  return entriesByKey.get(key)?.view ?? LOADING_VIEW;
}

export function resetStepLogsForExecution(executionId: string): void {
  const entries = entriesByExecution.get(executionId);
  if (!entries) return;
  entries.forEach((entry) => {
    entry.readToken += 1;
    entry.readInFlight = false;
    entry.loaded = false;
    entry.log = null;
    entry.pending = [];
    entry.pendingBytes = 0;
    entry.descendants = [];
    entry.descendantBytes = 0;
    entry.heuristicLiveBytes = 0;
    entry.upgradeAttempted = false;
    startRead(entry);
  });
}
