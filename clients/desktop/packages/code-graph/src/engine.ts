import {
  ResolutionCandidateBuildSession,
  ResolutionCandidateNeedsFullPass,
  type ResolutionCandidateMode,
} from './resolve/resolution-candidate-session';

export interface CodeGraphInternalBuildOptions extends CodeGraphBuildOptions {
  resolutionMode?: ResolutionCandidateMode;
  captureResolutionDependencies?: boolean;
}

import { SqliteResolutionDependencyWriter } from './resolve/resolution-dependency-store';

export interface CodeGraphCaptureBuildOptions extends CodeGraphResolutionBuildOptions {
  captureResolutionDependencies?: boolean;
}

import { resolveConfigExtendsEdges } from './resolve/config-extends-resolver';
import {
  markGraphDiagnosticsStale,
  recordGraphDiagnostics,
  readGraphDiagnostics,
  type ScanDiagnostics,
} from './diagnostics';
import {
  clearDeferredDerived,
  completeDeferredCodeGraphDerived,
  recordDeferredDerived,
  type CodeGraphDeferredDerivedResult,
} from './deferred-derived';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import {
  CODE_GRAPH_EXTRACTOR_VERSION,
  CODE_GRAPH_MAX_FILE_BYTES,
  CODE_GRAPH_SCHEMA_VERSION,
  type CodeGraphBuildOptions,
  type CodeGraphBuildResult,
  type CodeGraphCustomLanguagesReport,
  type CodeGraphDerivedRepoStats,
  type CodeGraphFileFacts,
  type CodeGraphRepositoryInput,
  type CodeGraphStatus,
  type CodeGraphSymbolRecord,
} from './types/code-graph';
import { fileQualifiedName, fileRowId, symbolRowId } from './ids';
import { computeDerivedForRepo } from './analysis/derived';
import {
  deleteMetadataValue,
  getMetadataValue,
  hasActiveCodeGraphWriteTransaction,
  openCodeGraphDatabase,
  setMetadataValue,
  withImmediateTransactionAsync,
  type CodeGraphDatabase,
} from './store/database';
import { runCodeGraphMigrations } from './store/migrations';
import {
  CodeGraphStore,
  type CodeGraphSymbolSummary,
} from './store/graph-store';
import { isSymbolFtsMappingTrusted, rebuildSymbolFts } from './store/fts';
import {
  backfillCodeGraphSummaryProjection,
  publishCodeGraphSummaryProjection,
  readCodeGraphSummaryProjectionFromDatabase,
  type BackfillCodeGraphSummaryProjectionResult,
  type CodeGraphSummaryProjectionV1,
} from './summary-projection';
import {
  effectiveGrammarForPath,
  mergeEffectiveGrammars,
  type CodeGraphEffectiveGrammar,
  type CodeGraphGrammarDefinition,
} from './grammars/registry';
import {
  CODE_GRAPH_NO_CUSTOM_LANGUAGES_FINGERPRINT,
  customLanguagesConfigPath,
  parseCustomLanguagesReport,
  resolveCustomLanguages,
} from './languages/custom-config';
import { CodeGraphParserRuntime } from './parser/runtime';
import { isTestFilePath } from './extract/tags-extractor';
import { nonCodeExtractorForPath } from './extract/extractor-registry';
import type {
  FileExtractionJob,
  FileExtractionResult,
} from './parse/file-extraction';
import {
  InProcessFileExtractor,
  WorkerThreadFileExtractor,
  type CodeGraphFileExtractor,
  type CodeGraphParseWorkerOptions,
} from './parse/extraction-pool';
import { getDefaultCodeGraphResourcesDir } from './resources';
import {
  computeContentHash,
  enumerateSourceFiles,
  planFileWork,
  type ScannedSourceFile,
} from './scan/scanner';
import {
  TsModuleResolver,
  resolutionInputsChanged,
} from './resolve/ts-module-resolver';
import { resolveImportEdges } from './resolve/import-edge-resolver';
import { resolveDocLinkEdges } from './resolve/doc-link-resolver';
import { resolveIpcEdges } from './resolve/ipc-resolver';
import { resolveWorkflowActionEdges } from './resolve/workflow-action-resolver';
import { resolveCallEdges } from './resolve/call-resolver';
import { linkTests } from './resolve/test-linker';
import { runFullResolutionDiff } from './resolve/full-resolution-diff';
import type { ResolutionProjectionCounters } from './resolve/resolution-projection';
import { CodeGraphQueryService } from './query/queries';
import { CodeGraphBuildTimer } from './build-timings';
import { isMissingPathError, isResourceExhaustionError } from './io-failure';

const execFileAsync = promisify(execFile);

async function gitHeadFor(rootPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', rootPath, 'rev-parse', 'HEAD'],
      { timeout: 10_000 },
    );
    return stdout.trim();
  } catch {
    return null;
  }
}

// Facts for a file too large to parse. Built without reading the file so we
// never load an oversized (or >512MB, ERR_STRING_TOO_LONG) file into a string.
// contentHash is null (unread), only the file symbol is stored, and there are
// no edges.
function buildOversizedFileFacts(input: {
  repoId: string;
  relativePath: string;
  absolutePath: string;
  grammarId: string;
  sizeBytes: number;
  mtimeNs: string;
}): CodeGraphFileFacts {
  const fileId = fileRowId(input.repoId, input.relativePath);
  const qualifiedName = fileQualifiedName(input.relativePath);
  const fileSymbol: CodeGraphSymbolRecord = {
    id: symbolRowId(input.repoId, qualifiedName),
    repositoryId: input.repoId,
    fileId,
    kind: 'file',
    name: input.relativePath.split('/').pop() ?? input.relativePath,
    qualifiedName,
    parentSymbolId: null,
    lineStart: 1,
    lineEnd: 1,
    byteStart: 0,
    byteEnd: input.sizeBytes,
    signature: null,
    exported: false,
    isTest: isTestFilePath(input.relativePath),
    extra: {},
  };
  return {
    file: {
      id: fileId,
      repositoryId: input.repoId,
      relativePath: input.relativePath,
      absolutePath: input.absolutePath,
      language: input.grammarId,
      contentHash: null,
      sizeBytes: input.sizeBytes,
      mtimeNs: input.mtimeNs,
      lineCount: null,
      grammarId: input.grammarId,
      grammarAbi: null,
      parseStatus: 'skipped_too_large',
      hasErrors: false,
      updatedAt: Date.now(),
    },
    symbols: [fileSymbol],
    edges: [],
  };
}

type ExistingFileIndexEntry = ReturnType<
  CodeGraphStore['listFileIndex']
