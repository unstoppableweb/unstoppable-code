import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { killChildProcessGroup } from '@canopy/execution-engine/node/lib/process-kill';
import { wrapWindowsCommandShim } from '@canopy/execution-engine/node/lib/windows-process';
import {
  SpillingRecordStore,
  trackLateStorageCleanup,
  type RecordStore,
} from '@canopy/execution-engine/node/pipelines/executor/record-store';
import { SurrogatePairGuard } from '@canopy/execution-engine/node/pipelines/executor/surrogate-safe-text';

export type StoredLineCompletion = (
  emit: (text: string) => void,
) => Promise<void>;

export type RecordStoreFactory = (
  spillAfterChars: number,
  label: string,
) => RecordStore;
import { redactRecordFromSource } from '@canopy/execution-engine/node/pipelines/executor/streaming-json-redactor';
import {
  classifyJsonDocumentStart,
  type JsonDocumentStart,
  extendMatchToFurthestOverlap,
  redactJsonPreservingFormat,
  withJsonEscapedVariants,
} from '@canopy/execution-engine/lib/redaction';
import { parseOutputFile } from './execution-context';
import { executionFailureCode } from './execution-failure';
import type {
  ExecutionResourceMonitor,
  SpawnedProcessResult,
  SpawnedProcessRunOptions,
  SpawnedProcessSpec,
} from './types';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

export const FORCE_KILL_DELAY_MS = 5_000;

export const MAX_UNDECIDED_WHITESPACE_CHARS = 1_000_000;

const COALESCE_SEGMENT_CHARS = 4_096;

export const RETAINED_LINE_SPILL_CHARS = 8 * 1024 * 1024;

export const spawnedProcessWorkCounters = {
  boundaryProbes: 0,
  pendingCharsMaterialized: 0,
  shapeCharsClassified: 0,
  reset(): void {
    spawnedProcessWorkCounters.boundaryProbes = 0;
    spawnedProcessWorkCounters.pendingCharsMaterialized = 0;
    spawnedProcessWorkCounters.shapeCharsClassified = 0;
  },
};

type AgentTerminalResultStatus = 'success' | 'failure';

interface FinalizeProcessOptions {
  preserveForceKillTimer?: boolean;
}

export interface LocalSpawnedProcessOptions extends SpawnedProcessRunOptions {
  spillAfterChars?: number;
  createRecordStore?: RecordStoreFactory;
  onSpawn?: (pid: number) => void;
  resourceMonitor?: ExecutionResourceMonitor;
  onProcessCleanup?: (cleanup: Promise<void>) => void;
  outputGate?: SpawnedProcessOutputGate;
}

export interface SpawnedProcessOutputGate {
  congested(): boolean;
  onceDrained(listener: () => void): void;
}

function retreatFromSurrogateSplit(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const before = text.charCodeAt(index - 1);
  const at = text.charCodeAt(index);
  const isHighSurrogate = before >= 0xd800 && before <= 0xdbff;
  const isLowSurrogate = at >= 0xdc00 && at <= 0xdfff;
  return isHighSurrogate && isLowSurrogate ? index - 1 : index;
}

export class SecretValueRedactor {
  private readonly values: string[];
  private readonly structuredValues: string[];
  private readonly holdbackSize: number;
  private buffer = '';
  private store: RecordStore | undefined;
  private spillHead = '';
  private spillShape: JsonDocumentStart = 'undecided';
  private spillTail = '';
  private completion: StoredLineCompletion | undefined;
  private runningCompletions = 0;
  private completionStore: RecordStore | undefined;
  private pendingDrain: Promise<void> | undefined;
  private deferredStore:
    | {
        store: RecordStore;
        terminator: string;
        head: string;
        tail: string;
        shape: JsonDocumentStart;
        raw: boolean;
      }
    | undefined;
  private readonly pendingSegments: string[] = [];
  private pendingLength = 0;
  private pendingScannedSegments = 0;
  private pendingJoined: string | undefined = '';
  private lineIsRaw = false;
  private deferredLine = '';
  private pendingShape: JsonDocumentStart = 'undecided';
  private pendingShapeSegments = 0;
  private readonly multilineByFirstChar = new Map<string, string[]>();
  private readonly multilineWindow: number;
  private inOpenMatch = false;
  private openMatchConfirmedEnd = 0;
  private readonly decoder = new StringDecoder('utf8');
  private readonly inputPairs = new SurrogatePairGuard();

  takePendingCompletion(): StoredLineCompletion | undefined {
    const pending = this.completion;
    this.completion = undefined;
    this.completionStore = undefined;
    return pending;
  }

  get hasStoredWork(): boolean {
    return (
      this.store !== undefined ||
      this.deferredStore !== undefined ||
      this.completion !== undefined
    );
  }

  async disposeStorage(): Promise<void> {
    const store = this.store;
    const deferred = this.deferredStore;
    const unclaimed = this.completionStore;
    this.store = undefined;
    this.deferredStore = undefined;
    this.completion = undefined;
    this.completionStore = undefined;
    this.spillHead = '';
    this.spillShape = 'undecided';
    this.spillTail = '';
    if (store) await store.dispose();
    if (deferred) await deferred.store.dispose();
    if (unclaimed) await unclaimed.dispose();
  }

