import { constants, type Stats } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CORE_CHAT_TURN_RUN_AUDIT_FRAME_BYTES,
  CORE_CHAT_TURN_RUN_AUDIT_MAX_FRAMES,
  CORE_CHAT_TURN_RUN_AUDIT_PAGE_BYTES,
  CoreChatTurnRunAuditSchema,
  CoreChatTurnRunIdSchema,
  type CoreChatTurnRunAudit,
  type CoreChatTurnRunAuditFrame,
  type CoreChatTurnRunAuditFramesResult,
} from '@canopy/protocol/canopy-core';
import { isRecord } from '../type-guards';
import { renameWithRetry } from './delegation/private-storage';
import {
  outlineOf,
  type AuditFrame,
  type AuditFrameRole,
} from './turn-run-audit-outline';

export const CHAT_TURN_RUN_AUDIT_NAMESPACE = 'chat_turn_run_audit';

const DIRECTORY = 'chat-turn-run-audit';
const RECORD = 'run.json';
const VERSION = 1;
const SEGMENT = /^frames-(\d{12})\.jsonl$/;
const PIN_BYTES = 32 * 1024;
const RECORD_BYTES = 1024 * 1024;
const RENAME_ATTEMPTS = 6;
const APPEND_FLAGS =
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_CREAT |
  (constants.O_NOFOLLOW ?? 0);

export interface ChatTurnRunAuditLimits {
  readonly runBytes: number;
  readonly totalBytes: number;
  readonly segmentBytes: number;
  readonly runs: number;
  readonly ageMs: number;
}

export const CHAT_TURN_RUN_AUDIT_LIMITS: ChatTurnRunAuditLimits = {
  runBytes: 4 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  segmentBytes: 256 * 1024,
  runs: 2_000,
  ageMs: 30 * 24 * 60 * 60 * 1_000,
};

export type ChatTurnRunFacts = Omit<
  CoreChatTurnRunAudit,
  'lastFrame' | 'droppedFrames'
>;

export interface ChatTurnRunTrace {
  readonly attemptRef: string;
  readonly seenAtMs: number;
  readonly pausedMs: number;
}

export interface ChatTurnRunAuditStoreOptions {
  readonly dataRoot: string;
  readonly onError: (error: unknown, context: string) => void;
  readonly now: () => number;
  readonly isLive: (turnRunId: string) => boolean;
  readonly limits?: ChatTurnRunAuditLimits;
}

interface Segment {
  readonly first: number;
  last: number;
  count: number;
  bytes: number;
  closed?: true;
}

interface TakenFrame {
  readonly atMs: number;
  readonly pausedMs: number;
  readonly json: string;
  readonly cut?: true;
  readonly role?: AuditFrameRole;
}

interface StoredFrame extends TakenFrame {
  readonly sequence: number;
}

interface Pin {
  readonly sequence: number;
  readonly atMs: number;
  readonly json: string;
  apart?: true;
}

const PINS = ['start', 'first', 'last'] as const;
type Pins = Partial<Record<(typeof PINS)[number], Pin>>;

const FactsSchema = CoreChatTurnRunAuditSchema.omit({
  lastFrame: true,
  droppedFrames: true,
});

interface Run {
  facts: ChatTurnRunFacts;
  trace: ChatTurnRunTrace;
  lastFrame: number;
  readonly segments: Segment[];
  readonly pins: Pins;
  stripped: boolean;
}

interface Damaged {
  readonly bytes: number;
  readonly atMs: number;
}

const segmentName = (first: number): string =>
  `frames-${String(first).padStart(12, '0')}.jsonl`;

const lineOf = ({
  sequence,
  atMs,
  pausedMs,
  json,
  cut,
  role,
}: StoredFrame): string =>
  `{"sequence":${sequence},"atMs":${atMs}${pausedMs > 0 ? `,"pausedMs":${pausedMs}` : ''}${cut ? ',"cut":true' : ''}${role ? `,"role":"${role}"` : ''},"payload":${json}}`;