>[number];

type FileExtractionTarget =
  | { kind: 'grammar'; grammar: CodeGraphEffectiveGrammar }
  | { kind: 'non-code'; extractorId: string };

/** What a file the plan selected needs, decided before any read. */
type PlannedFileWork =
  /** No grammar or extractor claims the path. */
  | { kind: 'skip' }
  /** Recorded without reading; see `buildOversizedFileFacts`. */
  | { kind: 'oversized'; extractorId: string }
  | { kind: 'extract'; target: FileExtractionTarget };

/** A planned file once read and hashed, before the writer applies it. */
type PreparedFileWork =
  | { kind: 'read-failed'; error: unknown }
  | { kind: 'unchanged' }
  | {
      kind: 'extract';
      job: FileExtractionJob;
      /** Already running on a worker; in process, extraction waits for the writer. */
      extraction: Promise<FileExtractionResult> | undefined;
    };

/** SQLite page cache for the build writer, in KiB (256 MiB). */
const CODE_GRAPH_WRITER_CACHE_KIB = 262_144;

/** Fewest files to extract before a build starts parse worker threads. */
const PARSE_WORKER_MIN_FILES = 256;
/** Files read ahead of the writer, at least, and per parse worker. */
const PREPARE_WINDOW_MIN_FILES = 32;
const PREPARE_WINDOW_PER_WORKER = 8;

/**
 * Whether a batch replaces enough of a repository that rebuilding the symbol
 * search indexes once is cheaper than maintaining them file by file: a cold
 * build, or a reparse of at least half the repository's files.
 */
function deferSymbolFtsForBatch(
  filesToParse: number,
  existingFiles: number,
): boolean {
  return filesToParse >= 64 && filesToParse * 2 >= existingFiles;
}

// Per-file result of the grammar/non-code processing helpers below: how the
// caller's running `buildOrUpdate` counters should change. Files that cannot
// be read after the scan return all-zero counters but explicitly mark content
// verification incomplete so persisted freshness never overstates the build.
interface FileProcessOutcome {
  parsed: number;
  skipped: number;
  unchanged: number;
  failures: number;
  /** 1 when the file exists but could not be read; its prior facts stay. */
  unreadable: number;
  factsChanged: boolean;
  contentReadFailed: boolean;
}

const NO_OP_FILE_OUTCOME: FileProcessOutcome = {
  parsed: 0,
  skipped: 0,
  unchanged: 0,
  failures: 0,
  unreadable: 0,
  factsChanged: false,
  contentReadFailed: true,
};

const UNREADABLE_FILE_OUTCOME: FileProcessOutcome = {
  ...NO_OP_FILE_OUTCOME,
  unreadable: 1,
};

/**
 * A file read after the scan failed. Only a missing path means it vanished
 * (the next build's scan removes it); any other error keeps its prior facts
 * and counts it unreadable. Resource exhaustion fails the build instead.
 */
function failedReadOutcome(error: unknown): FileProcessOutcome {
  if (isResourceExhaustionError(error)) throw error;
  return isMissingPathError(error)
    ? NO_OP_FILE_OUTCOME
    : UNREADABLE_FILE_OUTCOME;
}

/** Internal qualification mode; never persisted or exposed by a protocol. */
export interface CodeGraphResolutionBuildOptions extends CodeGraphBuildOptions {
  resolutionMode?: 'full-reset' | 'full-diff';
}

/**
 * Strictly increasing per database, so successive builds (including
 * no-change builds within one millisecond) always get distinct stamps.
 */
function nextLastBuildAt(previous: string | null): number {
  const prior = previous === null ? Number.NaN : Number(previous);
  const now = Date.now();
  return Number.isFinite(prior) && prior >= now ? prior + 1 : now;
}

export class CodeGraphEngine {
  private constructor(
    private readonly db: CodeGraphDatabase,
    private readonly dbPath: string,
    private readonly store: CodeGraphStore,
    private readonly runtime: CodeGraphParserRuntime,
    private readonly repositories: readonly CodeGraphRepositoryInput[],
    // False when `runtime` was injected by the caller (see `open`'s
    // `parserRuntime` option): `close()` must then NOT dispose it — ownership,
    // and the responsibility to eventually dispose, stays with the injector.
    private readonly ownsRuntime: boolean,
    private readonly customLanguagesRootPath: string | undefined,
    private repositorySetChanged: boolean,
    // Monotonic clock for build phase timings, and the WAL file they sample.
    private readonly now: () => number,
    private readonly walPath: string,
    // Where large builds may extract files on worker threads; undefined
    // keeps every extraction on this thread.
    private readonly parseWorkers:
      | { options: CodeGraphParseWorkerOptions; resourcesDir: string }
      | undefined,
  ) {
    this.inProcessExtractor = new InProcessFileExtractor(runtime);
  }

  private readonly inProcessExtractor: CodeGraphFileExtractor;
  /** The running build's worker pool, once a batch started one. */
  private activeExtractor: CodeGraphFileExtractor | undefined;
  /** Files this build found changed by content, for starting the pool. */
  private filesNeedingExtraction = 0;
  /**
   * Identifies the running build attempt. A read that completes after its
   * attempt ended (failed or finished) must neither start nor use a pool.
   */
  private extractionAttempt: object | undefined;

  /** The running build's timer, for per-file hash timing. */
  private activeTimer: CodeGraphBuildTimer | undefined;
  private activeDeferredAnalyses = 0;
  private lastResolutionProjectionCounters: ResolutionProjectionCounters | null =
    null;
  private closed = false;