  constructor(
    values: readonly string[],
    private readonly spillAfterChars: number = RETAINED_LINE_SPILL_CHARS,
    private readonly createRecordStore: RecordStoreFactory = (
      after,
      label,
    ): RecordStore => new SpillingRecordStore(after, label),
  ) {
    this.values = Array.from(
      new Set(
        withJsonEscapedVariants(values.filter((value) => value.length >= 6)),
      ),
    ).sort((left, right) => right.length - left.length);
    let longestMultiline = 0;
    for (const value of this.values) {
      if (!value.includes('\n')) continue;
      longestMultiline = Math.max(longestMultiline, value.length);
      const first = value.charAt(0);
      const bucket = this.multilineByFirstChar.get(first);
      if (bucket) bucket.push(value);
      else this.multilineByFirstChar.set(first, [value]);
    }
    this.multilineWindow = longestMultiline === 0 ? 0 : longestMultiline - 1;
    this.structuredValues = Array.from(new Set(values));
    this.holdbackSize =
      this.values.length === 0 ? 0 : (this.values[0]?.length ?? 0) - 1;
  }

  redactChunk(chunk: Buffer | string): string {
    const text =
      typeof chunk === 'string'
        ? this.inputPairs.take(chunk)
        : this.decoder.write(chunk);
    if (this.values.length === 0) return text;
    if (this.completionInProgress) {
      this.appendPending(text);
      return '';
    }
    return this.assembleLines(text, false);
  }

  get completionInProgress(): boolean {
    return this.completion !== undefined || this.runningCompletions > 0;
  }

  flush(): string {
    const tail = this.inputPairs.flush() + this.decoder.end();
    if (this.values.length === 0) {
      const rest = this.pendingText() + tail;
      this.resetPending();
      return rest;
    }
    return this.assembleLines(tail, true);
  }

  private appendPending(text: string): void {
    if (text.length === 0) return;
    const lastIndex = this.pendingSegments.length - 1;
    const last = this.pendingSegments[lastIndex];
    if (
      last !== undefined &&
      last.length < COALESCE_SEGMENT_CHARS &&
      lastIndex >= this.pendingScannedSegments &&
      lastIndex >= this.pendingShapeSegments
    ) {
      this.pendingSegments[lastIndex] = last + text;
    } else {
      this.pendingSegments.push(text);
    }
    this.pendingLength += text.length;
    this.pendingJoined = undefined;
  }

  private appendToStore(text: string): void {
    const store = this.store;
    if (!store) return;
    if (this.spillShape === 'undecided') {
      this.spillShape = classifyJsonDocumentStart(text);
      spawnedProcessWorkCounters.shapeCharsClassified += text.length;
    }
    const keep = this.multilineWindow + this.holdbackSize + 2;
    if (this.spillHead.length < keep)
      this.spillHead = (this.spillHead + text).slice(0, keep);
    this.spillTail = (this.spillTail + text).slice(-keep);
    const accepted = store.append(text);
    const settling = store.settling();
    if ((accepted && !settling) || this.pendingDrain) return;
    const drain = settling
      ? settling.then(() => (accepted ? undefined : store.whenDrained()))
      : store.whenDrained();
    void drain.catch(() => undefined);
    this.pendingDrain = drain;
  }

  takePendingDrain(): Promise<void> | undefined {
    const pending = this.pendingDrain;
    this.pendingDrain = undefined;
    return pending;
  }

  private moveScannedToStore(): void {
    if (this.pendingScannedSegments === 0) return;
    const moving = this.pendingSegments.splice(0, this.pendingScannedSegments);
    this.pendingScannedSegments = 0;
    this.pendingShapeSegments = 0;
    this.pendingJoined = undefined;
    let moved = 0;
    for (const segment of moving) moved += segment.length;
    this.pendingLength -= moved;
    this.store ??= this.createRecordStore(this.spillAfterChars, 'line');
    this.appendToStore(moving.join(''));
  }

  private beginStoredCompletion(
    held: {
      store: RecordStore;
      terminator: string;
      head: string;
      tail: string;
      shape: JsonDocumentStart;
      raw: boolean;
    },
    following: string,
    trailing: string,
    final: boolean,
  ): void {
    const routeRaw =
      held.raw ||
      held.shape !== 'json' ||
      this.crossBoundaryMatchReaches(held.head) ||
      this.crossBoundaryFromLine(held.tail, following);
    this.completionStore = held.store;
    this.completion = async (emit: (text: string) => void): Promise<void> => {
      this.runningCompletions += 1;
      try {
        if (!routeRaw) {
          let drained = false;
          const structural = (text: string): void => {
            if (!drained) {
              drained = true;
              const carried = this.drainRaw(true);
              if (carried.length > 0) emit(carried);
            }
            emit(text);
          };
          const masked = await redactRecordFromSource(
            { chunks: () => held.store.replay() },
            this.structuredValues,
            structural,
          );
          if (masked) {
            if (!drained) {
              const carried = this.drainRaw(true);
              if (carried.length > 0) emit(carried);
            }
            emit(held.terminator);
            if (trailing.length > 0) emit(this.redactRaw(trailing));
            if (final) emit(this.drainRaw(true));
            return;
          }
        }
        for await (const chunk of held.store.replay())
          emit(this.redactRaw(chunk));
        emit(this.redactRaw(held.terminator));
        if (trailing.length > 0) emit(this.redactRaw(trailing));
        if (final) emit(this.drainRaw(true));
      } finally {
        this.runningCompletions -= 1;
        await held.store.dispose();
      }
    };
  }

