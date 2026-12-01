import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { ZipFile } from 'yazl';
import {
  ORG_TRANSCRIPT_EXPORT_BYTE_LIMIT,
  ORG_TRANSCRIPT_EXPORT_CONTENT_BYTE_LIMIT,
  ORG_TRANSCRIPT_EXPORT_SESSION_LIMIT,
  type OrgTranscriptMember,
  type OrgTranscriptTurn,
} from '@canopy/protocol/canopy-core';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { classifyDatabaseAvailabilityError } from '@/lib/prisma-resilience';
import {
  decryptTelemetryBody,
  type TelemetryEnv,
} from '@/lib/telemetry/secret-encryption';
import { organizationDataSharingOwner } from '@/lib/telemetry/recent-data-sharing';
import {
  archivedBodyKey,
  type TranscriptArchiveReadCache,
} from '@/lib/telemetry/transcript-body-store';
import type { ExportFilters } from './export-filters';
import { csvRow, safePathSegment, UniquePathAllocator } from './path-safety';
import { queryMatchedSessions, type SessionRow } from './session-query';
import {
  projectSessionTurns,
  selectSessionTurnRows,
  toTranscriptTurn,
  type SessionTurnRow,
} from './session-read';
import {
  renderSessionMarkdownHeader,
  renderTurnsJsonl,
  renderTurnsMarkdown,
} from './session-render';
import { selectionFilters } from './export-filters';

const logger = loggerFor('org-transcript-export');

/**
 * Turns read per page. Each page is one database read and loads its archive
 * objects in parallel. Large sessions hold thousands of turns, so a page of
 * 8 spent most of an export on round trips; 32 (about 5 MB of transcript on
 * average) keeps a page and the one read ahead of it small.
 */
const EXPORT_TURN_PAGE = 32;

/**
 * Sessions up to this size, by the selection rule's byte measure, are read
 * once, ahead of the ZIP, and both formats render from memory. Larger
 * sessions are read once too, one page at a time: the Markdown streams into
 * the ZIP while the JSONL is spooled, gzipped, to local disk for the next
 * entry.
 */
const PRELOAD_SESSION_BYTES = 16 * 1024 * 1024;

/**
 * Sessions read ahead of the ZIP at once, and their combined bytes. Reading
 * ahead overlaps each session's database and archive round trips with the
 * ZIP's work instead of waiting on them one session at a time. The window is
 * counted in stored bytes; held as decoded turns (UTF-16 strings and objects)
 * it takes a few times that, plus each in-flight read's archive objects, all
 * well inside the worker's heap cap.
 */
const PRELOAD_SESSIONS = 6;
const PRELOAD_WINDOW_BYTES = 64 * 1024 * 1024;

/** Waits before the second and third try of a read that hit a connection error. */
const READ_RETRY_DELAYS_MS = [1_000, 4_000];

export type ExportPermanentReason = 'too_large' | 'unreadable';

/** A failure retrying won't fix: the export ends `FAILED` with this reason. */
export class ExportPermanentError extends Error {
  constructor(
    readonly reason: ExportPermanentReason,
    message: string,
  ) {
    super(message);
    this.name = 'ExportPermanentError';
  }
}

export interface ExportZipInput {
  orgId: number;
  orgExternalId: string;
  orgName: string;
  exportExternalId: string;
  requester: OrgTranscriptMember | null;
  filters: ExportFilters;
  asOf: Date;
  env?: TelemetryEnv;
  /** Aborts at the in-container deadline or when the lease is lost. */
  signal: AbortSignal;
}

export interface ExportZipResult {
  sessionCount: number;
  turnCount: number;
  planCount: number;
  summaryCount: number;
  unavailableTurns: string[];
  unavailablePlans: string[];
}

interface ZipState {
  contentBytes: number;
  unavailableTurns: Set<string>;
  unavailablePlans: Set<string>;
  planCount: number;
  summaryCount: number;
}

/**
 * Counts toward the content cap the same quantity the request-time estimate
 * sums: each turn's body once (by the selection rule's per-turn measure) plus
 * the plaintext of the selected extras. Rendered headers and the second
 * transcript format aren't counted, so a selection the estimate accepts
 * doesn't fail here.
 */
function checkBudget(state: ZipState, added: number, signal: AbortSignal) {
  signal.throwIfAborted();
  state.contentBytes += added;
  if (state.contentBytes > ORG_TRANSCRIPT_EXPORT_CONTENT_BYTE_LIMIT) {
    throw new ExportPermanentError(
      'too_large',
      'Export passed the content cap',
    );
  }
}