  public static async open(options: {
    dbPath: string;
    repositories: readonly CodeGraphRepositoryInput[];
    resourcesDir?: string;
    // Root of the worktree checkout this graph covers. When provided, every
    // build reads `<worktreeRootPath>/.canopy/code-graph/languages.json`
    // (custom language config, Phase 6 Task 8); when the file does not exist
    // that read is a single failed syscall — the zero-cost no-op path.
    worktreeRootPath?: string;
    /** Root containing custom-language config/assets. Defaults to the scanned
     * worktree root; base builds may point this at an immutable snapshot. */
    customLanguagesRootPath?: string;
    // Optional caller-owned parser runtime to reuse instead of creating a
    // fresh one. web-tree-sitter `Language` instances (loaded grammar wasm)
    // have no `.delete()`, so a caller that opens many short-lived engines
    // (e.g. impact/before-graph.ts, once per change-impact call) can inject a
    // single shared runtime to avoid re-loading — and leaking — grammar wasm
    // per engine. When injected, `close()` leaves it intact; the injector owns
    // its lifetime. When omitted, this method creates its own runtime and
    // disposes it on `close()`.
    parserRuntime?: CodeGraphParserRuntime;
    /** Monotonic clock for build phase timings; tests inject one. */
    now?: () => number;
    /**
     * Lets large builds extract files on worker threads that load this
     * script (see `serveCodeGraphParseWorkerIfWorkerThread`). Without it,
     * every file is extracted on the calling thread.
     */
    parseWorkers?: CodeGraphParseWorkerOptions;
  }): Promise<CodeGraphEngine> {
    const db = openCodeGraphDatabase(options.dbPath);
    try {
      // Builds write large indexes in random key order (ids are hashes); a
      // page cache sized for that working set avoids re-reading pages for
      // most writes. It only bounds memory SQLite may use for this writer.
      db.exec(`PRAGMA cache_size = -${CODE_GRAPH_WRITER_CACHE_KIB};`);
      runCodeGraphMigrations(db);
      let engine: CodeGraphEngine | undefined = undefined;
      const store = new CodeGraphStore(db, (work) => {
        const timer = engine?.activeTimer;
        if (timer === undefined) work();
        else timer.measure('fts', work);
      });
      const repositoriesWithHeads = await Promise.all(
        options.repositories.map(async (repository) => ({
          ...repository,
          gitHead: await gitHeadFor(repository.rootPath),
        })),
      );
      const repositorySetChanged = store.repositoryMembershipDiffers(
        repositoriesWithHeads,
      );
      const ownsRuntime = options.parserRuntime === undefined;
      const runtime =
        options.parserRuntime ??
        (await CodeGraphParserRuntime.create(options.resourcesDir));
      engine = new CodeGraphEngine(
        db,
        options.dbPath,
        store,
        runtime,
        options.repositories,
        ownsRuntime,
        options.customLanguagesRootPath ?? options.worktreeRootPath,
        repositorySetChanged,
        options.now ?? ((): number => performance.now()),
        `${options.dbPath}-wal`,
        options.parseWorkers === undefined
          ? undefined
          : {
              options: options.parseWorkers,
              resourcesDir:
                options.resourcesDir ?? getDefaultCodeGraphResourcesDir(),
            },
      );
      return engine;
    } catch (error) {
      try {
        db.close();
      } catch {
        // Preserve the initialization failure; callers cannot use this engine.
      }
      throw error;
    }
  }

  public queries(): CodeGraphQueryService {
    return new CodeGraphQueryService(this.db);
  }

  /** Test-only diagnostics, never persisted or exposed remotely. */
  public getLastResolutionProjectionCounters(): ResolutionProjectionCounters | null {
    return this.lastResolutionProjectionCounters;
  }

  // Every symbol in a repo's ENTIRE built graph (see
  // `CodeGraphStore.listSymbols`'s comment) — a passthrough purely so
  // external callers never need direct access to the private `store` field.
  // Used by the before-graph builder (`impact/before-graph.ts`) to snapshot
  // an ephemeral base-ref graph's full symbol set keyed by qualifiedName.
  public listSymbols(repoId: string): CodeGraphSymbolSummary[] {
    return this.store.listSymbols(repoId);
  }

  /**
   * Counts one file that missed the hash fast path and returns the extractor
   * for it. Worker threads start once per build, only after enough files
   * actually need extraction to pay their startup; custom grammars stay in
   * process, where the runtime holds the grammar bytes this build validated.
   */
  private extractorForNextJob(
    allowParseWorkers: boolean,
  ): CodeGraphFileExtractor {
    this.filesNeedingExtraction++;
    if (
      this.activeExtractor === undefined &&
      this.parseWorkers !== undefined &&
      allowParseWorkers &&
      this.filesNeedingExtraction >= PARSE_WORKER_MIN_FILES
    )
      this.activeExtractor = new WorkerThreadFileExtractor(
        this.parseWorkers.options,
        this.parseWorkers.resourcesDir,
        this.inProcessExtractor,
      );
    return this.activeExtractor ?? this.inProcessExtractor;
  }

  /**
   * Applies one planned file's outcome to the store. Files are applied in
   * plan order, so the single writer sees exactly the sequence a serial build
   * produces, whatever thread extracted them.
   */
  private async applyPlannedFile(input: {
    repoId: string;
    entry: ScannedSourceFile;
    planned: PlannedFileWork;
    prior: ExistingFileIndexEntry | undefined;
    forceFullReparse: boolean;
    prepared: Promise<PreparedFileWork> | undefined;
    timer: CodeGraphBuildTimer;
  }): Promise<FileProcessOutcome> {
    const { repoId, entry, planned, prior, forceFullReparse } = input;
    if (planned.kind === 'oversized') {
      // Never read an oversized (or >512MB, which throws ERR_STRING_TOO_LONG)
      // file into a string just to discard it or misclassify the throw.
      if (
        !forceFullReparse &&
        prior?.parseStatus === 'skipped_too_large' &&
        prior.sizeBytes === entry.sizeBytes
      ) {
        this.store.touchFileStat(
          fileRowId(repoId, entry.relativePath),
          entry.absolutePath,
          entry.sizeBytes,
          entry.mtimeNs,
        );
        return {
          parsed: 0,
          skipped: 1,
          unchanged: 0,
          failures: 0,
          unreadable: 0,
          factsChanged: false,
          contentReadFailed: false,
        };
      }
      this.store.replaceFileFacts(
        buildOversizedFileFacts({
          repoId,
          relativePath: entry.relativePath,
          absolutePath: entry.absolutePath,
          grammarId: planned.extractorId,
          sizeBytes: entry.sizeBytes,
          mtimeNs: entry.mtimeNs,
        }),
      );
      return {
        parsed: 0,
        skipped: 1,
        unchanged: 0,
        failures: 0,
        unreadable: 0,
        factsChanged: true,
        contentReadFailed: false,
      };
    }
    if (input.prepared === undefined) {
      throw new Error('Planned file work was not prepared.');
    }
    const readWaitStartedAt = input.timer.now();
    const prepared = await input.prepared;
    input.timer.add('hash', input.timer.now() - readWaitStartedAt);
    if (prepared.kind === 'read-failed')
      return failedReadOutcome(prepared.error);
    if (prepared.kind === 'unchanged') {
      this.store.touchFileStat(
        fileRowId(repoId, entry.relativePath),
        entry.absolutePath,
        entry.sizeBytes,
        entry.mtimeNs,
      );
      return {
        parsed: 0,
        skipped: 0,
        unchanged: 1,
        failures: 0,
        unreadable: 0,
        factsChanged: false,
        contentReadFailed: false,
      };
    }
    const result = await (prepared.extraction ??
      (this.activeExtractor ?? this.inProcessExtractor).extract(prepared.job));
    // Storage errors must reach the owned build transaction, not become
    // extraction failures followed by a file-symbol-only replacement.
    this.store.replaceFileFacts(result.facts);
    return {
      parsed: 1,
      skipped: 0,
      unchanged: 0,
      failures: result.failed ? 1 : 0,
      unreadable: 0,
      factsChanged: true,
      contentReadFailed: false,
    };
  }