function frameOf(line: string): StoredFrame | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.sequence !== 'number' ||
    typeof parsed.atMs !== 'number' ||
    !isRecord(parsed.payload)
  )
    return undefined;
  const { sequence, atMs, pausedMs, cut, role, payload } = parsed;
  return {
    sequence,
    atMs,
    pausedMs: typeof pausedMs === 'number' ? pausedMs : 0,
    json: JSON.stringify(payload),
    ...(cut === true && { cut }),
    ...((role === 'start' || role === 'usage') && { role }),
  };
}

function pinOf(value: unknown): Pin | undefined {
  return isRecord(value) &&
    typeof value.sequence === 'number' &&
    typeof value.atMs === 'number' &&
    typeof value.json === 'string' &&
    isRecord(JSON.parse(value.json))
    ? { sequence: value.sequence, atMs: value.atMs, json: value.json }
    : undefined;
}

function pin(pins: Pins, frame: StoredFrame): Pin | undefined {
  if (
    !frame.role ||
    (frame.role === 'start' && pins.start) ||
    frame.sequence <= (pins.last?.sequence ?? 0)
  )
    return undefined;
  const payload: unknown = JSON.parse(frame.json);
  const outline = isRecord(payload) ? outlineOf(payload, PIN_BYTES) : undefined;
  if (!outline) return undefined;
  const kept: Pin = {
    sequence: frame.sequence,
    atMs: frame.atMs,
    json: outline.json,
  };
  if (frame.role === 'start') pins.start = kept;
  else {
    pins.first ??= kept;
    pins.last = kept;
  }
  return kept;
}