/** Passes the ZIP through, failing once it outgrows the download cap. */
function downloadCap(): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > ORG_TRANSCRIPT_EXPORT_BYTE_LIMIT) {
        callback(
          new ExportPermanentError(
            'too_large',
            'Export passed the download cap',
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * Runs a database read, trying again after a connection error: a pool timeout
 * opening a connection through the shared Cloud SQL proxy, or a dropped one.
 * Every export read is idempotent; other errors fail at once. Model reads also
 * get the client's own single retry, so a read makes at most six attempts:
 * under two minutes at the CronJob's 15 s connection timeout, well inside the
 * attempt's deadline.
 */
async function readWithRetry<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      const classification = classifyDatabaseAvailabilityError(error);
      const wait = READ_RETRY_DELAYS_MS[attempt];
      if (classification === undefined || wait === undefined) throw error;
      logger.warn('Export read hit a database connection error; retrying', {
        ...safeErrorMeta(error),
        classification,
        attempt: attempt + 1,
      });
      await delay(wait, undefined, { signal });
    }
  }
}

/**
 * Every matched session by the shared selection rule, newest first, in one
 * statement: paging would repeat the key selection, which scans every
 * in-range turn, once per page.
 */
async function enumerateSessions(input: ExportZipInput): Promise<SessionRow[]> {
  const sessions = await readWithRetry(input.signal, () =>
    queryMatchedSessions(
      input.orgId,
      { filters: selectionFilters(input.filters), asOf: input.asOf },
      { limit: ORG_TRANSCRIPT_EXPORT_SESSION_LIMIT + 1 },
    ),
  );
  if (sessions.length > ORG_TRANSCRIPT_EXPORT_SESSION_LIMIT) {
    throw new ExportPermanentError(
      'too_large',
      'Export passed the session cap',
    );
  }
  return sessions;
}

/** The selection rule's `TURN_BODY_BYTES`: the hot body's length, else the archived plaintext size. */
function turnBodyBytes(row: SessionTurnRow): number {
  return row.encryptedBody !== null
    ? Buffer.byteLength(row.encryptedBody)
    : (row.bodyPlaintextBytes ?? 0);
}

interface SessionPage {
  rows: SessionTurnRow[];
  turns: OrgTranscriptTurn[];
  /** Archive objects this page read. */
  archiveKeys: Set<string>;
}

/** One page of a session's turns, projected, or `null` past the last. */
async function readSessionPage(
  input: ExportZipInput,
  session: SessionRow,
  cache: TranscriptArchiveReadCache,
  after: { startedAt: Date; id: number } | undefined,
): Promise<SessionPage | null> {
  input.signal.throwIfAborted();
  // Selected immediately before loading bodies, so whichever tier the
  // archiver left current is the one read.
  const rows = await readWithRetry(input.signal, () =>
    selectSessionTurnRows(input.orgId, session.key, {
      ...(after === undefined ? {} : { after }),
      take: EXPORT_TURN_PAGE,
      asOf: input.asOf,
    }),
  );
  if (rows.length === 0) return null;
  const projected = await projectSessionTurns(rows, {
    ...(input.env === undefined ? {} : { env: input.env }),
    archiveCache: cache,
  });
  const archiveKeys = new Set<string>();
  for (const row of rows) {
    const key = archivedBodyKey(row);
    if (key !== null) archiveKeys.add(key);
  }
  return { rows, turns: projected.map(toTranscriptTurn), archiveKeys };
}

/**
 * A session's turns, one page at a time, read once: each page records its
 * unavailable turns and counts toward the budget. The next page is read while
 * the caller writes this one, and an archive object is dropped once the
 * pages after it no longer use it, so a session over many archive objects
 * holds only the current ones (each at most 64 MiB).
 */