  /**
   * Starts reading and hashing one planned file. A worker pool also starts
   * extracting it when its content changed; in process, extraction waits for
   * the writer so it never competes with it. Nothing here writes to the
   * store.
   */
  private prepareFileWork(input: {
    repoId: string;
    entry: ScannedSourceFile;
    target: FileExtractionTarget;
    prior: ExistingFileIndexEntry | undefined;
    forceFullReparse: boolean;
    allowParseWorkers: boolean;
  }): Promise<PreparedFileWork> {
    const { repoId, entry, target, prior, forceFullReparse } = input;
    const attempt = this.extractionAttempt;
    return fs.readFile(entry.absolutePath, 'utf8').then(
      (source): PreparedFileWork => {
        // Nobody awaits a read whose attempt already ended.
        if (attempt === undefined || attempt !== this.extractionAttempt)
          return { kind: 'unchanged' };
        const contentHash = computeContentHash(source);
        if (
          prior !== undefined &&
          prior.contentHash === contentHash &&
          !forceFullReparse
        )
          return { kind: 'unchanged' };
        const base = {
          repoId,
          relativePath: entry.relativePath,
          absolutePath: entry.absolutePath,
          source,
          sizeBytes: entry.sizeBytes,
          mtimeNs: entry.mtimeNs,
          contentHash,
        };
        const job: FileExtractionJob =
          target.kind === 'grammar'
            ? { ...base, kind: 'grammar', grammar: target.grammar }
            : { ...base, kind: 'non-code', extractorId: target.extractorId };
        const extractor = this.extractorForNextJob(input.allowParseWorkers);
        const extraction =
          extractor.parallelism > 1 ? extractor.extract(job) : undefined;
        // An aborted build may never await later prepared files.
        void extraction?.catch(() => undefined);
        return { kind: 'extract', job, extraction };
      },
      (error: unknown): PreparedFileWork => ({ kind: 'read-failed', error }),
    );
  }

  // Reads + validates the worktree's custom language config for ONE build
  // (Phase 6 Task 8). No worktree root, or no config file, is the documented
  // zero-cost no-op (a single failed readFile syscall in the latter case).
  // A malformed config never fails the build — it degrades to a report whose
  // one config-level diagnostic (index -1) surfaces in build warnings/status.
  private async resolveCustomLanguagesForBuild(): Promise<{
    report: CodeGraphCustomLanguagesReport | null;
    customGrammars: readonly CodeGraphGrammarDefinition[];
    fingerprint: string;
  }> {
    if (this.customLanguagesRootPath === undefined) {
      return {
        report: null,
        customGrammars: [],
        fingerprint: CODE_GRAPH_NO_CUSTOM_LANGUAGES_FINGERPRINT,
      };
    }
    const configPath = customLanguagesConfigPath(this.customLanguagesRootPath);
    const outcome = await resolveCustomLanguages({
      configPath,
      runtime: this.runtime,
    });
    if (outcome.kind === 'absent') {
      return {
        report: null,
        customGrammars: [],
        fingerprint: outcome.fingerprint.value,
      };
    }
    if (outcome.kind === 'config-error') {
      return {
        report: {
          configPath,
          loaded: [],
          diagnostics: [{ entryId: null, index: -1, message: outcome.error }],
        },
        customGrammars: [],
        fingerprint: outcome.fingerprint.value,
      };
    }
    return {
      report: outcome.report,
      customGrammars: outcome.grammars,
      fingerprint: outcome.fingerprint.value,
    };
  }

  public async buildOrUpdate(
    options?: CodeGraphInternalBuildOptions,
  ): Promise<CodeGraphBuildResult> {
    const forcedFull = new Set<string>();
    while (true) {
      const membershipBeforeAttempt = this.repositorySetChanged;
      try {
        return await this.buildOrUpdateAttempt(options, Array.from(forcedFull));
      } catch (error) {
        if (!(error instanceof ResolutionCandidateNeedsFullPass)) throw error;
        this.repositorySetChanged = membershipBeforeAttempt;
        const before = forcedFull.size;
        for (const repoId of error.repositoryIds) forcedFull.add(repoId);
        if (
          forcedFull.size === before ||
          forcedFull.size > this.repositories.length
        )
          throw error;
        // All publication rolled back. Retry only in a NEW owned transaction.
      }
    }
  }

  private async buildOrUpdateAttempt(
    options: CodeGraphInternalBuildOptions | undefined,
    forcedFullRepositoryIds: readonly string[],
  ): Promise<CodeGraphBuildResult> {
    this.lastResolutionProjectionCounters = null;
    this.filesNeedingExtraction = 0;
    this.extractionAttempt = {};
    // Phase timings observe the build; they never change what it does.
    const timer = new CodeGraphBuildTimer({
      db: this.db,
      now: this.now,
      walPath: this.walPath,
      prelude: options?.prelude,
    });
    let commitStartedAt: number | undefined;
    this.activeTimer = timer;
    let result: CodeGraphBuildResult;
    let commitMs = 0;
    try {
      result = await withImmediateTransactionAsync(this.db, async () => {
        const mode = options?.resolutionMode ?? 'full-reset';
        const candidate =
          options?.captureResolutionDependencies === true ||
          mode === 'incremental'
            ? new ResolutionCandidateBuildSession(
                this.db,
                this.store,
                this.repositories,
                mode,
                forcedFullRepositoryIds,
              )
            : undefined;
        try {
          const built = await this.buildOrUpdateInTransaction(
            options,
            timer,
            candidate,
          );
          const diagnostics = candidate?.getResult();
          if (diagnostics !== undefined && diagnostics !== null) {
            this.lastResolutionProjectionCounters = diagnostics.projection;
            setMetadataValue(
              this.db,
              'resolution_candidate_diagnostics',
              JSON.stringify({
                ...diagnostics,
                fullRepositoryRetries: forcedFullRepositoryIds.length,
              }),
            );
          }
          commitStartedAt = timer.now();
          return built;
        } catch (error) {
          // End the attempt before the rollback, so reads still in flight
          // can no longer start a pool.
          this.extractionAttempt = undefined;
          throw error;
        } finally {
          candidate?.close();
        }
      });
      // Measured before the parse pool shuts down, so commit time is only
      // the commit.
      commitMs =
        commitStartedAt === undefined ? 0 : timer.now() - commitStartedAt;
    } finally {
      this.activeTimer = undefined;
      this.extractionAttempt = undefined;
      this.store.endBulkSymbolFts();
      const extractor = this.activeExtractor;
      this.activeExtractor = undefined;
      await extractor?.close();
    }
    timer.persistAfterCommit(commitMs, Date.now());
    return { ...result, timings: timer.result() };
  }

