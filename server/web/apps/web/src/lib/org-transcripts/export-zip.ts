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

const EXPORT_TURN_PAGE = 32;

const PRELOAD_SESSION_BYTES = 16 * 1024 * 1024;

const PRELOAD_SESSIONS = 6;
const PRELOAD_WINDOW_BYTES = 64 * 1024 * 1024;

const READ_RETRY_DELAYS_MS = [1_000, 4_000];

export type ExportPermanentReason = 'too_large' | 'unreadable';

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

function turnBodyBytes(row: SessionTurnRow): number {
  return row.encryptedBody !== null
    ? Buffer.byteLength(row.encryptedBody)
    : (row.bodyPlaintextBytes ?? 0);
}

interface SessionPage {
  rows: SessionTurnRow[];
  turns: OrgTranscriptTurn[];
  archiveKeys: Set<string>;
}

async function readSessionPage(
  input: ExportZipInput,
  session: SessionRow,
  cache: TranscriptArchiveReadCache,
  after: { startedAt: Date; id: number } | undefined,
): Promise<SessionPage | null> {
  input.signal.throwIfAborted();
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
      const following = await next;
      for (const key of page.archiveKeys) {
        if (following === null || !following.archiveKeys.has(key)) {
          cache.delete(key);
        }
      }
    }
  } finally {
    await next.catch(() => undefined);
    cache.clear();
  }
}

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

async function* markdownWithJsonlSpool(
  input: ExportZipInput,
  state: ZipState,
  session: SessionRow,
  spoolPath: string,
): AsyncGenerator<Buffer> {
  input.signal.throwIfAborted();
  yield Buffer.from(renderSessionMarkdownHeader(session.summary));
  const gzip = createGzip({ level: 1 });
  const spooled = pipeline(gzip, createWriteStream(spoolPath), {
    signal: input.signal,
  });
  spooled.catch(() => undefined);
  let complete = false;
  try {
    for await (const turns of sessionPages(input, state, session)) {
      const jsonl = renderTurnsJsonl(turns);
      if (jsonl.length > 0 && !gzip.write(jsonl)) {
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
    if (!complete) {
      gzip.destroy();
      await spooled.catch(() => undefined);
      await rm(spoolPath, { force: true });
    }
  }
}

async function* spooledJsonl(
  input: ExportZipInput,
  spoolPath: string,
): AsyncGenerator<Buffer> {
  const gunzip = createGunzip();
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
    stream.once('error', (error) => zip.emit('error', error));
    callback(null, stream);
  });
}

function memberSegment(member: OrgTranscriptMember): string {
  return safePathSegment(member.name ?? 'Former member', member.id ?? 'member');
}

export async function writeExportZip(
  input: ExportZipInput,
  output: Writable,
): Promise<ExportZipResult> {
  const sessions = await enumerateSessions(input);
  const spoolDir = sessions.every(SessionPreloader.preloads)
    ? null
    : await mkdtemp(join(tmpdir(), 'org-transcript-export-'));
  try {
    return await writeSessionsZip(input, output, sessions, spoolDir);
  } finally {
    if (spoolDir !== null) {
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