async function* sessionPages(
  input: ExportZipInput,
  state: ZipState,
  session: SessionRow,
): AsyncGenerator<OrgTranscriptTurn[]> {
  const cache: TranscriptArchiveReadCache = new Map();
  let next = readSessionPage(input, session, cache, undefined);
  try {
    for (;;) {
      const page = await next;
      if (page === null) break;
      const last = page.rows.at(-1);
      next =
        last === undefined || page.rows.length < EXPORT_TURN_PAGE
          ? Promise.resolve(null)
          : readSessionPage(input, session, cache, {
              startedAt: last.startedAt,
              id: last.id,
            });
      // A failed read ahead fails the session when it's awaited above.
      next.catch(() => undefined);
      for (const turn of page.turns) {
        if (turn.unavailable !== undefined) state.unavailableTurns.add(turn.id);
      }
      checkBudget(
        state,
        page.rows.reduce((total, row) => total + turnBodyBytes(row), 0),
        input.signal,
      );
      yield page.turns;
      // Pages run in time order, and so normally do a session's archive
      // objects: once the next page no longer reads one, it's done. A turn
      // archived out of order only costs reading its object again.
      const following = await next;
      for (const key of page.archiveKeys) {
        if (following === null || !following.archiveKeys.has(key)) {
          cache.delete(key);
        }
      }
    }
  } finally {
    // An early exit leaves the read ahead running: let it settle (it stops at
    // the export's abort) and drop what it cached.
    await next.catch(() => undefined);
    cache.clear();
  }
}

/** One format of a session from its pages, the Markdown with its header. */
async function* renderSession(
  input: ExportZipInput,
  session: SessionRow,
  format: 'md' | 'jsonl',
  pages: AsyncIterable<OrgTranscriptTurn[]> | Iterable<OrgTranscriptTurn[]>,
): AsyncGenerator<Buffer> {
  if (format === 'md') {
    input.signal.throwIfAborted();
    yield Buffer.from(renderSessionMarkdownHeader(session.summary));
  }
  for await (const turns of pages) {
    const chunk = Buffer.from(
      format === 'md' ? renderTurnsMarkdown(turns) : renderTurnsJsonl(turns),
    );
    if (chunk.length > 0) yield chunk;
  }
}

/**
 * Reads sessions up to `PRELOAD_SESSION_BYTES` ahead of the ZIP, in ZIP
 * order, within `PRELOAD_SESSIONS` and `PRELOAD_WINDOW_BYTES`. A session's
 * read stays held until the ZIP has written both of its formats.
 */
class SessionPreloader {
  private readonly reads = new Map<
    SessionRow,
    Promise<OrgTranscriptTurn[][]>
  >();
  private next = 0;
  private heldBytes = 0;

  constructor(
    private readonly sessions: readonly SessionRow[],
    private readonly read: (
      session: SessionRow,
    ) => Promise<OrgTranscriptTurn[][]>,
  ) {}

  static preloads(session: SessionRow): boolean {
    return session.bodyBytes <= PRELOAD_SESSION_BYTES;
  }

  /** Starts reads while the window has room; the oldest unreleased one always fits. */
  fill(): void {
    while (this.next < this.sessions.length) {
      const session = this.sessions[this.next];
      if (session === undefined) return;
      if (!SessionPreloader.preloads(session)) {
        this.next += 1;
        continue;
      }
      if (
        this.reads.size > 0 &&
        (this.reads.size >= PRELOAD_SESSIONS ||
          this.heldBytes + session.bodyBytes > PRELOAD_WINDOW_BYTES)
      ) {
        return;
      }
      this.next += 1;
      this.heldBytes += session.bodyBytes;
      const reading = this.read(session);
      // A failed read fails the ZIP when its entry is reached.
      reading.catch(() => undefined);
      this.reads.set(session, reading);
    }
  }

  take(session: SessionRow): Promise<OrgTranscriptTurn[][]> {
    this.fill();
    const reading = this.reads.get(session);
    if (reading === undefined) {
      throw new Error('Export session was not preloaded');
    }
    return reading;
  }

  release(session: SessionRow): void {
    if (!this.reads.delete(session)) return;
    this.heldBytes -= session.bodyBytes;
    this.fill();
  }
}

async function readSession(
  input: ExportZipInput,
  state: ZipState,
  session: SessionRow,
): Promise<OrgTranscriptTurn[][]> {
  const pages: OrgTranscriptTurn[][] = [];
  for await (const turns of sessionPages(input, state, session)) {
    pages.push(turns);
  }
  return pages;
}

/**
 * A large session's Markdown, streamed into the ZIP from one read that also
 * writes its JSONL, gzipped, to `spoolPath` for `spooledJsonl`. The rendered
 * JSONL is far smaller than the stored bodies (staging's ZIPs were 23 to 36x
 * smaller), but image-heavy text compresses only about 2x, so the CronJob
 * bounds `/tmp` (`transcriptExportCron.tmpSizeLimit`) inside an explicit
 * ephemeral-storage request.
 */