  private async buildOrUpdateInTransaction(
    options: CodeGraphInternalBuildOptions | undefined,
    timer: CodeGraphBuildTimer,
    candidate?: ResolutionCandidateBuildSession,
  ): Promise<CodeGraphBuildResult> {
    const startedAt = Date.now();
    // Read the portable projection before timer/metadata writes can alter the
    // view. The outer build transaction keeps this read consistent with the
    // facts later published below.
    const priorSummaryProjection = readCodeGraphSummaryProjectionFromDatabase(
      this.db,
    );
    const prepareStartedAt = timer.now();
    // Read before this build writes anything: whether this database has ever
    // completed a graph, for time to first graph.
    timer.begin(
      getMetadataValue(this.db, 'completed_build_at') === null &&
        getMetadataValue(this.db, 'last_build_at') === null,
    );
    let filesScanned = 0;
    let filesParsed = 0;
    let filesUnchanged = 0;
    let filesSkipped = 0;
    let filesRemoved = 0;
    let parseFailures = 0;
    let filesUnreadable = 0;
    let contentVerificationIncomplete = false;
    const repositoriesWithHeads = await Promise.all(
      this.repositories.map(async (repository) => ({
        ...repository,
        gitHead: await gitHeadFor(repository.rootPath),
      })),
    );
    const repositoryMembershipChanged = this.store.reconcileRepositories(
      repositoriesWithHeads,
    );
    let factsChanged = this.repositorySetChanged || repositoryMembershipChanged;
    if (factsChanged) candidate?.markAllGlobal('repository-membership');
    this.repositorySetChanged = false;
    for (const repository of this.repositories) {
      if (
        await resolutionInputsChanged(
          repository.rootPath,
          getMetadataValue(this.db, `resolution_inputs:${repository.repoId}`),
        )
      ) {
        factsChanged = true;
        candidate?.markGlobal(repository.repoId, 'external-resolution-input');
      }
    }

    // Custom language config: read + validated once per build; the effective
    // grammar list (built-ins + validated customs) and the scanner's custom
    // extension set both derive from it. Persisted to graph metadata so
    // `getStatus` reports the LAST build's outcome even from a fresh engine.
    const customLanguages = await this.resolveCustomLanguagesForBuild();
    const extractorChanged =
      getMetadataValue(this.db, 'extractor_version') !==
      String(CODE_GRAPH_EXTRACTOR_VERSION);
    const customLanguagesChanged =
      getMetadataValue(this.db, 'custom_languages_fingerprint') !==
      customLanguages.fingerprint;
    // The extractor or grammar configuration moves forward with this build, so
    // every prior fact is stale: an unreadable file cannot keep its rows (its
    // unchanged size/mtime would later hide that it was never reparsed).
    const configurationChanged = extractorChanged || customLanguagesChanged;
    const forceFullReparse =
      configurationChanged || options?.forceReparse === true;
    factsChanged ||= extractorChanged || customLanguagesChanged;
    if (
      extractorChanged ||
      customLanguagesChanged ||
      options?.forceReparse === true
    )
      candidate?.markAllGlobal('extractor-configuration');
    if (customLanguages.customGrammars.length > 0)
      candidate?.markAllGlobal('custom-grammar');
    const effectiveGrammars = mergeEffectiveGrammars(
      customLanguages.customGrammars,
    );
    const customExtensions = customLanguages.customGrammars.flatMap(
      (definition) => definition.extensions,
    );
    setMetadataValue(
      this.db,
      'custom_languages',
      customLanguages.report === null
        ? ''
        : JSON.stringify(customLanguages.report),
    );
    setMetadataValue(
      this.db,
      'custom_languages_fingerprint',
      customLanguages.fingerprint,
    );

    timer.add('prepare', timer.now() - prepareStartedAt - timer.total('fts'));
    timer.persist('prepare');

    const scans = new Map<string, ScanDiagnostics>();
    for (const repository of this.repositories) {
      const scanStartedAt = timer.now();
      const scan: ScanDiagnostics = {
        eligibleFiles: 0,
        unsupportedFiles: 0,
        excludedFiles: 0,
        examples: [],
      };
      // Listed files that exist but could not be stat'ed: they keep their
      // facts (they are not removed) and count as unreadable, unless the
      // extractor configuration changed (then they are removed and re-added
      // once readable).
      const unreadablePaths = new Set<string>();
      const scanned = await enumerateSourceFiles(repository.rootPath, {
        customExtensions,
        onUnreadable: (relativePath) => unreadablePaths.add(relativePath),
        onDisposition: (relativePath, disposition) => {
          if (disposition === 'eligible') scan.eligibleFiles++;
          else {
            if (disposition === 'unsupported') scan.unsupportedFiles++;
            else scan.excludedFiles++;
            if (scan.examples.length < 10) scan.examples.push(relativePath);
          }
        },
      });
      scans.set(repository.repoId, scan);
      filesScanned += scanned.length;
      const existing = this.store.listFileIndex(repository.repoId);
      const existingByPath = new Map(
        existing.map((candidate) => [candidate.relativePath, candidate]),
      );
      const plan = planFileWork(
        scanned,
        configurationChanged
          ? existing
          : existing.filter(
              (entry) => !unreadablePaths.has(entry.relativePath),
            ),
        {
          forceFullReparse: forceFullReparse || options?.verifyContent === true,
        },
      );
      if (unreadablePaths.size > 0) {
        filesUnreadable += unreadablePaths.size;
        contentVerificationIncomplete = true;
        candidate?.markGlobal(repository.repoId, 'content-read-failed');
      }
      filesUnchanged += plan.unchanged;
      const toRemove = [...plan.toRemove];
      const toParsePaths = new Set(
        plan.toParse.map((entry) => entry.relativePath),
      );
      for (const entry of scanned) {
        if (!toParsePaths.has(entry.relativePath)) {
          this.store.touchFileStat(
            fileRowId(repository.repoId, entry.relativePath),
            entry.absolutePath,
            entry.sizeBytes,
            entry.mtimeNs,
          );
        }
      }
      timer.add('scan', timer.now() - scanStartedAt);

      const planned = plan.toParse.map((entry): PlannedFileWork => {
        const effectiveGrammar = effectiveGrammarForPath(
          effectiveGrammars,
          entry.relativePath,
        );
        const nonCodeExtractor =
          effectiveGrammar === undefined
            ? nonCodeExtractorForPath(entry.relativePath)
            : undefined;
        const extractorId =
          effectiveGrammar?.definition.id ?? nonCodeExtractor?.id;
        if (extractorId === undefined) return { kind: 'skip' };
        if (entry.sizeBytes > CODE_GRAPH_MAX_FILE_BYTES)
          return { kind: 'oversized', extractorId };
        return {
          kind: 'extract',
          target:
            effectiveGrammar !== undefined
              ? { kind: 'grammar', grammar: effectiveGrammar }
              : { kind: 'non-code', extractorId },
        };
      });
      // Files whose facts this repository's batch actually replaced or
      // removed. Once they are most of the repository (a cold build, a forced
      // or extractor-version reparse), the symbol search indexes are rebuilt
      // once at the end instead of maintained per file. Counting only real
      // replacements keeps stat-only changes (a branch switch and back) on
      // the per-file path.
      let factsReplaced = 0;
      const deferSymbolFtsOnceLarge = (pendingRemovals: number): void => {
        if (
          deferSymbolFtsForBatch(
            factsReplaced + pendingRemovals,
            existing.length,
          )
        )
          this.store.beginBulkSymbolFts();
      };
      const fileForceFullReparse = (
        prior: ExistingFileIndexEntry | undefined,
      ): boolean =>
        forceFullReparse ||
        (options?.verifyContent === true && prior?.parseStatus === 'failed');
      // Reads, hashes and extraction run ahead of the writer in a bounded
      // window; outcomes are applied strictly in plan order below.
      const prepared = new Map<number, Promise<PreparedFileWork>>();
      let nextToPrepare = 0;
      for (const [index, entry] of plan.toParse.entries()) {
        // The window widens once a worker pool has started.
        const window = Math.max(
          PREPARE_WINDOW_MIN_FILES,
          (this.activeExtractor?.parallelism ?? 1) * PREPARE_WINDOW_PER_WORKER,
        );
        while (
          nextToPrepare < plan.toParse.length &&
          nextToPrepare < index + window
        ) {
          const work = planned[nextToPrepare];
          if (work.kind === 'extract') {
            const pending = plan.toParse[nextToPrepare];
            const prior = existingByPath.get(pending.relativePath);
            prepared.set(
              nextToPrepare,
              this.prepareFileWork({
                repoId: repository.repoId,
                entry: pending,
                target: work.target,
                prior,
                forceFullReparse: fileForceFullReparse(prior),
                allowParseWorkers: customLanguages.customGrammars.length === 0,
              }),
            );
          }
          nextToPrepare++;
        }
        const work = planned[index];
        const fileStartedAt = timer.now();
        const hashBefore = timer.total('hash');
        const ftsBefore = timer.total('fts');
        const prior = existingByPath.get(entry.relativePath);
        candidate?.preserve(fileRowId(repository.repoId, entry.relativePath));
        if (work.kind === 'skip') continue;
        const outcome = await this.applyPlannedFile({
          repoId: repository.repoId,
          entry,
          planned: work,
          prior,
          forceFullReparse: fileForceFullReparse(prior),
          prepared: prepared.get(index),
          timer,
        });
        prepared.delete(index);
        if (outcome.factsChanged) {
          factsReplaced++;
          deferSymbolFtsOnceLarge(0);
        }
        filesParsed += outcome.parsed;
        filesSkipped += outcome.skipped;
        filesUnchanged += outcome.unchanged;
        parseFailures += outcome.failures;
        filesUnreadable += outcome.unreadable;
        // A read failure keeps prior facts, except under a changed extractor
        // configuration, where they are stale (see `configurationChanged`).
        if (outcome.unreadable > 0 && configurationChanged)
          toRemove.push(entry.relativePath);
        factsChanged ||= outcome.factsChanged;
        if (outcome.factsChanged)
          candidate?.changed(
            repository.repoId,
            fileRowId(repository.repoId, entry.relativePath),
          );
        if (outcome.contentReadFailed)
          candidate?.markGlobal(repository.repoId, 'content-read-failed');
        contentVerificationIncomplete ||= outcome.contentReadFailed;
        // File processing excluding the time it waited for its read and hash
        // and its separately measured FTS work.
        timer.add(
          'parse',
          timer.now() -
            fileStartedAt -
            (timer.total('hash') - hashBefore) -
            (timer.total('fts') - ftsBefore),
        );
      }

      for (const relativePath of toRemove)
        candidate?.preserve(fileRowId(repository.repoId, relativePath));
      deferSymbolFtsOnceLarge(toRemove.length);
      const removalFtsBefore = timer.total('fts');
      timer.measure('scan', () =>
        this.store.removeFiles(repository.repoId, toRemove),
      );
      timer.add('scan', -(timer.total('fts') - removalFtsBefore));
      for (const relativePath of toRemove)
        candidate?.changed(
          repository.repoId,
          fileRowId(repository.repoId, relativePath),
          true,
        );
      filesRemoved += toRemove.length;
      factsChanged ||= toRemove.length > 0;
    }
    this.store.endBulkSymbolFts();
    timer.persist('scan', 'hash', 'parse');

    const computeDerived = options?.computeDerived ?? true;
    const derivedNeedsRefresh =
      computeDerived &&
      (factsChanged || getMetadataValue(this.db, 'derived_at') === null);
    // Deferral moves derived analysis and its diagnostics out of this
    // transaction (see deferred-derived.ts); only a build that would run
    // them defers.
    const deferDerived = derivedNeedsRefresh && options?.deferDerived === true;
    const derived: CodeGraphDerivedRepoStats[] = [];
    if (candidate !== undefined && candidate.needsResolution(factsChanged))
      candidate.run(timer);
    if (factsChanged && candidate === undefined) {
      const dependencies = new SqliteResolutionDependencyWriter(this.db);
      for (const repository of this.repositories)
        dependencies.invalidateMetadata(repository.repoId);
    }
    if (
      factsChanged &&
      candidate === undefined &&
      options?.resolutionMode === 'full-diff'
    ) {
      this.lastResolutionProjectionCounters = runFullResolutionDiff(
        this.db,
        this.store,
        this.repositories,
        timer,
      );
    }
    if (
      factsChanged &&
      candidate === undefined &&
      options?.resolutionMode !== 'full-diff'
    ) {
      // Shared post-processing: identical for full builds and incremental updates.
      timer.measure('resetMs', () => {
        this.store.resetResolutions();
        this.store.nullDanglingEdgeTargets();
      });
      for (const repository of this.repositories) {
        const resolver = new TsModuleResolver(repository.rootPath);
        timer.measure('importsMs', () =>
          resolveImportEdges({
            store: this.store,
            resolver,
            repoId: repository.repoId,
            rootPath: repository.rootPath,
          }),
        );
        setMetadataValue(
          this.db,
          `resolution_inputs:${repository.repoId}`,
          JSON.stringify(resolver.getInputFingerprints()),
        );
        // Doc-link resolution runs after import-edge resolution (so any future
        // shared-target-resolution refactor stays consistent with the
        // "code first, then docs" order) and before call resolution — call
        // binding only ever looks at CALLS/REFERENCES edges, so the relative
        // order between doc-link and call resolution is not actually
        // load-bearing, but is fixed here for a single documented pass order.
        timer.measure('configExtendsMs', () =>
          resolveConfigExtendsEdges({
            store: this.store,
            repoId: repository.repoId,
            rootPath: repository.rootPath,
          }),
        );
        timer.measure('docLinksMs', () =>
          resolveDocLinkEdges({
            store: this.store,
            repoId: repository.repoId,
            rootPath: repository.rootPath,
          }),
        );
        // IPC resolution runs after doc-link and before call resolution, same
        // "fixed for one documented pass order" reasoning as above: it only
        // touches IPC_HANDLES/IPC_INVOKES edges, which no other resolver in
        // this pipeline reads or writes, so the ordering relative to its
        // neighbors is not load-bearing either.
        timer.measure('ipcMs', () =>
          resolveIpcEdges({ store: this.store, repoId: repository.repoId }),
        );
        // Workflow-action resolution runs after IPC resolution and before call
        // resolution, same "fixed for one documented pass order" reasoning as
        // its neighbors above: it only touches USES_PIPELINE_ACTION edges
        // (workflow_job source, action.yml/action.yaml file-symbol target)
        // that no other resolver in this pipeline reads or writes, so its
        // position relative to its neighbors is not load-bearing either.
        timer.measure('workflowActionsMs', () =>
          resolveWorkflowActionEdges({
            store: this.store,
            repoId: repository.repoId,
          }),
        );
        timer.measure('callsMs', () =>
          resolveCallEdges({ store: this.store, repoId: repository.repoId }),
        );
        timer.measure('testsMs', () =>
          linkTests({ store: this.store, repoId: repository.repoId }),
        );
      }
      timer.persist(
        'resetMs',
        'importsMs',
        'configExtendsMs',
        'docLinksMs',
        'ipcMs',
        'workflowActionsMs',
        'callsMs',
        'testsMs',
      );
    }
    // Store fact writers maintain trusted file projections. Repair legacy or
    // cold mappings once even when no source facts changed.
    const mappingRepairNeeded = !isSymbolFtsMappingTrusted(this.db);
    if (mappingRepairNeeded) {
      timer.measure('fts', () => rebuildSymbolFts(this.db));
    }
    if (factsChanged || mappingRepairNeeded) timer.persist('fts');
    setMetadataValue(
      this.db,
      'extractor_version',
      String(CODE_GRAPH_EXTRACTOR_VERSION),
    );
    const lastBuildAt = nextLastBuildAt(
      getMetadataValue(this.db, 'last_build_at'),
    );
    setMetadataValue(this.db, 'last_build_at', String(lastBuildAt));

    // Derived analysis (communities + flows) runs after every resolver pass
    // and the FTS rebuild above, on the fresh post-resolution graph. Gated on
    // `computeDerived` (default TRUE for every real build) so the one caller
    // that opts out -- impact/before-graph.ts's ephemeral scoped rebuild --
    // never pays this cost. `computeDerivedForRepo` itself yields once
    // between its two O(graph) analysis stages (see analysis/derived.ts's
    // module comment); by the time each iteration's `await` resolves, the
    // event loop has already had a turn, so this loop does not need its own
    // additional per-repo yield on top of that.
    // Changed facts invalidate any previously recorded derived freshness even
    // when this caller opted out of derived work or every analysis fails. A
    // later normal build can then repair the derived tables on an otherwise
    // zero-mutation pass. Snapshot import uses the same missing-marker
    // contract after clearing its derived rows.
    if (factsChanged) {
      deleteMetadataValue(this.db, 'derived_at');
    }
    const freshness = contentVerificationIncomplete
      ? 'stat'
      : forceFullReparse
        ? 'reparsed'
        : options?.verifyContent === true
          ? 'content'
          : 'stat';
    const reusableProjection =
      !factsChanged &&
      !derivedNeedsRefresh &&
      priorSummaryProjection.state === 'ready'
        ? priorSummaryProjection.projection
        : undefined;
    if (deferDerived) {
      // Publish now: the graph is complete and searchable; communities,
      // flows and diagnostics follow in `completeDeferredDerived`. Until
      // then the earlier analysis is reported as stale.
      const diagnosticsStartedAt = timer.now();
      recordDeferredDerived({
        db: this.db,
        repoIds: this.repositories.map((repository) => repository.repoId),
        scans,
        freshness,
        factsChanged,
      });
      markGraphDiagnosticsStale({ db: this.db, scans, freshness });
      timer.add('diagnostics', timer.now() - diagnosticsStartedAt);
      timer.persist('diagnostics');
      timer.persistTransactionTotals();
      setMetadataValue(this.db, 'completed_build_at', String(Date.now()));
      this.publishSummaryProjection(reusableProjection);
      return {
        filesScanned,
        filesParsed,
        filesUnchanged,
        filesSkipped,
        filesRemoved,
        parseFailures,
        ...(filesUnreadable > 0 ? { filesUnreadable } : {}),
        symbolCount: this.store.countSymbols(),
        edgeCount: this.store.countEdges(),
        durationMs: Date.now() - startedAt,
        derived,
        customLanguages: customLanguages.report,
        factsChanged,
        lastBuildAt,
        derivedDeferred: true,
      };
    }
    if (derivedNeedsRefresh) {
      clearDeferredDerived(this.db);
      const derivedStartedAt = timer.now();
      for (const repository of this.repositories) {
        try {
          derived.push(
            await computeDerivedForRepo({
              store: this.store,
              repoId: repository.repoId,
            }),
          );
        } catch (error) {
          // Defensive total-guarantee: `computeDerivedForRepo` catches its
          // own analysis failures, but its error-REPORTING path reads
          // `getDerivedStats` from the store -- if THAT read throws too (a
          // genuinely broken db handle), the rejection lands here instead
          // of failing the whole build. Counts are hardcoded to 0 because
          // the one honest source for them is exactly what just threw.
          derived.push({
            repoId: repository.repoId,
            computed: false,
            communityCount: 0,
            flowCount: 0,
            communitiesSkipped: false,
            flowsGlobalCapReached: false,
            warnings: [
              `derived analysis failed unexpectedly for ${repository.repoId}: ${error instanceof Error ? error.message : String(error)}`,
            ],
          });
        }
      }
      // Only stamp `derived_at` when at least one repository's derived
      // analysis actually completed -- an all-failed build (every repo's
      // analysis stage threw) must not claim derived data is fresh.
      if (derived.some((entry) => entry.computed)) {
        setMetadataValue(this.db, 'derived_at', String(Date.now()));
      }
      timer.add('derived', timer.now() - derivedStartedAt);
      timer.persist('derived');
    } else if (computeDerived) {
      for (const repository of this.repositories) {
        const stats = this.store.getDerivedStats(repository.repoId);
        derived.push({
          repoId: repository.repoId,
          computed: false,
          communityCount: stats.communityCount,
          flowCount: stats.flowCount,
          communitiesSkipped: false,
          flowsGlobalCapReached: false,
          warnings: [],
        });
      }
    }
    const diagnosticsStartedAt = timer.now();
    recordGraphDiagnostics({
      db: this.db,
      scans,
      derived,
      derivedRefreshed: derivedNeedsRefresh,
      computeDerived,
      factsChanged,
      freshness,
    });
    timer.add('diagnostics', timer.now() - diagnosticsStartedAt);
    timer.persist('diagnostics');
    timer.persistTransactionTotals();
    setMetadataValue(this.db, 'completed_build_at', String(Date.now()));
    this.publishSummaryProjection(reusableProjection);

    return {
      filesScanned,
      filesParsed,
      filesUnchanged,
      filesSkipped,
      filesRemoved,
      parseFailures,
      ...(filesUnreadable > 0 ? { filesUnreadable } : {}),
      symbolCount: this.store.countSymbols(),
      edgeCount: this.store.countEdges(),
      durationMs: Date.now() - startedAt,
      derived,
      customLanguages: customLanguages.report,
      factsChanged,
      lastBuildAt,
    };
  }

