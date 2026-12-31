import type {
  StepLogReadResult,
  StepOutputEvent,
  StepOutputLogPosition,
} from '@canopy/execution-engine/types/pipeline';
import { STEP_LOG_OMITTED_LINE } from '@canopy/execution-engine/pipelines/step-log-tail';

export interface StreamRemainder {
  text: string;
  sequence: number;
}

export interface BufferedStepOutput {
  lines: string[];
  remainders: Record<StepOutputEvent['stream'], StreamRemainder>;
  sequence: number;
}

export type StepOutputBuffer = Record<string, BufferedStepOutput>;

const EMPTY_REMAINDER = { text: '', sequence: 0 };
const MAX_OVERLAP_WINDOW = 5;

function createEmptyBufferEntry(): BufferedStepOutput {
  return {
    lines: [],
    remainders: {
      stdout: EMPTY_REMAINDER,
      stderr: EMPTY_REMAINDER,
    },
    sequence: 0,
  };
}

function createStepOutputBufferKey(
  executionId: string,
  jobId: string,
  stepId: string,
  attempt: number,
  iteration = 1,
  recovery = 0,
): string {
  return [
    executionId,
    jobId,
    stepId,
    String(attempt),
    String(iteration),
    String(recovery),
  ].join('\0');
}

function getAncestorStepIds(stepId: string): string[] {
  const segments = stepId.split('/').filter(Boolean);
  if (segments.length === 0) {
    return [stepId];
  }

  const ancestors: string[] = [];
  for (let index = segments.length; index > 0; index -= 1) {
    ancestors.push(segments.slice(0, index).join('/'));
  }
  return ancestors;
}

function cloneBufferEntry(
  entry: BufferedStepOutput | undefined,
): BufferedStepOutput {
  const current = entry ?? createEmptyBufferEntry();
  return {
    lines: [...current.lines],
    remainders: {
      stdout: { ...current.remainders.stdout },
      stderr: { ...current.remainders.stderr },
    },
    sequence: current.sequence,
  };
}

function applyOutputEvent(
  entry: BufferedStepOutput,
  event: StepOutputEvent,
): void {
  const remainder = entry.remainders[event.stream];
  const combined = remainder.text + event.data;
  const parts = combined.split('\n');
  const nextRemainderText = parts.pop() ?? '';
  const nextSequence = entry.sequence + 1;

  entry.lines.push(...parts);
  entry.remainders[event.stream] = {
    text: nextRemainderText,
    sequence: nextRemainderText ? nextSequence : 0,
  };
  entry.sequence = nextSequence;
}

export function appendStepOutputEvents(
  buffer: StepOutputBuffer,
  events: readonly StepOutputEvent[],
): StepOutputBuffer {
  if (events.length === 0) {
    return buffer;
  }

  const nextBuffer = { ...buffer };
  const changedEntries = new Map<string, BufferedStepOutput>();

  for (const event of events) {
    for (const stepId of getAncestorStepIds(event.stepId)) {
      const key = createStepOutputBufferKey(
        event.executionId,
        event.jobId,
        stepId,
        event.attempt,
        event.iteration ?? 1,
        event.recovery ?? 0,
      );
      let changed = changedEntries.get(key);
      if (!changed) {
        changed = cloneBufferEntry(nextBuffer[key]);
        changedEntries.set(key, changed);
      }
      applyOutputEvent(changed, event);
    }
  }

  changedEntries.forEach((entry, key) => {
    nextBuffer[key] = entry;
  });

  return nextBuffer;
}

export function appendStepOutputEvent(
  buffer: StepOutputBuffer,
  event: StepOutputEvent,
): StepOutputBuffer {
  return appendStepOutputEvents(buffer, [event]);
}

export function getStepOutputLines(
  buffer: StepOutputBuffer,
  executionId: string,
  jobId: string,
  stepId: string,
  attempt: number,
  iteration = 1,
  recovery = 0,
): string[] {
  const entry =
    buffer[
      createStepOutputBufferKey(
        executionId,
        jobId,
        stepId,
        attempt,
        iteration,
        recovery,
      )
    ];
  if (!entry) {
    return [];
  }

  const lines = [...entry.lines];
  const pending = Object.values(entry.remainders)
    .filter((value) => value.text.length > 0)
    .sort((left, right) => left.sequence - right.sequence);

  for (const value of pending) {
    lines.push(value.text);
  }

  return lines;
}