async function* markdownWithJsonlSpool(
  input: ExportZipInput,
  state: ZipState,
  session: SessionRow,
  spoolPath: string,
): AsyncGenerator<Buffer> {
  input.signal.throwIfAborted();
  yield Buffer.from(renderSessionMarkdownHeader(session.summary));
  const gzip = createGzip({ level: 1 });
  // Bound to the export's abort: yazl never destroys an entry it stops
  // reading, so a stopped export could leave this generator paused at a
  // `yield` with the spool's file open. The worker aborts on every failure.
  const spooled = pipeline(gzip, createWriteStream(spoolPath), {
    signal: input.signal,
  });
  spooled.catch(() => undefined);
  let complete = false;
  try {
    for await (const turns of sessionPages(input, state, session)) {
      const jsonl = renderTurnsJsonl(turns);
      if (jsonl.length > 0 && !gzip.write(jsonl)) {
        // A spool that fails while this waits never drains; its pipeline
        // rejects instead.
        await Promise.race([
          once(gzip, 'drain', { signal: input.signal }),
          spooled,
        ]);
      }
      const markdown = Buffer.from(renderTurnsMarkdown(turns));
      if (markdown.length > 0) yield markdown;
    }
    gzip.end();
    await spooled;
    complete = true;
  } finally {
    // A throw or an early close: close the spool and remove it.
    if (!complete) {
      gzip.destroy();
      await spooled.catch(() => undefined);
      await rm(spoolPath, { force: true });
    }
  }
}

/** A large session's JSONL, read back from its spool, which is then deleted. */
async function* spooledJsonl(
  input: ExportZipInput,
  spoolPath: string,
): AsyncGenerator<Buffer> {
  const gunzip = createGunzip();
  // Bound to the export's abort, like the spool's writer.
  const reading = pipeline(createReadStream(spoolPath), gunzip, {
    signal: input.signal,
  });
  reading.catch(() => undefined);
  try {
    for await (const chunk of gunzip) {
      if (Buffer.isBuffer(chunk)) yield chunk;
    }
    await reading;
  } finally {
    gunzip.destroy();
    await reading.catch(() => undefined);
    await rm(spoolPath, { force: true });
  }
}

function lazy(
  zip: ZipFile,
  path: string,
  source: () => AsyncIterable<Buffer> | Iterable<Buffer>,
): void {
  zip.addReadStreamLazy(path, (callback) => {
    const stream = Readable.from(source());
    // yazl pipes the entry without an error listener, so a failed read would
    // be an uncaught exception and the ZIP would never finish. Fail the ZIP
    // instead, which fails the export through its normal outcome.
    stream.once('error', (error) => zip.emit('error', error));
    callback(null, stream);
  });
}

function memberSegment(member: OrgTranscriptMember): string {
  return safePathSegment(member.name ?? 'Former member', member.id ?? 'member');
}

/**
 * Writes the export ZIP to `output`. Every session is read once. Sessions up
 * to `PRELOAD_SESSION_BYTES` are read a few ahead of the ZIP and both formats
 * render from that read; larger sessions stream one page at a time, the
 * JSONL through a spool, so they are never held whole. `manifest.json` and
 * `index.csv` come last, with final counts.
 */
export async function writeExportZip(
  input: ExportZipInput,
  output: Writable,
): Promise<ExportZipResult> {
  const sessions = await enumerateSessions(input);
  // Only sessions too large to hold spool, so an export without one needs
  // no writable temp directory.
  const spoolDir = sessions.every(SessionPreloader.preloads)
    ? null
    : await mkdtemp(join(tmpdir(), 'org-transcript-export-'));
  try {
    return await writeSessionsZip(input, output, sessions, spoolDir);
  } finally {
    if (spoolDir !== null) {
      // A cleanup failure must not replace the export's own outcome.
      await rm(spoolDir, { recursive: true, force: true }).catch(
        (error: unknown) => {
          logger.warn('Export spool cleanup failed', safeErrorMeta(error));
        },
      );
    }
  }
}