  private publishSummaryProjection(
    reuseProjection?: CodeGraphSummaryProjectionV1,
  ): void {
    publishCodeGraphSummaryProjection(this.db, {
      ...(reuseProjection === undefined ? {} : { reuseProjection }),
      ...(this.customLanguagesRootPath === undefined
        ? {}
        : { worktreeRootPath: this.customLanguagesRootPath }),
    });
  }

  /**
   * Runs the derived analysis a `deferDerived` build left pending, exactly
   * as that build would have run it inline; a no-op when nothing is pending.
   */
  public async completeDeferredDerived(): Promise<CodeGraphDeferredDerivedResult> {
    // Track every outstanding call without changing existing concurrency policy.
    this.activeDeferredAnalyses += 1;
    try {
      return await completeDeferredCodeGraphDerived({
        db: this.db,
        store: this.store,
        now: this.now,
        ...(this.customLanguagesRootPath === undefined
          ? {}
          : { worktreeRootPath: this.customLanguagesRootPath }),
      });
    } finally {
      this.activeDeferredAnalyses -= 1;
    }
  }

  /** Synchronously repair metadata through this engine's existing idle writer. */
  public repairSummaryProjection(): BackfillCodeGraphSummaryProjectionResult {
    if (this.closed) return { state: 'error', classification: 'io' };
    if (
      this.activeTimer !== undefined ||
      this.activeDeferredAnalyses > 0 ||
      hasActiveCodeGraphWriteTransaction(this.db)
    ) {
      return { state: 'error', classification: 'busy' };
    }
    return backfillCodeGraphSummaryProjection(this.dbPath, {
      db: this.db,
      ...(this.customLanguagesRootPath === undefined
        ? {}
        : { worktreeRootPath: this.customLanguagesRootPath }),
    });
  }