  private settleStoredRecord(final: boolean): void {
    const held = this.deferredStore;
    if (!held) return;
    if (!final && this.pendingLength < this.multilineWindow) return;
    this.deferredStore = undefined;
    const trailing = final ? this.pendingText() : '';
    if (final) this.resetPending();
    this.beginStoredCompletion(
      held,
      final ? trailing : this.pendingPrefix(this.multilineWindow),
      trailing,
      final,
    );
  }

  private resetPending(): void {
    this.pendingSegments.length = 0;
    this.pendingLength = 0;
    this.pendingScannedSegments = 0;
    this.pendingShape = 'undecided';
    this.pendingShapeSegments = 0;
    this.pendingJoined = '';
  }

  private pendingText(): string {
    if (this.pendingJoined === undefined) {
      this.pendingJoined = this.pendingSegments.join('');
      spawnedProcessWorkCounters.pendingCharsMaterialized +=
        this.pendingJoined.length;
    }
    return this.pendingJoined;
  }

  private pendingPrefix(maxChars: number): string {
    if (maxChars >= this.pendingLength) return this.pendingText();
    let out = '';
    for (const segment of this.pendingSegments) {
      out += segment;
      if (out.length >= maxChars) break;
    }
    const prefix = out.length > maxChars ? out.slice(0, maxChars) : out;
    spawnedProcessWorkCounters.pendingCharsMaterialized += prefix.length;
    return prefix;
  }

  private pendingDocumentShape(): JsonDocumentStart {
    if (this.pendingShape !== 'undecided') return this.pendingShape;
    let examined = 0;
    while (this.pendingShapeSegments < this.pendingSegments.length) {
      const segment = this.pendingSegments[this.pendingShapeSegments] ?? '';
      const shape = classifyJsonDocumentStart(segment);
      examined += segment.length;
      if (shape !== 'undecided') {
        this.pendingShape = shape;
        break;
      }
      this.pendingShapeSegments += 1;
    }
    spawnedProcessWorkCounters.shapeCharsClassified += examined;
    return this.pendingShape;
  }

  private assembleLines(text: string, final: boolean): string {
    let output = '';
    this.appendPending(text);
    if (this.deferredStore) {
      this.settleStoredRecord(final);
      return output;
    }
    if (this.deferredLine !== '') {
      const line = this.deferredLine;
      const haveContext = final || this.pendingLength >= this.multilineWindow;
      if (!haveContext) return output;
      this.deferredLine = '';
      if (
        this.crossBoundaryFromLine(
          line,
          this.pendingPrefix(this.multilineWindow),
        )
      ) {
        output += this.redactRaw(line);
      } else {
        output += this.emitLine(line, true);
      }
    }
    for (;;) {
      let found = -1;
      let foundSegment = -1;
      for (
        let index = this.pendingScannedSegments;
        index < this.pendingSegments.length;
        index += 1
      ) {
        const at = (this.pendingSegments[index] ?? '').indexOf('\n');
        if (at !== -1) {
          found = at;
          foundSegment = index;
          break;
        }
        this.pendingScannedSegments = index + 1;
      }
      if (found === -1) {
        if (
          this.pendingLength + (this.store?.length ?? 0) >=
          this.spillAfterChars
        )
          this.moveScannedToStore();
        break;
      }
      if (this.store) {
        const segment = this.pendingSegments[foundSegment] ?? '';
        const upTo =
          this.pendingSegments.slice(0, foundSegment).join('') +
          segment.slice(0, found + 1);
        const terminator = upTo.endsWith('\r\n') ? '\r\n' : '\n';
        const body = upTo.slice(0, upTo.length - terminator.length);
        const remainder = [
          segment.slice(found + 1),
          ...this.pendingSegments.slice(foundSegment + 1),
        ].join('');
        if (body.length > 0) this.appendToStore(body);
        this.deferredStore = {
          store: this.store,
          terminator,
          head: this.spillHead,
          shape: this.spillShape,
          tail: this.spillTail + terminator,
          raw: this.lineIsRaw,
        };
        this.pendingSegments.length = 0;
        this.pendingLength = 0;
        this.pendingScannedSegments = 0;
        this.pendingShape = 'undecided';
        this.pendingShapeSegments = 0;
        this.pendingJoined = '';
        this.store = undefined;
        this.spillHead = '';
        this.spillShape = 'undecided';
        this.spillTail = '';
        this.lineIsRaw = false;
        if (remainder.length > 0) this.appendPending(remainder);
        this.settleStoredRecord(final);
        return output;
      }
      const segment = this.pendingSegments[foundSegment] ?? '';
      const head = this.pendingSegments.slice(0, foundSegment);
      head.push(segment.slice(0, found + 1));
      const line = head.join('');
      spawnedProcessWorkCounters.pendingCharsMaterialized += line.length;
      const remainder = this.pendingSegments.slice(foundSegment + 1);
      const tailOfSegment = segment.slice(found + 1);
      this.resetPending();
      if (tailOfSegment.length > 0) this.appendPending(tailOfSegment);
      for (const rest of remainder) this.appendPending(rest);
      output += this.closeLine(line, final);
      this.lineIsRaw = false;
      if (this.deferredLine !== '') return output;
    }
    if (final) {
      if (this.store) {
        const tail = this.pendingText();
        if (tail.length > 0) this.appendToStore(tail);
        const held = {
          store: this.store,
          terminator: '',
          head: this.spillHead,
          shape: this.spillShape,
          tail: this.spillTail,
          raw: this.lineIsRaw,
        };
        this.resetPending();
        this.store = undefined;
        this.spillHead = '';
        this.spillShape = 'undecided';
        this.spillTail = '';
        this.lineIsRaw = false;
        this.beginStoredCompletion(held, '', '', true);
        return output;
      }
      output += this.closeLine(this.pendingText(), true);
      this.resetPending();
      this.lineIsRaw = false;
      return output + this.drainRaw(true);
    }
    if (this.pendingLength === 0) return output;
    if (this.lineIsRaw) {
      output += this.redactRaw(this.pendingText());
      this.resetPending();
      return output;
    }
    const shape = this.pendingDocumentShape();
    if (shape === 'other') {
      output += this.redactRaw(this.pendingText());
      this.resetPending();
      this.lineIsRaw = true;
      return output;
    }
    if (shape === 'undecided') {
      if (this.pendingLength >= MAX_UNDECIDED_WHITESPACE_CHARS) {
        output += this.redactRaw(this.pendingText());
        this.resetPending();
      }
      return output;
    }
    return output;
  }