function apartOf(pins: Pins): Pin[] {
  const bySequence = new Map<number, Pin>();
  for (const name of PINS) {
    const kept = pins[name];
    if (kept?.apart) bySequence.set(kept.sequence, kept);
  }
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

function setApart(pins: Pins, gone: (sequence: number) => boolean): void {
  for (const name of PINS) {
    const kept = pins[name];
    if (kept && gone(kept.sequence)) kept.apart = true;
  }
}

const missing = (error: unknown): boolean =>
  isRecord(error) || error instanceof Error
    ? Reflect.get(error, 'code') === 'ENOENT'
    : false;

const sizeOf = ({ segments }: Run): number =>
  segments.reduce((sum, { bytes }) => sum + bytes, 0);

const unreadable = (): Error => new Error('An audit record could not be read.');

async function readText(path: string, maxBytes: number): Promise<string> {
  const stats = await lstat(path);
  if (!stats.isFile() || stats.size > maxBytes) throw unreadable();
  return readFile(path, 'utf8');
}

export interface ChatTurnRunAuditRecord {
  readonly run: CoreChatTurnRunAudit;
  readonly trace: ChatTurnRunTrace;
}

export class ChatTurnRunAuditStore {
  private readonly runs = new Map<string, Run>();
  private readonly damaged = new Map<string, Damaged>();
  private queue: Promise<unknown> = Promise.resolve();
  private loaded = false;
  private readonly incoming = new Map<string, TakenFrame[]>();
  private readonly limits: ChatTurnRunAuditLimits;

  public constructor(private readonly options: ChatTurnRunAuditStoreOptions) {
    this.limits = options.limits ?? CHAT_TURN_RUN_AUDIT_LIMITS;
  }

  public async settled(): Promise<void> {
    await this.queue;
  }

  public save(facts: ChatTurnRunFacts, trace: ChatTurnRunTrace): Promise<void> {
    return this.enqueue(async () => {
      const run = this.runs.get(facts.turnRunId);
      if (run) {
        run.facts = facts;
        run.trace = trace;
        await this.write(run);
        return;
      }
      const created: Run = {
        facts,
        trace,
        lastFrame: 0,
        segments: [],
        pins: {},
        stripped: false,
      };
      await mkdir(this.path(facts.turnRunId), { recursive: true, mode: 0o700 });
      await this.write(created);
      this.runs.set(facts.turnRunId, created);
      await this.removeOldRuns();
    });
  }

  public finish(
    turnRunId: string,
    end: NonNullable<ChatTurnRunFacts['end']>,
  ): Promise<CoreChatTurnRunAudit | undefined> {
    return this.enqueue(async () => {
      const run = this.runs.get(turnRunId);
      if (!run) return undefined;
      if (run.facts.end === null) {
        const facts: ChatTurnRunFacts = { ...run.facts, end };
        await this.write({ ...run, facts });
        run.facts = facts;
      }
      return this.view(run);
    });
  }

  public append(
    turnRunId: string,
    at: { readonly atMs: number; readonly pausedMs: number },
    { json, cut, role }: AuditFrame,
  ): void {
    const taken: TakenFrame = {
      ...at,
      json,
      ...(cut && { cut }),
      ...(role && { role }),
    };
    const waiting = this.incoming.get(turnRunId);
    if (waiting) {
      waiting.push(taken);
      return;
    }
    this.incoming.set(turnRunId, [taken]);
    this.enqueue(async () => {
      const frames = this.incoming.get(turnRunId) ?? [];
      this.incoming.delete(turnRunId);
      const run = this.runs.get(turnRunId);
      if (run) await this.appendAll(run, frames);
    }).catch((error: unknown) =>
      this.options.onError(error, 'chat-turn-run-audit:frames'),
    );
  }

  public list(): Promise<ChatTurnRunAuditRecord[]> {
    return this.enqueue(async () => {
      await this.removeOldRuns();
      return [...this.runs.values()].map((run) => ({
        run: this.view(run),
        trace: run.trace,
      }));
    });
  }

  public frames(
    turnRunId: string,
    after: number,
    limit: number = CORE_CHAT_TURN_RUN_AUDIT_MAX_FRAMES,
  ): Promise<CoreChatTurnRunAuditFramesResult | undefined> {
    return this.enqueue(async () => {
      const run = this.runs.get(turnRunId);
      if (!run) return undefined;
      const frames: CoreChatTurnRunAuditFrame[] = [];
      let bytes = 0;
      let last = after;
      const take = (stored: StoredFrame): boolean => {
        if (stored.sequence <= last) return true;
        const size = Buffer.byteLength(lineOf(stored)) + 1;
        if (
          frames.length >= limit ||
          (frames.length > 0 &&
            bytes + size > CORE_CHAT_TURN_RUN_AUDIT_PAGE_BYTES)
        )
          return false;
        bytes += size;
        last = stored.sequence;
        frames.push({
          sequence: stored.sequence,
          atMs: stored.atMs,
          payload: JSON.parse(stored.json) as unknown,
          ...(stored.cut && { cut: stored.cut }),
        });
        return true;
      };
      const apart = apartOf(run.pins);
      const takeApart = (sequence: number): boolean => {
        for (;;) {
          const [next] = apart;
          if (!next || next.sequence >= sequence) return true;
          if (!take({ ...next, pausedMs: 0, cut: true })) return false;
          apart.shift();
        }
      };
      let room = true;
      for (const segment of run.segments) {
        if (!room) break;
        if (segment.last <= last) continue;
        for (const stored of await this.read(run.facts.turnRunId, segment)) {
          room = takeApart(stored.sequence) && take(stored);
          if (!room) break;
        }
      }
      room = room && takeApart(Number.POSITIVE_INFINITY);
      return { frames, next: room ? null : last };
    });
  }

  public remove(turnRunId: string): Promise<void> {
    return this.enqueue(() => this.drop(turnRunId));
  }

  public strip(
    owns: (scope: CoreChatTurnRunAudit['scope']) => boolean,
  ): Promise<void> {
    return this.enqueue(async () => {
      for (const run of this.runs.values()) {
        if (run.stripped || !owns(run.facts.scope)) continue;
        run.stripped = true;
        const segments = run.segments.splice(0);
        setApart(run.pins, () => true);
        try {
          await this.write(run);
        } catch (error) {
          this.options.onError(error, 'chat-turn-run-audit:strip');
        }
        for (const { first } of segments)
          await rm(this.path(run.facts.turnRunId, segmentName(first)), {
            force: true,
          }).catch((error: unknown) =>
            this.options.onError(error, 'chat-turn-run-audit:strip'),
          );
      }
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (!this.loaded) {
        await this.load();
        this.loaded = true;
      }
      return work();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private path(turnRunId: string, name = ''): string {
    if (!CoreChatTurnRunIdSchema.safeParse(turnRunId).success)
      throw new Error('The turn run id names no record.');
    return join(this.options.dataRoot, DIRECTORY, turnRunId, name);
  }

  private view({
    facts,
    lastFrame,
    segments,
    pins,
  }: Run): CoreChatTurnRunAudit {
    const kept = segments.reduce((sum, { count }) => sum + count, 0);
    return {
      ...facts,
      lastFrame,
      droppedFrames: Math.max(0, lastFrame - kept - apartOf(pins).length),
    };
  }

  private async appendAll(
    run: Run,
    frames: readonly TakenFrame[],
  ): Promise<void> {
    const chunks = new Map<Segment, StoredFrame[]>();
    let pinned = false;
    for (const taken of frames) {
      const stored: StoredFrame = { ...taken, sequence: run.lastFrame + 1 };
      run.lastFrame = stored.sequence;
      run.trace = {
        ...run.trace,
        seenAtMs: Math.max(run.trace.seenAtMs, stored.atMs),
        pausedMs: Math.max(run.trace.pausedMs, stored.pausedMs),
      };
      const kept = pin(run.pins, stored);
      if (run.stripped) {
        if (kept) {
          kept.apart = true;
          pinned = true;
        }
        continue;
      }
      let segment = run.segments[run.segments.length - 1];
      if (
        !segment ||
        segment.closed ||
        segment.bytes >= this.limits.segmentBytes
      ) {
        segment = { first: stored.sequence, last: 0, count: 0, bytes: 0 };
        run.segments.push(segment);
      }
      segment.last = stored.sequence;
      segment.count += 1;
      segment.bytes += Buffer.byteLength(lineOf(stored)) + 1;
      const chunk = chunks.get(segment) ?? [];
      chunk.push(stored);
      chunks.set(segment, chunk);
    }
    for (const [segment, chunk] of chunks)
      try {
        await this.appendTo(run.facts.turnRunId, segment, chunk);
      } catch (error) {
        this.options.onError(error, 'chat-turn-run-audit:frames');
        const lost = new Set(chunk.map(({ sequence }) => sequence));
        segment.count -= chunk.length;
        segment.closed = true;
        setApart(run.pins, (sequence) => lost.has(sequence));
        pinned = true;
      }
    if (pinned) await this.write(run);
    await this.trim(run);
  }

  private async appendTo(
    turnRunId: string,
    segment: Segment,
    frames: readonly StoredFrame[],
  ): Promise<void> {
    const file = await open(
      this.path(turnRunId, segmentName(segment.first)),
      APPEND_FLAGS,
      0o600,
    );
    try {
      await file.writeFile(
        frames.map((frame) => `${lineOf(frame)}\n`).join(''),
      );
    } finally {
      await file.close();
    }
  }

  private async trim(run: Run): Promise<void> {
    while (sizeOf(run) > this.limits.runBytes && run.segments.length > 1)
      await this.dropOldest(run);
    let total = 0;
    for (const each of this.runs.values()) total += sizeOf(each);
    for (const { bytes } of this.damaged.values()) total += bytes;
    if (total <= this.limits.totalBytes) return;
    for (const [name, { bytes }] of [...this.damaged]) {
      if (total <= this.limits.totalBytes) return;
      await this.drop(name);
      total -= bytes;
    }
    const oldestFirst = [...this.runs.values()].sort(
      (a, b) => a.facts.startedAtMs - b.facts.startedAtMs,
    );
    for (const each of oldestFirst)
      while (total > this.limits.totalBytes && each.segments.length > 0) {
        total -= each.segments[0]?.bytes ?? 0;
        await this.dropOldest(each);
      }
  }

  private async dropOldest(run: Run): Promise<void> {
    const oldest = run.segments[0];
    if (!oldest) return;
    await this.write(run);
    await rm(this.path(run.facts.turnRunId, segmentName(oldest.first)), {
      force: true,
    });
    run.segments.shift();
    setApart(
      run.pins,
      (sequence) => sequence >= oldest.first && sequence <= oldest.last,
    );
  }

  private async read(
    turnRunId: string,
    { first }: Pick<Segment, 'first'>,
  ): Promise<StoredFrame[]> {
    let contents: string;
    try {
      contents = await readText(
        this.path(turnRunId, segmentName(first)),
        Math.max(
          this.limits.segmentBytes,
          CHAT_TURN_RUN_AUDIT_LIMITS.segmentBytes,
        ) +
          2 * CORE_CHAT_TURN_RUN_AUDIT_FRAME_BYTES,
      );
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    return contents.split('\n').flatMap((line) => {
      const frame = line ? frameOf(line) : undefined;
      return frame ? [frame] : [];
    });
  }

  private async drop(turnRunId: string): Promise<void> {
    await rm(this.path(turnRunId), { recursive: true, force: true });
    this.runs.delete(turnRunId);
    this.damaged.delete(turnRunId);
    this.incoming.delete(turnRunId);
  }

  private async removeOldRuns(): Promise<void> {
    const oldest = this.options.now() - this.limits.ageMs;
    const removed = new Set<string>();
    for (const [name, { atMs }] of this.damaged)
      if (atMs < oldest) removed.add(name);
    const ended: Run[] = [];
    for (const [name, run] of this.runs) {
      if (this.options.isLive(name)) continue;
      if ((run.facts.end?.endedAtMs ?? run.trace.seenAtMs) < oldest)
        removed.add(name);
      else if (run.facts.end !== null) ended.push(run);
    }
    const over =
      this.runs.size + this.damaged.size - removed.size - this.limits.runs;
    if (over > 0)
      for (const name of [
        ...[...this.damaged.keys()].filter((each) => !removed.has(each)),
        ...ended
          .sort((a, b) => a.facts.startedAtMs - b.facts.startedAtMs)
          .map(({ facts }) => facts.turnRunId),
      ].slice(0, over))
        removed.add(name);
    if (removed.size === 0) return;
    for (const name of removed) await this.drop(name);
    this.options.onError(
      new Error('Audit records nobody confirmed were removed.'),
      `chat-turn-run-audit:removed:${removed.size}`,
    );
  }

  private async write(run: Run): Promise<void> {
    const { facts, trace, lastFrame, stripped, pins } = run;
    const target = this.path(facts.turnRunId, RECORD);
    const temp = this.path(facts.turnRunId, `.${RECORD}.${randomUUID()}.tmp`);
    const stored = Object.fromEntries(
      PINS.flatMap((name) => {
        const kept = pins[name];
        return kept
          ? [
              [
                name,
                { sequence: kept.sequence, atMs: kept.atMs, json: kept.json },
              ],
            ]
          : [];
      }),
    );
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(
          `${JSON.stringify({
            version: VERSION,
            facts,
            trace,
            lastFrame,
            ...(stripped && { stripped }),
            pins: stored,
          })}\n`,
          'utf8',
        );
        await file.sync();
      } finally {
        await file.close();
      }
      await renameWithRetry(temp, target, RENAME_ATTEMPTS);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  private async load(): Promise<void> {
    const root = join(this.options.dataRoot, DIRECTORY);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory())
      throw new Error('The audit records are not in a folder of their own.');
    await chmod(root, 0o700);
    for (const name of await readdir(root)) {
      if (!CoreChatTurnRunIdSchema.safeParse(name).success) continue;
      try {
        const run = await this.loadRun(name);
        if (run) this.runs.set(name, run);
      } catch (error) {
        this.options.onError(error, 'chat-turn-run-audit:load');
        this.damaged.set(name, await this.measure(name));
      }
    }
  }

  private async measure(turnRunId: string): Promise<Damaged> {
    try {
      const folder: Stats = await lstat(this.path(turnRunId));
      let { size: bytes, mtimeMs: atMs } = folder;
      if (folder.isDirectory())
        for (const name of await readdir(this.path(turnRunId))) {
          const stats = await lstat(this.path(turnRunId, name));
          bytes += stats.size;
          atMs = Math.max(atMs, stats.mtimeMs);
        }
      return { bytes, atMs };
    } catch {
      return { bytes: 0, atMs: this.options.now() };
    }
  }

  private async loadRun(turnRunId: string): Promise<Run | undefined> {
    if (!(await lstat(this.path(turnRunId))).isDirectory()) throw unreadable();
    const names = await readdir(this.path(turnRunId));
    if (!names.includes(RECORD)) {
      await rm(this.path(turnRunId), { recursive: true, force: true });
      return undefined;
    }
    for (const name of names)
      if (name.startsWith(`.${RECORD}.`))
        await rm(this.path(turnRunId, name), { force: true });
    const stored: unknown = JSON.parse(
      await readText(this.path(turnRunId, RECORD), RECORD_BYTES),
    );
    if (
      !isRecord(stored) ||
      stored.version !== VERSION ||
      !isRecord(stored.trace) ||
      !isRecord(stored.pins)
    )
      throw unreadable();
    const parsed = FactsSchema.safeParse(stored.facts);
    const { attemptRef, seenAtMs, pausedMs } = stored.trace;
    if (
      !parsed.success ||
      parsed.data.turnRunId !== turnRunId ||
      typeof attemptRef !== 'string' ||
      typeof seenAtMs !== 'number' ||
      typeof pausedMs !== 'number'
    )
      throw unreadable();
    const pins: Pins = {};
    for (const name of PINS) {
      const kept = pinOf(stored.pins[name]);
      if (kept) pins[name] = kept;
    }
    const run: Run = {
      facts: parsed.data,
      trace: { attemptRef, seenAtMs, pausedMs },
      lastFrame: typeof stored.lastFrame === 'number' ? stored.lastFrame : 0,
      segments: [],
      pins,
      stripped: stored.stripped === true,
    };
    const firsts = names
      .flatMap((name) => {
        const match = SEGMENT.exec(name);
        return match ? [Number(match[1])] : [];
      })
      .sort((a, b) => a - b);
    const present = new Set<number>();
    for (const first of firsts) {
      if (run.stripped) {
        await rm(this.path(turnRunId, segmentName(first)), { force: true });
        continue;
      }
      const segment: Segment = { first, last: first, count: 0, bytes: 0 };
      for (const frame of await this.read(turnRunId, segment)) {
        present.add(frame.sequence);
        segment.last = frame.sequence;
        segment.count += 1;
        segment.bytes += Buffer.byteLength(lineOf(frame)) + 1;
        run.lastFrame = Math.max(run.lastFrame, frame.sequence);
        pin(run.pins, frame);
        if (run.facts.end === null)
          run.trace = {
            ...run.trace,
            seenAtMs: Math.max(run.trace.seenAtMs, frame.atMs),
            pausedMs: Math.max(run.trace.pausedMs, frame.pausedMs),
          };
      }
      if (segment.count > 0) run.segments.push(segment);
    }
    setApart(run.pins, (sequence) => !present.has(sequence));
    return run;
  }
}