  public getStatus(): CodeGraphStatus {
    const lastBuildRaw = getMetadataValue(this.db, 'last_build_at');
    const derivedAtRaw = getMetadataValue(this.db, 'derived_at');
    const derivedStats = this.store.getDerivedStats();
    // '' is the persisted "last build saw no config" marker (see
    // buildOrUpdate); parseCustomLanguagesReport degrades corrupt/legacy
    // metadata to null rather than throwing out of a status read.
    const customLanguagesRaw = getMetadataValue(this.db, 'custom_languages');
    const customLanguages =
      customLanguagesRaw === null || customLanguagesRaw === ''
        ? null
        : parseCustomLanguagesReport(customLanguagesRaw);
    return {
      diagnostics: readGraphDiagnostics(this.db),
      schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      extractorVersion: CODE_GRAPH_EXTRACTOR_VERSION,
      repositories: this.store.listRepositories().map((repository) => ({
        repoId: repository.repoId,
        rootPath: repository.rootPath,
        gitHead: repository.gitHead,
        fileCount: this.store.countFiles(repository.repoId),
      })),
      symbolCount: this.store.countSymbols(),
      edgeCount: this.store.countEdges(),
      unresolvedEdgeCount: this.store.countUnresolvedEdges(),
      filesWithErrors: this.store.countFilesWithErrors(),
      lastBuildAt: lastBuildRaw === null ? null : Number(lastBuildRaw),
      communityCount: derivedStats.communityCount,
      flowCount: derivedStats.flowCount,
      derivedAt: derivedAtRaw === null ? null : Number(derivedAtRaw),
      customLanguages,
    };
  }

  public close(): void {
    this.closed = true;
    // Only dispose a runtime this engine created; an injected (caller-owned)
    // runtime is left intact for the injector to keep reusing.
    if (this.ownsRuntime) {
      this.runtime.dispose();
    }
    // A desktop read worker may keep a read-only connection open between
    // requests, and any open connection stops this close from checkpointing
    // and deleting the WAL. Empty it explicitly so a build's WAL, up to its
    // whole transaction, never outlives the build. Without other connections
    // the close below still removes the file. A reader mid-transaction can
    // make this a partial checkpoint (it waits up to busy_timeout); that
    // leaves the WAL as it was before this step, never wrong data.
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Closing must not fail on a checkpoint; SQLite retries it later.
    }
    this.db.close();
  }
}