  private closeLine(line: string, final: boolean): string {
    return this.lineIsRaw ? this.redactRaw(line) : this.emitLine(line, final);
  }

  private crossBoundaryMatchReaches(nextText: string): boolean {
    if (this.values.length === 0) return false;
    if (this.buffer.length === 0 && !this.inOpenMatch) return false;
    spawnedProcessWorkCounters.boundaryProbes += 1;
    const boundary = this.buffer.length;
    const probe = this.buffer + nextText.slice(0, this.holdbackSize + 1);
    for (const value of this.values) {
      const from = Math.max(0, boundary - value.length + 1);
      const index = probe.indexOf(value, from);
      if (index !== -1 && index < boundary) return true;
    }
    return false;
  }

  private tailMayStartMultilineValue(line: string): boolean {
    if (this.multilineWindow === 0) return false;
    spawnedProcessWorkCounters.boundaryProbes += 1;
    const window = Math.min(line.length, this.multilineWindow);
    for (let offset = 1; offset <= window; offset += 1) {
      const start = line.length - offset;
      const candidates = this.multilineByFirstChar.get(line.charAt(start));
      if (!candidates) continue;
      const suffix = line.slice(start);
      for (const value of candidates) {
        if (value.length > suffix.length && value.startsWith(suffix))
          return true;
      }
    }
    return false;
  }

  private crossBoundaryFromLine(line: string, following: string): boolean {
    if (this.values.length === 0) return false;
    spawnedProcessWorkCounters.boundaryProbes += 1;
    const boundary = Math.min(line.length, this.multilineWindow + 1);
    const probe =
      line.slice(line.length - boundary) +
      following.slice(0, this.multilineWindow + 1);
    for (const value of this.values) {
      const from = Math.max(0, boundary - value.length + 1);
      const index = probe.indexOf(value, from);
      if (index !== -1 && index < boundary) return true;
    }
    return false;
  }

  private emitLine(line: string, final: boolean): string {
    if (line.length === 0) return '';
    let body = line;
    let terminator = '';
    if (body.endsWith('\n')) {
      body = body.slice(0, -1);
      terminator = '\n';
      if (body.endsWith('\r')) {
        body = body.slice(0, -1);
        terminator = '\r\n';
      }
    }
    if (classifyJsonDocumentStart(body) !== 'json') return this.redactRaw(line);
    const forward = line + this.pendingPrefix(this.holdbackSize + 1);
    if (
      this.crossBoundaryMatchReaches(forward) ||
      this.crossBoundaryFromLine(line, this.pendingPrefix(this.multilineWindow))
    )
      return this.redactRaw(line);
    const undecidedFromLine =
      this.pendingLength < this.multilineWindow &&
      this.tailMayStartMultilineValue(line);
    const undecidedFromHoldback =
      forward.length < this.multilineWindow + 1 &&
      this.tailMayStartMultilineValue(this.buffer);
    if (!final && (undecidedFromLine || undecidedFromHoldback)) {
      this.deferredLine = line;
      return '';
    }
    const structured = redactJsonPreservingFormat(body, this.structuredValues);
    if (structured === null) return this.redactRaw(line);
    return this.drainRaw(true) + structured + terminator;
  }

  private redactRaw(text: string): string {
    if (text.length === 0) return '';
    this.buffer += text;
    return this.drain(false);
  }