function findLineOverlap(
  persistedLines: string[],
  bufferedLines: string[],
): number {
  if (persistedLines.length >= bufferedLines.length) {
    let fullBufferOverlap = true;

    for (let index = 0; index < bufferedLines.length; index += 1) {
      if (
        persistedLines[persistedLines.length - bufferedLines.length + index] !==
        bufferedLines[index]
      ) {
        fullBufferOverlap = false;
        break;
      }
    }

    if (fullBufferOverlap) {
      return bufferedLines.length;
    }
  }

  const maxOverlap = Math.min(
    persistedLines.length,
    bufferedLines.length,
    MAX_OVERLAP_WINDOW,
  );

  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    let matches = true;

    for (let index = 0; index < overlap; index += 1) {
      if (
        persistedLines[persistedLines.length - overlap + index] !==
        bufferedLines[index]
      ) {
        matches = false;
        break;
      }
    }

    if (matches) {
      return overlap;
    }
  }

  return 0;
}

export function mergeStepOutputLines(
  persistedLines: string[],
  bufferedLines: string[],
): string[] {
  if (persistedLines.length === 0) {
    return bufferedLines;
  }

  if (bufferedLines.length === 0) {
    return persistedLines;
  }

  if (
    bufferedLines.length >= persistedLines.length &&
    persistedLines.every((line, index) => bufferedLines[index] === line)
  ) {
    return bufferedLines;
  }

  const overlap = findLineOverlap(persistedLines, bufferedLines);
  return [...persistedLines, ...bufferedLines.slice(overlap)];
}

export interface StepLogIdentity {
  executionId: string;
  jobId: string;
  stepId: string;
  attempt: number;
  iteration?: number;
  recovery?: number;
}

export type StepLogSnapshot = StepLogReadResult;

export interface PositionedStepLog {
  mode: 'positioned';
  generation: number;
  text: string;
  byteLength: number;
  stale: boolean;
}

export interface HeuristicStepLog {
  mode: 'heuristic';
  identity: StepLogIdentity;
  snapshotLines: string[];
  live: StepOutputBuffer;
  upgradeAvailable: boolean;
  degraded: boolean;
}

export type ReconciledStepLog = PositionedStepLog | HeuristicStepLog;

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function utf8CharacterAt(
  text: string,
  index: number,
): { bytes: number; units: number } {
  const code = text.charCodeAt(index);
  if (code < 0x80) return { bytes: 1, units: 1 };
  if (code < 0x800) return { bytes: 2, units: 1 };
  if (
    code >= 0xd800 &&
    code <= 0xdbff &&
    index + 1 < text.length &&
    isLowSurrogate(text.charCodeAt(index + 1))
  ) {
    return { bytes: 4, units: 2 };
  }
  return { bytes: 3, units: 1 };
}

function sliceAfterUtf8Bytes(
  text: string,
  byteOffset: number,
): string | undefined {
  let bytes = 0;
  let index = 0;
  while (bytes < byteOffset && index < text.length) {
    const character = utf8CharacterAt(text, index);
    bytes += character.bytes;
    index += character.units;
  }
  return bytes === byteOffset ? text.slice(index) : undefined;
}

function isCoherentPosition(
  data: string,
  position: StepOutputLogPosition,
): boolean {
  return (
    Number.isInteger(position.offset) &&
    Number.isInteger(position.byteLength) &&
    position.offset >= 0 &&
    position.byteLength >= data.length &&
    position.byteLength <= data.length * 3
  );
}

function eventMatchesStepLog(
  event: StepOutputEvent,
  identity: StepLogIdentity,
  includeDescendants: boolean,
): boolean {
  if (
    event.executionId !== identity.executionId ||
    event.jobId !== identity.jobId ||
    event.attempt !== identity.attempt ||
    (event.iteration ?? 1) !== (identity.iteration ?? 1) ||
    (event.recovery ?? 0) !== (identity.recovery ?? 0)
  ) {
    return false;
  }
  return (
    event.stepId === identity.stepId ||
    (includeDescendants && event.stepId.startsWith(`${identity.stepId}/`))
  );
}

function toLogLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function applyPositionedEvent(
  log: PositionedStepLog,
  event: StepOutputEvent,
): PositionedStepLog {
  const position = event.logPosition;
  if (!position || position.generation < log.generation) return log;
  if (
    position.generation > log.generation ||
    !isCoherentPosition(event.data, position)
  ) {
    return { ...log, stale: true };
  }
  const end = position.offset + position.byteLength;
  if (end <= log.byteLength) return log;
  if (position.offset > log.byteLength) return { ...log, stale: true };
  const tail =
    position.offset === log.byteLength
      ? event.data
      : sliceAfterUtf8Bytes(event.data, log.byteLength - position.offset);
  if (tail === undefined) return { ...log, stale: true };
  return { ...log, text: log.text + tail, byteLength: end };
}

function createHeuristicStepLog(
  snapshot: StepLogSnapshot,
  events: readonly StepOutputEvent[],
  identity: StepLogIdentity,
  degraded: boolean,
): HeuristicStepLog {
  const relevant = events.filter((event) =>
    eventMatchesStepLog(event, identity, true),
  );
  return {
    mode: 'heuristic',
    identity,
    snapshotLines:
      snapshot.text === undefined ? snapshot.lines : toLogLines(snapshot.text),
    live: appendStepOutputEvents({}, relevant),
    upgradeAvailable:
      !degraded &&
      relevant.some(
        (event) =>
          event.stepId === identity.stepId && event.logPosition !== undefined,
      ),
    degraded,
  };
}

export function reconcileStepLogSnapshot(
  snapshot: StepLogSnapshot,
  bufferedEvents: readonly StepOutputEvent[],
  identity: StepLogIdentity,
  previous?: ReconciledStepLog,
): ReconciledStepLog {
  if (
    snapshot.generation === undefined ||
    snapshot.text === undefined ||
    snapshot.byteLength === undefined
  ) {
    return createHeuristicStepLog(snapshot, bufferedEvents, identity, false);
  }

  let log: PositionedStepLog = {
    mode: 'positioned',
    generation: snapshot.generation,
    text: snapshot.text,
    byteLength: snapshot.byteLength,
    stale: false,
  };
  for (const event of bufferedEvents) {
    if (log.stale) break;
    if (eventMatchesStepLog(event, identity, false)) {
      log = applyPositionedEvent(log, event);
    }
  }

  if (
    log.stale &&
    previous?.mode === 'positioned' &&
    previous.stale &&
    previous.generation === log.generation &&
    log.byteLength <= previous.byteLength
  ) {
    return createHeuristicStepLog(snapshot, bufferedEvents, identity, true);
  }
  return log;
}

export function applyStepLogOutputEvent(
  log: ReconciledStepLog,
  event: StepOutputEvent,
  identity: StepLogIdentity,
): ReconciledStepLog {
  if (log.mode === 'positioned') {
    if (log.stale || !eventMatchesStepLog(event, identity, false)) return log;
    return applyPositionedEvent(log, event);
  }
  if (!eventMatchesStepLog(event, identity, true)) return log;
  return {
    ...log,
    live: appendStepOutputEvent(log.live, event),
    upgradeAvailable:
      log.upgradeAvailable ||
      (!log.degraded &&
        event.stepId === identity.stepId &&
        event.logPosition !== undefined),
  };
}

export function getReconciledStepLogLines(log: ReconciledStepLog): string[] {
  if (log.mode === 'positioned') return toLogLines(log.text);
  const { identity } = log;
  return mergeStepOutputLines(
    log.snapshotLines,
    getStepOutputLines(
      log.live,
      identity.executionId,
      identity.jobId,
      identity.stepId,
      identity.attempt,
      identity.iteration ?? 1,
      identity.recovery ?? 0,
    ),
  );
}

export function omittedStepLogFooter(
  lines: readonly string[],
): string | undefined {
  return lines[0] === STEP_LOG_OMITTED_LINE
    ? STEP_LOG_OMITTED_LINE.slice(1, -1)
    : undefined;
}