async function writeSessionsZip(
  input: ExportZipInput,
  output: Writable,
  sessions: readonly SessionRow[],
  /** Set whenever a session is too large to hold. */
  spoolDir: string | null,
): Promise<ExportZipResult> {
  const state: ZipState = {
    contentBytes: 0,
    unavailableTurns: new Set(),
    unavailablePlans: new Set(),
    planCount: 0,
    summaryCount: 0,
  };
  const preloader = new SessionPreloader(sessions, (session) =>
    readSession(input, state, session),
  );
  preloader.fill();
  const zip = new ZipFile();
  const written = pipeline(zip.outputStream, downloadCap(), output);
  const failure = new Promise<never>((_, reject) => {
    zip.on('error', reject);
  });
  // yazl starts writing entries as they're added, so either can reject while
  // the plan and summary listings below are still loading. Mark both handled
  // now (the race at the end still sees the rejection) so an early failure
  // isn't an unhandled rejection, which the worker treats as fatal.
  written.catch(() => undefined);
  failure.catch(() => undefined);
  const paths = new UniquePathAllocator();
  const sessionDirs = new Map<string, string>();
  const worktreeDirs = new Map<number, { base: string; branch: string }>();
  const indexRows: string[] = [
    csvRow([
      'session_id',
      'member',
      'former_member',
      'project',
      'branch',
      'first_activity',
      'last_activity',
      'turns',
      'model',
      'cost_usd',
      'status',
      'path',
    ]),
  ];

  for (const session of sessions) {
    const { summary } = session;
    const base = `${memberSegment(summary.member)}/${safePathSegment(summary.project.name, summary.project.id)}/`;
    const dir = paths.allocate(
      base,
      `${summary.lastActivityAt.slice(0, 10)}-${safePathSegment(summary.branchName, summary.id)}`,
      '/',
    );
    sessionDirs.set(
      `${session.key.worktreeId}:${session.key.clientChatId}`,
      dir,
    );
    if (!worktreeDirs.has(session.key.worktreeId)) {
      worktreeDirs.set(session.key.worktreeId, {
        base,
        branch: summary.branchName,
      });
    }
    if (SessionPreloader.preloads(session)) {
      lazy(zip, `${dir}transcript.md`, async function* () {
        yield* renderSession(
          input,
          session,
          'md',
          await preloader.take(session),
        );
      });
      lazy(zip, `${dir}transcript.jsonl`, async function* () {
        try {
          yield* renderSession(
            input,
            session,
            'jsonl',
            await preloader.take(session),
          );
        } finally {
          preloader.release(session);
        }
      });
    } else {
      if (spoolDir === null) throw new Error('Export spool directory missing');
      const spoolPath = join(spoolDir, `${session.canonicalId}.jsonl.gz`);
      lazy(zip, `${dir}transcript.md`, () =>
        markdownWithJsonlSpool(input, state, session, spoolPath),
      );
      lazy(zip, `${dir}transcript.jsonl`, () => spooledJsonl(input, spoolPath));
    }
    zip.addBuffer(
      Buffer.from(`${JSON.stringify(summary, null, 2)}\n`),
      `${dir}metadata.json`,
    );
    indexRows.push(
      csvRow([
        summary.id,
        summary.member.name,
        summary.member.formerMember ? 'yes' : 'no',
        summary.project.name,
        summary.branchName,
        summary.firstActivityAt,
        summary.lastActivityAt,
        summary.turnCount,
        summary.model,
        summary.totalCostUsd,
        summary.status,
        dir,
      ]),
    );
  }

  // A ZIP that already failed ends the export without waiting on these.
  if (input.filters.includePlans) {
    await Promise.race([
      addPlans(input, state, zip, paths, sessions, sessionDirs, worktreeDirs),
      failure,
    ]);
  }
  if (input.filters.includeSummaries) {
    await Promise.race([
      addSummaries(input, state, zip, paths, worktreeDirs),
      failure,
    ]);
  }

  const turnCount = sessions.reduce(
    (total, session) => total + session.summary.turnCount,
    0,
  );
  lazy(zip, 'index.csv', () => [Buffer.from(indexRows.join(''))]);
  // Reached only after every earlier entry finished, so counts are final.
  lazy(zip, 'manifest.json', () => [
    Buffer.from(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          organization: { id: input.orgExternalId, name: input.orgName },
          exportId: input.exportExternalId,
          requester: input.requester,
          filters: input.filters,
          asOf: input.asOf.toISOString(),
          counts: {
            sessions: sessions.length,
            turns: turnCount,
            plans: state.planCount,
            summaries: state.summaryCount,
          },
          unavailableTurns: [...state.unavailableTurns],
          unavailablePlans: [...state.unavailablePlans],
        },
        null,
        2,
      )}\n`,
    ),
  ]);
  zip.end();
  await Promise.race([written, failure]);
  return {
    sessionCount: sessions.length,
    turnCount,
    planCount: state.planCount,
    summaryCount: state.summaryCount,
    unavailableTurns: [...state.unavailableTurns],
    unavailablePlans: [...state.unavailablePlans],
  };
}

async function addPlans(
  input: ExportZipInput,
  state: ZipState,
  zip: ZipFile,
  paths: UniquePathAllocator,
  sessions: readonly SessionRow[],
  sessionDirs: ReadonlyMap<string, string>,
  worktreeDirs: ReadonlyMap<number, { base: string; branch: string }>,
): Promise<void> {
  const worktreeIds = [...worktreeDirs.keys()];
  if (worktreeIds.length === 0) return;
  const exportedChats = new Set(
    sessions.map((s) => `${s.key.worktreeId}:${s.key.clientChatId}`),
  );
  const plans = await readWithRetry(input.signal, () =>
    prisma.plan.findMany({
      where: {
        AND: [
          organizationDataSharingOwner(input.orgId),
          { worktreeId: { in: worktreeIds } },
          { encryptedBody: { not: null } },
          { createdAt: { lte: input.asOf } },
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        externalId: true,
        title: true,
        worktreeId: true,
        clientChatId: true,
      },
    }),
  );
  for (const plan of plans) {
    let dir: string | undefined;
    if (plan.clientChatId === null) {
      const worktree = worktreeDirs.get(plan.worktreeId);
      dir = worktree === undefined ? undefined : `${worktree.base}plans/`;
    } else {
      const key = `${plan.worktreeId}:${plan.clientChatId}`;
      dir = exportedChats.has(key)
        ? `${sessionDirs.get(key) ?? ''}plans/`
        : undefined;
    }
    if (dir === undefined || dir === 'plans/') continue;
    const path = paths.allocate(
      dir,
      safePathSegment(plan.title, plan.externalId),
      '.md',
    );
    state.planCount += 1;
    lazy(zip, path, async function* () {
      const body = await readWithRetry(input.signal, () =>
        loadPlanBody(plan.id, input.env),
      );
      if (body === null) state.unavailablePlans.add(plan.externalId);
      checkBudget(
        state,
        body === null ? 0 : Buffer.byteLength(body),
        input.signal,
      );
      yield Buffer.from(body ?? "This plan isn't available.\n");
    });
  }
}

async function loadPlanBody(
  planId: number,
  env: TelemetryEnv | undefined,
): Promise<string | null> {
  const row = await prisma.plan.findUnique({
    where: { id: planId },
    select: {
      externalId: true,
      encryptedBody: true,
      keyVersion: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
    },
  });
  if (row === null || row.encryptedBody === null || row.keyVersion === null) {
    return null;
  }
  try {
    return decryptTelemetryBody(row.encryptedBody, row.keyVersion, row, env);
  } catch {
    return null;
  }
}

async function addSummaries(
  input: ExportZipInput,
  state: ZipState,
  zip: ZipFile,
  paths: UniquePathAllocator,
  worktreeDirs: ReadonlyMap<number, { base: string; branch: string }>,
): Promise<void> {
  const worktreeIds = [...worktreeDirs.keys()];
  if (worktreeIds.length === 0) return;
  const counts = await readWithRetry(input.signal, () =>
    prisma.worktreeSummary.groupBy({
      by: ['worktreeId'],
      where: {
        worktreeId: { in: worktreeIds },
        generatedAt: { lte: input.asOf },
        worktree: organizationDataSharingOwner(input.orgId),
      },
      _count: { _all: true },
    }),
  );
  for (const count of counts) {
    const worktree = worktreeDirs.get(count.worktreeId);
    if (worktree === undefined) continue;
    const path = paths.allocate(
      `${worktree.base}${safePathSegment(worktree.branch, String(count.worktreeId))}/`,
      'summaries',
      '.md',
    );
    state.summaryCount += count._count._all;
    lazy(zip, path, async function* () {
      const rows = await readWithRetry(input.signal, () =>
        prisma.worktreeSummary.findMany({
          where: {
            worktreeId: count.worktreeId,
            generatedAt: { lte: input.asOf },
            worktree: organizationDataSharingOwner(input.orgId),
          },
          orderBy: [{ generatedAt: 'asc' }, { id: 'asc' }],
          select: { summary: true, generatedAt: true },
        }),
      );
      checkBudget(
        state,
        rows.reduce((total, row) => total + Buffer.byteLength(row.summary), 0),
        input.signal,
      );
      const text = Buffer.from(
        `# ${worktree.branch}\n\n${rows
          .map(
            (row) => `## ${row.generatedAt.toISOString()}\n\n${row.summary}\n`,
          )
          .join('\n')}`,
      );
      yield text;
    });
  }
}