  private drainRaw(final: boolean): string {
    if (this.buffer.length === 0 && !this.inOpenMatch) return '';
    return this.drain(final);
  }

  private drain(final: boolean): string {
    let cursor = 0;
    let output = '';
    let deferred = false;
    const nextIndexCache = new Map<
      string,
      { index: number; searchedFrom: number }
    >();
    const nextIndexAtOrAfter = (value: string, from: number): number => {
      const cached = nextIndexCache.get(value);
      if (cached && from >= cached.searchedFrom) {
        if (cached.index === -1) return -1;
        if (cached.index >= from) return cached.index;
      }
      const found = this.buffer.indexOf(value, from);
      nextIndexCache.set(value, { index: found, searchedFrom: from });
      return found;
    };

    for (;;) {
      let match: { start: number; end: number } | null;
      if (this.inOpenMatch) {
        match = { start: cursor, end: this.openMatchConfirmedEnd };
      } else {
        match = null;
        for (const value of this.values) {
          const start = nextIndexAtOrAfter(value, cursor);
          if (start === -1) continue;
          if (match === null || start < match.start) {
            match = { start, end: start + value.length };
          }
        }
        if (match === null) break;
      }

      const boundary = final
        ? this.buffer.length
        : Math.max(0, this.buffer.length - this.holdbackSize);

      if (!this.inOpenMatch && match.start >= boundary) break;

      match = extendMatchToFurthestOverlap(
        this.values,
        match,
        nextIndexAtOrAfter,
      );

      if (match.end > boundary) {
        if (!this.inOpenMatch) {
          output += this.buffer.slice(cursor, match.start);
        }
        this.inOpenMatch = true;
        cursor = retreatFromSurrogateSplit(
          this.buffer,
          Math.max(match.start, match.end - this.holdbackSize),
        );
        this.openMatchConfirmedEnd = match.end - cursor;
        deferred = true;
        break;
      }

      output += this.inOpenMatch
        ? '***'
        : this.buffer.slice(cursor, match.start) + '***';
      this.inOpenMatch = false;
      cursor = match.end;
    }

    if (!deferred) {
      if (final) {
        output += this.buffer.slice(cursor);
        cursor = this.buffer.length;
      } else if (!this.inOpenMatch) {
        const safeEnd = retreatFromSurrogateSplit(
          this.buffer,
          Math.max(cursor, this.buffer.length - this.holdbackSize),
        );
        output += this.buffer.slice(cursor, safeEnd);
        cursor = safeEnd;
      }
    }
    this.buffer = this.buffer.slice(cursor);
    return output;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAgentTerminalResultLine(
  line: string,
): AgentTerminalResultStatus | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.type !== 'result') return undefined;

  const subtype =
    typeof parsed.subtype === 'string' ? parsed.subtype : undefined;
  if (subtype) return subtype === 'success' ? 'success' : 'failure';
  return parsed.is_error === false ? 'success' : 'failure';
}

async function readOutputMap(
  filePath: string,
): Promise<Record<string, string>> {
  try {
    return parseOutputFile(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return {};
    throw error;
  }
}

export async function runSpawnedProcessLocally(
  processSpec: SpawnedProcessSpec,
  options: LocalSpawnedProcessOptions,
): Promise<SpawnedProcessResult> {
  if (options.signal.aborted) {
    return {
      status: 'cancelled',
      conclusion: 'cancelled',
      outcome: 'cancelled',
      outputs: {},
      dynamic_env: {},
      log_file: options.logFile,
    };
  }

  return new Promise((resolve) => {
    const logStream = fs.createWriteStream(options.logFile, { flags: 'a' });
    const logStreamFinished = finished(logStream);
    let settled = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let resolveProcessCleanup: (() => void) | undefined;
    let agentTerminalTimer: NodeJS.Timeout | undefined;
    let agentTerminalLineBuffer = '';
    const timers: { timeout?: NodeJS.Timeout } = {};
    let child: ReturnType<typeof spawn> | undefined;
    let resourceHandle: { unregister(): void } | null = null;
    const spillAfterChars =
      options.spillAfterChars ?? RETAINED_LINE_SPILL_CHARS;
    const stdoutRedactor = new SecretValueRedactor(
      options.secretValues ?? [],
      spillAfterChars,
      options.createRecordStore,
    );
    const stderrRedactor = new SecretValueRedactor(
      options.secretValues ?? [],
      spillAfterChars,
      options.createRecordStore,
    );
    let redactionFailure: Error | undefined;
    const pauseReasons = new Set<string>();
    let terminating = false;
    const beginTermination = (): void => {
      terminating = true;
      pauseReasons.clear();
      child?.stdout?.resume();
      child?.stderr?.resume();
    };
    const holdChild = (reason: string): void => {
      if (terminating) return;
      pauseReasons.add(reason);
      child?.stdout?.pause();
      child?.stderr?.pause();
    };
    const releaseChild = (reason: string): void => {
      pauseReasons.delete(reason);
      if (pauseReasons.size > 0) return;
      child?.stdout?.resume();
      child?.stderr?.resume();
    };
    const pairGuards: Record<'stdout' | 'stderr', SurrogatePairGuard> = {
      stdout: new SurrogatePairGuard(),
      stderr: new SurrogatePairGuard(),
    };
    let outputSealed = false;
    const storedInFlight: Record<'stdout' | 'stderr', number> = {
      stdout: 0,
      stderr: 0,
    };
    const endedAtRecord: Record<'stdout' | 'stderr', boolean> = {
      stdout: false,
      stderr: false,
    };
    const acceptsOutput = (
      stream: 'stdout' | 'stderr',
      redactor: SecretValueRedactor,
    ): boolean => {
      if (outputSealed || endedAtRecord[stream]) return false;
      if (
        terminating &&
        (storedInFlight[stream] > 0 ||
          redactor.completionInProgress ||
          redactor.hasStoredWork)
      ) {
        endedAtRecord[stream] = true;
        return false;
      }
      return true;
    };
    const writeOut = (stream: 'stdout' | 'stderr', text: string): void => {
      if (outputSealed || text.length === 0) return;
      const safe = pairGuards[stream].take(text);
      if (safe.length === 0) return;
      applyOutputBackpressure(logStream.write(safe));
      options.onOutput?.(stream, safe);
      applyGateBackpressure();
    };
    const flushPairGuards = (): void => {
      for (const stream of ['stdout', 'stderr'] as const) {
        const trailing = pairGuards[stream].flush();
        if (trailing.length === 0) continue;
        logStream.write(trailing);
        options.onOutput?.(stream, trailing);
      }
    };
    let gateHeld = false;
    const applyGateBackpressure = (): void => {
      const gate = options.outputGate;
      if (!gate || !child || gateHeld || !gate.congested()) return;
      gateHeld = true;
      holdChild('output-gate');
      gate.onceDrained(() => {
        gateHeld = false;
        releaseChild('output-gate');
      });
    };
    let logSinkHeld = false;
    const applyOutputBackpressure = (queueAccepted: boolean): void => {
      if (queueAccepted || !child || logSinkHeld) return;
      logSinkHeld = true;
      holdChild('log-sink');
      logStream.once('drain', () => {
        logSinkHeld = false;
        releaseChild('log-sink');
      });
    };
    let storedDrains: Promise<void> = Promise.resolve();
    let deadlineAt = Number.POSITIVE_INFINITY;
    const drainStorageWrites = (
      redactor: SecretValueRedactor,
      stream: 'stdout' | 'stderr',
    ): void => {
      const pending = redactor.takePendingDrain();
      if (!pending) return;
      const reason = `storage-${stream}`;
      holdChild(reason);
      const settle = pending
        .catch((error: unknown) => {
          redactionFailure ??=
            error instanceof Error ? error : new Error(String(error));
        })
        .finally(() => {
          releaseChild(reason);
        });
      storedDrains = storedDrains.then(() => settle);
    };
    const drainStored = (
      redactor: SecretValueRedactor,
      stream: 'stdout' | 'stderr',
    ): void => {
      drainStorageWrites(redactor, stream);
      const pending = redactor.takePendingCompletion();
      if (!pending) return;
      const reason = `stored-${stream}`;
      holdChild(reason);
      storedInFlight[stream] += 1;
      const settle = pending((text) => {
        writeOut(stream, text);
      })
        .catch((error: unknown) => {
          redactionFailure ??=
            error instanceof Error ? error : new Error(String(error));
        })
        .finally(() => {
          storedInFlight[stream] -= 1;
          releaseChild(reason);
        });
      storedDrains = storedDrains.then(() => settle);
    };
    const guardRedaction = (redact: () => string): string => {
      if (redactionFailure) return '';
      try {
        return redact();
      } catch (error) {
        redactionFailure =
          error instanceof Error ? error : new Error(String(error));
        if (child && child.exitCode === null && child.signalCode === null) {
          killChildProcessGroup(child, 'SIGTERM');
          scheduleForceKill(child);
        }
        return '';
      }
    };
    const completeProcessCleanup = (): void => {
      resolveProcessCleanup?.();
      resolveProcessCleanup = undefined;
    };
    const beginProcessCleanup = (): void => {
      if (resolveProcessCleanup) return;
      const cleanup = new Promise<void>((resolve) => {
        resolveProcessCleanup = resolve;
      });
      options.onProcessCleanup?.(cleanup);
    };
    const scheduleForceKill = (
      target: ReturnType<typeof spawn>,
      forceKillOptions?: { unref?: boolean },
    ): void => {
      if (forceKillTimer) return;
      beginProcessCleanup();
      forceKillTimer = setTimeout(() => {
        forceKillTimer = undefined;
        killChildProcessGroup(target, 'SIGKILL');
        completeProcessCleanup();
      }, FORCE_KILL_DELAY_MS);
      if (forceKillOptions?.unref) forceKillTimer.unref?.();
    };

    const onAbort = (): void => {
      if (!child) return;
      beginTermination();
      killChildProcessGroup(child, 'SIGTERM');
      scheduleForceKill(child);
    };

    const finalize = async (
      partial: Omit<
        SpawnedProcessResult,
        'outputs' | 'dynamic_env' | 'log_file'
      >,
      finalizeOptions?: FinalizeProcessOptions,
    ): Promise<void> => {
      if (settled) return;
      settled = true;
      if (timers.timeout) clearTimeout(timers.timeout);
      if (forceKillTimer && !finalizeOptions?.preserveForceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
        completeProcessCleanup();
      }
      if (agentTerminalTimer) clearTimeout(agentTerminalTimer);
      options.signal.removeEventListener('abort', onAbort);
      child?.stdout?.unpipe(logStream);
      child?.stderr?.unpipe(logStream);
      let abandon =
        partial.status === 'cancelled' || timedOut || options.signal.aborted;
      let abandonedAs: 'cancelled' | 'timeout' | undefined;
      let stopWatching: () => void = () => undefined;
      const abandonment = new Promise<'cancelled' | 'timeout'>((resolve) => {
        const onCancel = (): void => {
          resolve('cancelled');
        };
        options.signal.addEventListener('abort', onCancel, { once: true });
        const budget = setTimeout(
          () => {
            resolve('timeout');
          },
          Math.max(0, Math.min(deadlineAt - Date.now(), 2_147_483_647)),
        );
        stopWatching = (): void => {
          clearTimeout(budget);
          options.signal.removeEventListener('abort', onCancel);
        };
      });
      const untilAbandoned = async (
        work: Promise<unknown>,
      ): Promise<boolean> => {
        if (abandon) return false;
        const winner = await Promise.race([
          work.then(
            () => 'done' as const,
            () => 'done' as const,
          ),
          abandonment,
        ]);
        if (winner === 'done') return true;
        abandon = true;
        abandonedAs = winner;
        return false;
      };
      const streams = [
        [stdoutRedactor, 'stdout'],
        [stderrRedactor, 'stderr'],
      ] as const;
      const sweepStoredRecords = async (): Promise<void> => {
        for (const [redactor, stream] of streams) {
          if (abandon) return;
          const pending = redactor.takePendingCompletion();
          if (!pending) continue;
          storedInFlight[stream] += 1;
          const run = pending((text) => {
            writeOut(stream, text);
          })
            .catch((error: unknown) => {
              if (abandon) return;
              redactionFailure ??=
                error instanceof Error ? error : new Error(String(error));
            })
            .finally(() => {
              storedInFlight[stream] -= 1;
            });
          if (!(await untilAbandoned(run))) trackLateStorageCleanup(run);
        }
      };
      if (await untilAbandoned(storedDrains.catch(() => undefined)))
        await sweepStoredRecords();
      for (const [redactor, stream] of streams) {
        if (
          abandon &&
          (endedAtRecord[stream] ||
            storedInFlight[stream] > 0 ||
            redactor.hasStoredWork)
        )
          continue;
        writeOut(
          stream,
          guardRedaction(() => redactor.flush()),
        );
      }
      await sweepStoredRecords();
      if (!abandon) flushPairGuards();
      outputSealed = true;
      logStream.end();
      try {
        await logStreamFinished;
      } catch {}
      const disposal = Promise.all([
        storedDrains.catch(() => undefined),
        stdoutRedactor.disposeStorage(),
        stderrRedactor.disposeStorage(),
      ]);
      trackLateStorageCleanup(disposal);
      if (!abandon) await Promise.race([disposal, abandonment]);
      stopWatching();
      if (abandonedAs === 'timeout')
        partial = {
          ...partial,
          status: 'failure',
          conclusion: 'failure',
          outcome: 'failure',
          error: `Step timed out after ${options.timeout_minutes} minute(s)`,
        };
      else if (abandonedAs === 'cancelled')
        partial = {
          ...partial,
          status: 'cancelled',
          conclusion: 'cancelled',
          outcome: 'cancelled',
        };
      resourceHandle?.unregister();

      let outputs: Record<string, string> = {};
      let dynamic_env: Record<string, string> = {};
      let outputReadFailure: Error | undefined;
      try {
        [outputs, dynamic_env] = await Promise.all([
          readOutputMap(options.outputFile),
          readOutputMap(options.envFile),
        ]);
      } catch (error) {
        outputs = {};
        dynamic_env = {};
        outputReadFailure =
          error instanceof Error ? error : new Error(String(error));
      }
      const requiredFailure = redactionFailure ?? outputReadFailure;
      if (requiredFailure) {
        resolve({
          ...partial,
          status: partial.status === 'cancelled' ? 'cancelled' : 'failure',
          exit_code: partial.exit_code ?? 1,
          error: requiredFailure.message,
          outputs,
          dynamic_env,
          log_file: options.logFile,
        });
        return;
      }
      resolve({
        ...partial,
        outputs,
        dynamic_env,
        log_file: options.logFile,
      });
    };

    const scheduleAgentTerminalWatchdog = (
      status: AgentTerminalResultStatus,
    ): void => {
      if (
        !child ||
        settled ||
        agentTerminalTimer ||
        options.agentTerminalResultGraceMs === undefined
      ) {
        return;
      }
      agentTerminalTimer = setTimeout(() => {
        void (async (): Promise<void> => {
          if (!child || settled) return;
          const outputs = await readOutputMap(options.outputFile).catch(
            (): Record<string, string> => ({}),
          );
          const hasActionOutputs = Object.keys(outputs).length > 0;
          killChildProcessGroup(child, 'SIGTERM');
          scheduleForceKill(child, { unref: true });

          if (status === 'success' && hasActionOutputs) {
            await finalize(
              {
                status: 'success',
                conclusion: 'success',
                outcome: 'success',
                exit_code: 0,
              },
              { preserveForceKillTimer: true },
            );
            return;
          }
          await finalize(
            {
              status: 'failure',
              conclusion: 'failure',
              outcome: 'failure',
              error:
                status === 'success'
                  ? `Agent emitted a terminal result but did not exit within ${options.agentTerminalResultGraceMs} ms before writing action outputs`
                  : `Agent emitted a terminal error result but did not exit within ${options.agentTerminalResultGraceMs} ms`,
            },
            { preserveForceKillTimer: true },
          );
        })();
      }, options.agentTerminalResultGraceMs);
      agentTerminalTimer.unref?.();
    };

    const observeAgentTerminalOutput = (chunk: Buffer | string): void => {
      if (
        options.agentTerminalResultGraceMs === undefined ||
        agentTerminalTimer
      ) {
        return;
      }
      agentTerminalLineBuffer +=
        typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = agentTerminalLineBuffer.split(/\r?\n/);
      agentTerminalLineBuffer = lines.pop() ?? '';
      if (agentTerminalLineBuffer.length > 16_384) {
        agentTerminalLineBuffer = agentTerminalLineBuffer.slice(-16_384);
      }
      for (const line of lines) {
        const status = parseAgentTerminalResultLine(line);
        if (status) {
          scheduleAgentTerminalWatchdog(status);
          break;
        }
      }
    };

    try {
      const spawnSpec = wrapWindowsCommandShim(processSpec);
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: options.cwd,
        env: { ...options.env, ...processSpec.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: hostOperatingSystem() !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      void finalize({
        status: 'failure',
        conclusion: 'failure',
        outcome: 'failure',
        exit_code: 1,
        error: String(error),
        failure_origin: 'spawn',
        failure_code: executionFailureCode(error),
      });
      return;
    }

    if (typeof child.pid === 'number') {
      options.onSpawn?.(child.pid);
    }
    resourceHandle =
      typeof child.pid === 'number' && options.resource
        ? (options.resourceMonitor?.registerProcess({
            id: `pipeline-step:${options.resource.executionId}:${options.resource.jobId}:${options.resource.stepId}:${String(options.resource.attempt)}:${String(child.pid)}`,
            groupId: 'pipelines',
            kind: 'pipeline-step',
            label: options.resource.label,
            pid: child.pid,
            processGroupId: child.pid,
            startedAt: new Date().toISOString(),
            metadata: {
              type: 'pipeline',
              pipeline: {
                executionId: options.resource.executionId,
                pipelineId: options.resource.pipelineId,
                pipelineName: options.resource.pipelineName,
                jobId: options.resource.jobId,
                stepId: options.resource.stepId,
                attempt: options.resource.attempt,
                iteration: options.resource.iteration,
              },
            },
          }) ?? null)
        : null;

    deadlineAt = Date.now() + options.timeout_minutes * 60_000;
    timers.timeout = setTimeout(() => {
      if (!child) return;
      timedOut = true;
      beginTermination();
      killChildProcessGroup(child, 'SIGTERM');
      scheduleForceKill(child);
    }, options.timeout_minutes * 60_000);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      observeAgentTerminalOutput(chunk);
      if (!acceptsOutput('stdout', stdoutRedactor)) return;
      const text = guardRedaction(() => stdoutRedactor.redactChunk(chunk));
      writeOut('stdout', text);
      drainStored(stdoutRedactor, 'stdout');
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (!acceptsOutput('stderr', stderrRedactor)) return;
      const text = guardRedaction(() => stderrRedactor.redactChunk(chunk));
      writeOut('stderr', text);
      drainStored(stderrRedactor, 'stderr');
    });

    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();

    child.on('error', async (error) => {
      await finalize({
        status: options.signal.aborted ? 'cancelled' : 'failure',
        conclusion: options.signal.aborted ? 'cancelled' : 'failure',
        outcome: options.signal.aborted ? 'cancelled' : 'failure',
        error: String(error),
        ...(!options.signal.aborted && {
          failure_origin: 'spawn',
          failure_code: executionFailureCode(error),
        }),
      });
    });
    child.on('close', async (code) => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
      completeProcessCleanup();
      if (options.signal.aborted) {
        await finalize({
          status: 'cancelled',
          conclusion: 'cancelled',
          outcome: 'cancelled',
        });
      } else if (timedOut) {
        await finalize({
          status: 'failure',
          conclusion: 'failure',
          outcome: 'failure',
          error: `Step timed out after ${options.timeout_minutes} minute(s)`,
          exit_code: code ?? undefined,
        });
      } else if (code === 0) {
        await finalize({
          status: 'success',
          conclusion: 'success',
          outcome: 'success',
          exit_code: 0,
        });
      } else {
        await finalize({
          status: 'failure',
          conclusion: 'failure',
          outcome: 'failure',
          exit_code: code ?? undefined,
          error: `Process exited with code ${code ?? 'unknown'}`,
        });
      }
    });
  });
}
