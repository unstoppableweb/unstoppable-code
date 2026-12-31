import { includeStandaloneChatHistory } from './feedback-history';
import { isWorkflowAuditTranscript } from '../observability/workflow-transcripts';
import {
  type AddFileOptions,
  FeedbackArchiveSizeLimitError,
  FeedbackBundleBuilder,
  MAX_FILE_BYTES,
  checkFeedbackSourceFile,
  normalizeZipPath,
  isPathWithinRoot,
  safeLstat,
} from './feedback-archive';
export { MAX_FILE_BYTES } from './feedback-archive';
import { parseJson, withheldIfCredential } from './feedback-scrub';
import { isClaimableWorktreeId } from '../lib/animals';
import { FeedbackReportErrorSchema } from '@canopy/protocol/feedback-report';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { createReadStream, type Dirent, type ReadStream } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import {
  cpus,
  homedir,
  hostname,
  release,
  totalmem,
  type,
  userInfo,
  version,
} from 'node:os';
import {
  basename,
  dirname,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32 as win32Path,
} from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  createForeignCrashDumpFilter,
  hasWin32ShortNameComponent,
  readMinidumpExecutablePath,
  type CrashDumpClassification,
} from '@canopy/desktop-instrumentation/node';
import {
  COWORK_HOME_WORKTREE_ID,
  FEEDBACK_AREAS,
  MODEL_HARNESS_OVERRIDES_VERSION,
  STANDALONE_CHAT_PROJECT_ID,
  getModelHarnessAssignmentSnapshot,
  type FeedbackArea,
  type FeedbackContextSnapshot,
  type FeedbackPrepareRequest,
  type FeedbackPrepareResponse,
  type FeedbackWorkspaceSelection,
  type LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import type {
  AgentAuditEntry,
  AgentAuditEventType,
} from '@canopy/execution-engine/types/observability';
import {
  AGENT_AUDIT_EVENT_TYPES,
  parseAgentAuditEventType,
} from '@canopy/execution-engine/types/observability';
import {
  getAgentObservabilityAuditDir,
  getAgentObservabilityDiagnosticsDir,
  getAgentObservabilitySnapshotPath,
  getAgentObservabilityTranscriptFilePath,
  getBundlesIndexFilePath,
  getChatProjectProjectFilePath,
  getChatProjectsFilePath,
  getDataDir,
  getMcpServersIndexFilePath,
  getPipelinePluginPreferencesFilePath,
  getWorkspaceChatTabsFilePath,
  getWorktreeSummaryFilePath,
  getWorkspaceScriptRunDir,
  preferencesReadPaths,
  w5RecordReadPaths,
} from '../lib/paths';
import { trackedPlansFileUnder } from '@canopy/core-runtime/node/plans';
import { worktreeRowUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { worktreeSavedReferences } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { isErrnoException } from '../lib/type-guards';
import { isSealedChatScope } from '../lib/chat-scope-file-codec';
import { validateId } from '../lib/validation';
import { flushMainProcessLogging } from '../lib/main-process-logging';
import {
  isMcpServerReadRefusal,
  isMcpServerReplyInvalidRefusal,
  readMcpServerIndexFromDaemon,
} from '../lib/daemon-mcp-server-route';
import type { MainLogFlushResult } from '../lib/async-main-log-sink';
import { listCrashDumpFiles } from '../observability/crash-dump-sweep';
import {
  flushActiveMemoryLog,
  MEMORY_LOG_FILE_NAME,
} from '../memory-log/memory-log';

const MAX_OUTPUT_FILENAME_ATTEMPTS = 100;
const FEEDBACK_VERSION = 1;
const MAIN_LOG_FEEDBACK_FLUSH_TIMEOUT_MS = 1000;
const CRASH_DUMPS_ZIP_DIR = 'system-logs/crash-dumps';
const CRASH_DUMP_FEEDBACK_MAX_COUNT = 5;
const CRASH_DUMP_FEEDBACK_MAX_FILE_BYTES = 16 * 1024 * 1024;
const CRASH_DUMP_FEEDBACK_MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const CRASH_DUMP_BUNDLE_KEEP_REASONS: ReadonlySet<
  CrashDumpClassification['reason']
> = new Set(['not_node', 'app_bundle', 'inside_app_root']);
const TRANSCRIPT_WORKTREE_EVENT_INCLUSION: Record<
  AgentAuditEventType,
  boolean
> = {
  worktree_chat: true,
  chat_summary: true,
  chat_handoff_summary: true,
  archive_summary: true,
  standalone_chat: false,
  app_advisor: false,
  pipeline_editor: false,
  pipeline_agent_turn: false,
  pipeline_advisor: false,
  pr_generation: false,
  pr_split_planning: false,
  commit_message_generation: false,
  branch_naming: false,
  cron_generation: false,
  automation_if_command_generation: false,
  worktree_summary: false,
  worktree_plan_chat: false,
  worktree_plan_diagram: false,
  code_review_annotations: false,
  code_review_diagram: false,
  local_memory_consolidation: false,
  local_memory_chat_profile: false,
  skill_suggestion_scan: false,
  managed_delegation: false,
};

const TRANSCRIPT_CHAT_EVENT_INCLUSION: Record<AgentAuditEventType, boolean> = {
  standalone_chat: true,
  app_advisor: true,
  archive_summary: true,
  chat_summary: true,
  chat_handoff_summary: true,
  worktree_chat: false,
  pipeline_editor: false,
  pipeline_agent_turn: false,
  pipeline_advisor: false,
  pr_generation: false,
  pr_split_planning: false,
  commit_message_generation: false,
  branch_naming: false,
  cron_generation: false,
  automation_if_command_generation: false,
  worktree_summary: false,
  worktree_plan_chat: false,
  worktree_plan_diagram: false,
  code_review_annotations: false,
  code_review_diagram: false,
  local_memory_consolidation: false,
  local_memory_chat_profile: false,
  skill_suggestion_scan: false,
  managed_delegation: false,
};

function includedTranscriptEvents(
  inclusion: Record<AgentAuditEventType, boolean>,
): ReadonlySet<AgentAuditEventType> {
  return new Set<AgentAuditEventType>(
    AGENT_AUDIT_EVENT_TYPES.filter((eventType) => inclusion[eventType]),
  );
}

const TRANSCRIPT_WORKTREE_EVENTS: ReadonlySet<AgentAuditEventType> =
  includedTranscriptEvents(TRANSCRIPT_WORKTREE_EVENT_INCLUSION);
const TRANSCRIPT_CHAT_EVENTS: ReadonlySet<AgentAuditEventType> =
  includedTranscriptEvents(TRANSCRIPT_CHAT_EVENT_INCLUSION);

interface FeedbackCrashDumpsSummary {
  included: number;
  sidecarPath: string;
  mayContainMemoryContents: true;
}

interface CollectedFeedbackFiles {
  crashDumps: FeedbackCrashDumpsSummary | undefined;
}

interface NormalizedFeedbackRequest {
  description: string;
  area: FeedbackArea;
  workspaceSelections: FeedbackWorkspaceSelection[];
  chatProjectIds: string[];
  includeChatDetails: boolean;
  includePipelineExecutions: boolean;
}

interface ReservedFeedbackOutput {
  filename: string;
  outputPath: string;
  fileHandle: FileHandle;
}

interface PipelineExecutionSnapshot {
  id: string;
  pipelineId: string;
  pipelineName: string;
  status: string;
  startedAt: string;
  sourcePath: string;
  stateFilename: string;
  executionDirName: string;
  completedAt?: string;
  eventName?: string;
  projectId?: string;
  worktreeId?: string;
  planId?: string;
  planModified?: boolean;
  hasPlan?: boolean;
  hasReport?: boolean;
  rerunSourceId?: string;
  parentExecutionId?: string;
  parentStepId?: string;
  parentAttempt?: number;
  parentIteration?: number;
  hidden?: boolean;
  triggerSource?: unknown;
}

interface PipelineExecutionSummarySnapshot {
  id: string;
  pipeline_id: string;
  pipeline_name: string;
  status: string;
  started_at: string;
  completed_at?: string;
  event_name?: string;
  project_id?: string;
  worktree_id?: string;
  plan_id?: string;
  plan_modified?: boolean;
  has_plan?: boolean;
  has_report?: boolean;
  rerun_source_id?: string;
  parent_execution_id?: string;
  parent_step_id?: string;
  parent_attempt?: number;
  parent_iteration?: number;
  hidden?: boolean;
  trigger_source?: unknown;
}

export type FeedbackBundleDestination = 'downloads' | 'temp';

export interface PrepareFeedbackBundleOptions {
  allowEmptyDescription?: boolean;
  bounded?: boolean;
  destination?: FeedbackBundleDestination;
  includeCrashDumps?: boolean;
  crashDumpsTooLarge?: boolean;
  crashReport?: { readonly dumpNames: readonly string[] };
  oversizedRetryContext?: FeedbackContextSnapshot;
}

export async function prepareFeedbackBundle(
  request: FeedbackPrepareRequest,
  options?: PrepareFeedbackBundleOptions,
): Promise<FeedbackPrepareResponse> {
  const destination: FeedbackBundleDestination =
    options?.destination ?? 'downloads';
  const description = request.description.trim();
  if (!options?.allowEmptyDescription && description.length === 0)
    throw new Error('Feedback description is required');
  const normalized: NormalizedFeedbackRequest = {
    description,
    ...normalizeScope(request),
  };
  const reportError =
    request.error === undefined
      ? undefined
      : FeedbackReportErrorSchema.parse(request.error);
  const preparedAtDate = new Date();
  const preparedAt = preparedAtDate.toISOString();
  const builder = new FeedbackBundleBuilder(
    options?.bounded,
    options?.oversizedRetryContext !== undefined,
  );
  let reservedOutput: ReservedFeedbackOutput | null = null;

  try {
    const collected = options?.crashReport
      ? await collectCrashReportFiles(builder, options.crashReport.dumpNames)
      : await collectFeedbackFiles(
          builder,
          normalized,
          options?.includeCrashDumps === true,
          options?.crashDumpsTooLarge === true,
          options?.oversizedRetryContext,
        );
    const harnessSnapshot = getModelHarnessAssignmentSnapshot();
    builder.addManifest({
      ...(reportError ? { error: reportError } : {}),
      version: FEEDBACK_VERSION,
      preparedAt,
      description: normalized.description,
      area: normalized.area,
      workspaceSelections: normalized.workspaceSelections,
      chatProjectIds: normalized.chatProjectIds,
      includeChatDetails: normalized.includeChatDetails,
      includePipelineExecutions: normalized.includePipelineExecutions,
      ...(collected.crashDumps === undefined
        ? {}
        : { crashDumps: collected.crashDumps }),
      app: {
        version: app.getVersion(),
        runtimeMode: app.isPackaged ? 'prod' : 'dev',
        platform: hostPlatformOperatingSystem(),
        arch: process.arch,
        electron: process.versions.electron,
        node: process.versions.node,
      },
      machine: {
        hostname: hostname(),
        osType: type(),
        osRelease: release(),
        osVersion: version(),
        totalMemoryBytes: totalmem(),
        cpuCount: cpus().length,
      },
      modelHarnessAssignments: {
        persistenceSchemaVersion: MODEL_HARNESS_OVERRIDES_VERSION,
        revision: harnessSnapshot.revision,
        assignments: Object.fromEntries(
          harnessSnapshot.assignments.map((assignment) => [
            assignment.modelId,
            {
              source: assignment.source,
              harness: assignment.harness,
              defaultHarness: assignment.defaultHarness,
              configurable: assignment.configurable,
              overridden: assignment.overridden,
            },
          ]),
        ),
      },
    });
    reservedOutput = await reserveFeedbackOutput(preparedAtDate, destination);
    try {
      await builder.writeTo(reservedOutput.fileHandle, options?.bounded);
    } finally {
      await closeFileHandle(reservedOutput.fileHandle);
    }
    const outputStat = await stat(reservedOutput.outputPath);
    return {
      filename: reservedOutput.filename,
      absolutePath: reservedOutput.outputPath,
      createdAt: preparedAt,
      sizeBytes: outputStat.size,
    };
  } catch (error) {
    if (reservedOutput !== null) {
      await closeReservedOutput(reservedOutput).catch(() => undefined);
      releaseTemporaryFeedbackBundle(reservedOutput.outputPath);
    }
    throw error;
  }
}

const activeTemporaryOutputs = new Set<string>();
const STALE_FEEDBACK_AGE_MS = 60 * 60 * 1000;
const feedbackFilenamePattern = new RegExp(
  `^${BRAND.internalName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-feedback-\\d{8}T\\d{9}Z(?:-[1-9]\\d?)?\\.zip$`,
);

export const feedbackChatDetailsForTests = {
  includeWorktreeChatDetails,
  includeStandaloneChatDetails,
  includeCanonicalChatDetails,
  addLegacyChatTabsIfCurrent,
};

export function releaseTemporaryFeedbackBundle(outputPath: string): void {
  activeTemporaryOutputs.delete(outputPath);
}

export async function cleanupStaleTemporaryFeedbackBundles(): Promise<void> {
  try {
    const directory = app.getPath('temp');
    const downloads = app.getPath('downloads');
    const downloadsRoot = await realpath(downloads).catch(() =>
      resolve(downloads),
    );
    if (isPathWithinRoot(await realpath(directory), downloadsRoot)) return;
    const cutoff = Date.now() - STALE_FEEDBACK_AGE_MS;
    for (const name of await readdir(directory)) {
      if (!feedbackFilenamePattern.test(name)) continue;
      const path = join(directory, name);
      try {
        const metadata = await lstat(path);
        if (
          metadata.isFile() &&
          metadata.mtimeMs < cutoff &&
          !activeTemporaryOutputs.has(path)
        ) {
          // eslint-disable-next-line admitted-writers/no-unadmitted-write -- removes a stale temporary feedback zip; remove when the bundle stops naming preferences.
          await rm(path, { force: true });
        }
      } catch {}
    }
  } catch {}
}

async function reserveFeedbackOutput(
  preparedAtDate: Date,
  destination: FeedbackBundleDestination,
): Promise<ReservedFeedbackOutput> {
  const outputDir =
    destination === 'temp' ? app.getPath('temp') : app.getPath('downloads');
  await mkdir(outputDir, { recursive: true });
  const timestamp = formatFeedbackTimestamp(preparedAtDate);

  for (let attempt = 0; attempt < MAX_OUTPUT_FILENAME_ATTEMPTS; attempt += 1) {
    const filename = formatFeedbackFilename(timestamp, attempt);
    const outputPath = join(outputDir, filename);
    try {
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- reserves a new feedback zip; remove when the bundle stops naming preferences.
      const fileHandle = await open(outputPath, 'wx', 0o600);
      if (destination === 'temp') activeTemporaryOutputs.add(outputPath);
      return { filename, outputPath, fileHandle };
    } catch (error) {
      if (getErrorCode(error) === 'EEXIST') {
        continue;
      }
      throw error;
    }
  }

  throw new Error('Could not reserve a feedback bundle filename');
}

function formatFeedbackFilename(timestamp: string, attempt: number): string {
  const prefix = `${BRAND.internalName}-feedback`;
  if (attempt === 0) {
    return `${prefix}-${timestamp}.zip`;
  }
  return `${prefix}-${timestamp}-${attempt}.zip`;
}

async function closeReservedOutput(
  reservedOutput: ReservedFeedbackOutput,
): Promise<void> {
  await closeFileHandle(reservedOutput.fileHandle);
  // eslint-disable-next-line admitted-writers/no-unadmitted-write -- removes the reserved feedback zip; remove when the bundle stops naming preferences.
  await rm(reservedOutput.outputPath, { force: true });
}

async function closeFileHandle(fileHandle: FileHandle): Promise<void> {
  try {
    await fileHandle.close();
  } catch {}
}

function normalizeScope(
  request: Omit<FeedbackPrepareRequest, 'description'>,
): Omit<NormalizedFeedbackRequest, 'description'> {
  if (!FEEDBACK_AREAS.includes(request.area)) {
    throw new Error(`Invalid feedback area: ${request.area}`);
  }

  const workspaceSelections = request.workspaceSelections ?? [];
  const chatProjectIds = request.chatProjectIds ?? [];

  for (const selection of workspaceSelections) {
    validateId(selection.workspaceId, 'workspaceId');
    for (const worktreeId of selection.worktreeIds) {
      validateId(worktreeId, 'worktreeId');
    }
  }
  for (const chatProjectId of chatProjectIds) {
    validateId(chatProjectId, 'chatProjectId');
  }

  const scopedWorkspaceSelections =
    request.area === 'worktrees' ? workspaceSelections : [];
  const scopedChatProjectIds = request.area === 'chat' ? chatProjectIds : [];
  const scopedIncludeChatDetails =
    (request.area === 'worktrees' || request.area === 'chat') &&
    (request.includeChatDetails ?? false);
  const scopedIncludePipelineExecutions =
    request.area === 'worktrees' &&
    (request.includePipelineExecutions ?? false);

  return {
    area: request.area,
    workspaceSelections: scopedWorkspaceSelections,
    chatProjectIds: scopedChatProjectIds,
    includeChatDetails: scopedIncludeChatDetails,
    includePipelineExecutions: scopedIncludePipelineExecutions,
  };
}

async function collectFeedbackFiles(
  builder: FeedbackBundleBuilder,
  request: NormalizedFeedbackRequest,
  includeDumps: boolean,
  dumpsTooLarge: boolean,
  oversizedRetryContext?: FeedbackContextSnapshot,
): Promise<CollectedFeedbackFiles> {
  await includeCoreDiagnostics(builder);
  const [{ readConsolidationState }, { resolveLocalMemoryScope }] =
    await Promise.all([
      import('../memory/local/consolidation-state'),
      import('../memory/local/scope-resolver'),
    ]);
  const memoryScopes = [
    { scope: 'user' as const },
    ...request.workspaceSelections.map((selection) => ({
      scope: 'workspace' as const,
      workspaceId: selection.workspaceId,
    })),
  ];
  for (const scope of memoryScopes) {
    const state = await readConsolidationState(
      resolveLocalMemoryScope(scope).dir,
    ).catch(() => null);
    builder.addGeneratedJson(
      `memory-health/${memoryHealthFilename(scope)}.json`,
      { history: state?.history ?? [] },
    );
  }
  await includeAppLogs(builder);
  const crashDumps = includeDumps
    ? await includeCrashDumps(builder)
    : undefined;
  if (dumpsTooLarge) builder.recordSkipped(CRASH_DUMPS_ZIP_DIR, 'too-large');
  if (request.area === 'pipelines') {
    await includePipelineDiagnostics(builder);
  }
  if (request.area === 'plugins') {
    await includePluginDiagnostics(builder);
  }
  await includeWorkspaceDiagnostics(
    builder,
    request.workspaceSelections,
    request.includeChatDetails,
  );
  await includeChatProjectMetadata(builder, request.chatProjectIds);

  if (request.area === 'worktrees') {
    await includeWorktreePipelineDiagnostics(
      builder,
      request.workspaceSelections,
      request.includePipelineExecutions,
    );
  }

  if (request.area === 'worktrees' && request.includeChatDetails) {
    await includeWorktreeChatDetails(builder, request.workspaceSelections);
  }
  if (request.area === 'chat' && request.includeChatDetails) {
    await includeStandaloneChatDetails(
      builder,
      request.chatProjectIds,
      oversizedRetryContext,
    );
  }
  return { crashDumps };
}

function memoryHealthFilename(scope: LocalMemoryScopeRequest): string {
  switch (scope.scope) {
    case 'user':
      return 'user';
    case 'workspace':
      return scope.workspaceId;
    case 'bot':
      return `bot-${scope.botId}`;
  }
}

const OBSERVABILITY_LOG_BUDGET_BYTES = 48 * 1024 * 1024;

const OBSERVABILITY_DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

async function observabilityLogsOverBudget(
  logDirs: readonly string[],
  options: AddFileOptions,
): Promise<Set<string>> {
  const probe = new FeedbackBundleBuilder();
  for (const dir of logDirs)
    await probe.addDirectoryIfSafe(dir, dataRelativeZipPath(dir), options);
  const days = new Map<string, { zipPaths: string[]; size: number }>();
  const others: { zipPaths: string[]; size: number }[] = [];
  for (const [zipPath, size] of probe.includedFileSizes()) {
    const name = posix.basename(zipPath);
    if (!OBSERVABILITY_DAY_FILE.test(name)) {
      others.push({ zipPaths: [zipPath], size });
      continue;
    }
    const day = days.get(name) ?? { zipPaths: [], size: 0 };
    day.zipPaths.push(zipPath);
    day.size += size;
    days.set(name, day);
  }
  const ordered = [
    ...[...days].sort(([a], [b]) => b.localeCompare(a)).map(([, day]) => day),
    ...others,
  ];
  const over = new Set<string>();
  let used = 0;
  for (const group of ordered) {
    if (over.size === 0 && used + group.size <= OBSERVABILITY_LOG_BUDGET_BYTES)
      used += group.size;
    else for (const zipPath of group.zipPaths) over.add(zipPath);
  }
  return over;
}

async function includeCoreDiagnostics(
  builder: FeedbackBundleBuilder,
): Promise<void> {
  const dataDir = getDataDir();
  const logDirs = [
    getAgentObservabilityDiagnosticsDir(),
    getAgentObservabilityAuditDir(),
  ];
  const logOptions: AddFileOptions = {
    sourceRoot: dataDir,
    scrub: 'jsonl-records',
  };
  const overBudgetZipPaths = builder.bounded
    ? await observabilityLogsOverBudget(logDirs, logOptions)
    : undefined;
  for (const dir of logDirs) {
    await builder.addDirectoryIfSafe(dir, dataRelativeZipPath(dir), {
      ...logOptions,
      overBudgetZipPaths,
    });
  }
  await builder.addFileIfSafe(
    getAgentObservabilitySnapshotPath(),
    dataRelativeZipPath(getAgentObservabilitySnapshotPath()),
    { sourceRoot: dataDir, scrub: 'json-document' },
  );
  await builder.addFileIfSafe(
    preferencesReadPaths.document(),
    dataRelativeZipPath(preferencesReadPaths.document()),
    { sourceRoot: dataDir },
  );
  await builder.addFileIfSafe(
    w5RecordReadPaths.index(),
    dataRelativeZipPath(w5RecordReadPaths.index()),
    { sourceRoot: dataDir },
  );
}

type FeedbackMainLogFence =
  | { status: 'settled'; result: MainLogFlushResult }
  | { status: 'timed_out' }
  | { status: 'failed' };

async function awaitFeedbackMainLogFence(): Promise<FeedbackMainLogFence> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<FeedbackMainLogFence>((resolve) => {
    timer = setTimeout(
      () => resolve({ status: 'timed_out' }),
      MAIN_LOG_FEEDBACK_FLUSH_TIMEOUT_MS,
    );
  });
  try {
    const fence = flushMainProcessLogging().then(
      (result): FeedbackMainLogFence => ({ status: 'settled', result }),
      (): FeedbackMainLogFence => ({ status: 'failed' }),
    );
    return await Promise.race([fence, timeout]);
  } catch {
    return { status: 'failed' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function includeAppLogs(builder: FeedbackBundleBuilder): Promise<void> {
  const platform = hostPlatformOperatingSystem();
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    return;
  }
  if (platform === 'darwin') {
    await includeMacDiagnosticReports(builder);
  }

  const uiLogDirName = `${BRAND.internalName}-ui`;
  const appUiLog = join(app.getPath('logs'), 'main.log');
  const zipPath = posix.join('system-logs', uiLogDirName, 'main.log');
  const fence = await awaitFeedbackMainLogFence();
  builder.addGeneratedJson(
    posix.join('system-logs', uiLogDirName, 'main-log-flush.json'),
    {
      version: 1,
      logPath: zipPath,
      timeoutMs: MAIN_LOG_FEEDBACK_FLUSH_TIMEOUT_MS,
      scope: 'pre-collection-admission',
      ...fence,
    },
  );
  await builder.addFileIfSafe(appUiLog, zipPath, {
    sourceRoot: dirname(appUiLog),
    scrub: 'log-entries',
    ...(platform === 'win32'
      ? { scrubOptions: { redactPathUserNames: windowsAccountNames() } }
      : {}),
  });
  await includeMemoryLogs(builder);
  if (platform === 'win32') return;
  for (const name of ['background-service.log', 'background-service.log.1']) {
    const path = join(app.getPath('logs'), name);
    await builder.addFileIfSafe(
      path,
      posix.join('system-logs', uiLogDirName, name),
      { sourceRoot: dirname(path), scrub: 'jsonl-records' },
    );
  }
}

async function includeMemoryLogs(
  builder: FeedbackBundleBuilder,
): Promise<void> {
  await flushActiveMemoryLog().catch(() => undefined);
  for (const name of [MEMORY_LOG_FILE_NAME, `${MEMORY_LOG_FILE_NAME}.1`]) {
    const path = join(app.getPath('logs'), name);
    await builder.addFileIfSafe(
      path,
      posix.join('system-logs', `${BRAND.internalName}-ui`, name),
      { sourceRoot: dirname(path), scrub: 'jsonl-records' },
    );
  }
}

export class CrashReportIncompleteError extends Error {
  constructor() {
    super('Not every crash dump fits in one crash report.');
    this.name = 'CrashReportIncompleteError';
  }
}

async function collectCrashReportFiles(
  builder: FeedbackBundleBuilder,
  dumpNames: readonly string[],
): Promise<CollectedFeedbackFiles> {
  await includeMemoryLogs(builder);
  const requested = new Set(dumpNames);
  const crashDumps = await includeCrashDumps(builder, requested);
  if (crashDumps?.included !== requested.size)
    throw new CrashReportIncompleteError();
  return { crashDumps };
}

function windowsAccountNames(): string[] {
  const names = new Set<string>();
  const profileName = win32Path.basename(getFeedbackHomeDir());
  if (profileName !== '') names.add(profileName);
  try {
    const { username } = userInfo();
    if (username !== '') names.add(username);
  } catch {}
  return [...names];
}

export const feedbackLogsForTests = {
  includeAppLogs,
  includeCoreDiagnostics,
  addSanitizedPipelineExecutionState,
  includePipelineDiagnostics,
  includeWorktreePipelineDiagnostics,
  includeWorkspaceDiagnostics,
};

async function includeMacDiagnosticReports(
  builder: FeedbackBundleBuilder,
): Promise<void> {
  const diagnosticReportsDir = join(
    getFeedbackHomeDir(),
    'Library',
    'Logs',
    'DiagnosticReports',
  );
  let diagnosticEntries: Dirent<string>[];
  try {
    diagnosticEntries = await readdir(diagnosticReportsDir, {
      withFileTypes: true,
    });
  } catch {
    diagnosticEntries = [];
  }
  await Promise.all(
    diagnosticEntries.map(async (entry) => {
      if (!entry.isFile()) {
        return;
      }
      if (!isCanopyDiagnosticReport(entry.name)) {
        return;
      }
      const sourcePath = join(diagnosticReportsDir, entry.name);
      let reportContents: string;
      try {
        reportContents = await readFile(sourcePath, 'utf8');
      } catch {
        return;
      }
      if (!isCanopyDiagnosticReport(entry.name, reportContents)) {
        return;
      }
      await builder.addFileIfSafe(
        sourcePath,
        posix.join('system-logs', 'DiagnosticReports', entry.name),
        { sourceRoot: diagnosticReportsDir },
      );
    }),
  );
}

export interface OwnCrashDump {
  readonly filePath: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAt: Date;
}

const ownCrashDumpVerdicts = new Map<string, { stamp: string; own: boolean }>();

export async function listOwnCrashDumps(): Promise<OwnCrashDump[]> {
  const hostOs = hostOperatingSystem();
  if (!hostOs) return [];
  const crashDumps = app.getPath('crashDumps');
  const classifications: CrashDumpClassification[] = [];
  const executablePaths = new Map<string, string>();
  const classify = createForeignCrashDumpFilter({
    getCrashDumpsDir: () => crashDumps,
    getExePath: () => app.getPath('exe'),
    platform: hostOs,
    readExecutablePath: async (filePath) => {
      const result = await readMinidumpExecutablePath(filePath);
      if (result.status === 'ok') {
        executablePaths.set(filePath, result.executablePath);
      }
      return result;
    },
    onClassified: (classification) => {
      classifications.push(classification);
    },
  });
  const listing = await listCrashDumpFiles(crashDumps);
  const candidates: OwnCrashDump[] = [];
  for (const filePath of listing.filePaths) {
    const result = await safeLstat(filePath);
    if (result.status !== 'ok' || !result.stats.isFile()) continue;
    candidates.push({
      filePath,
      name: relative(crashDumps, filePath).split(sep).join(posix.sep),
      sizeBytes: result.stats.size,
      modifiedAt: result.stats.mtime,
    });
  }
  candidates.sort(
    (left, right) =>
      right.modifiedAt.getTime() - left.modifiedAt.getTime() ||
      left.name.localeCompare(right.name),
  );
  const own: OwnCrashDump[] = [];
  const listed = new Set<string>();
  for (const candidate of candidates) {
    listed.add(candidate.filePath);
    const stamp = `${candidate.sizeBytes}:${candidate.modifiedAt.getTime()}`;
    const cached = ownCrashDumpVerdicts.get(candidate.filePath);
    let isOwn: boolean;
    if (cached?.stamp === stamp) {
      isOwn = cached.own;
    } else {
      classifications.length = 0;
      await classify(candidate.filePath);
      const classification = classifications.pop();
      isOwn =
        classification !== undefined &&
        classification.locationVerdict === 'process' &&
        CRASH_DUMP_BUNDLE_KEEP_REASONS.has(classification.reason) &&
        !(
          hostOs === 'win32' &&
          hasWin32ShortNameComponent(
            executablePaths.get(candidate.filePath) ?? '',
          )
        );
      ownCrashDumpVerdicts.set(candidate.filePath, { stamp, own: isOwn });
    }
    if (isOwn) own.push(candidate);
  }
  for (const filePath of ownCrashDumpVerdicts.keys()) {
    if (!listed.has(filePath)) ownCrashDumpVerdicts.delete(filePath);
  }
  return own;
}

interface CrashDumpBundlePlan {
  readonly selected: readonly OwnCrashDump[];
  readonly skipped: readonly {
    name: string;
    reason: 'too-large' | 'total-limit';
  }[];
}

export function planCrashDumpBundle(
  dumps: readonly OwnCrashDump[],
): CrashDumpBundlePlan {
  const selected: OwnCrashDump[] = [];
  const skipped: { name: string; reason: 'too-large' | 'total-limit' }[] = [];
  let totalBytes = 0;
  for (const dump of dumps) {
    if (selected.length >= CRASH_DUMP_FEEDBACK_MAX_COUNT) break;
    if (dump.sizeBytes > CRASH_DUMP_FEEDBACK_MAX_FILE_BYTES) {
      skipped.push({ name: dump.name, reason: 'too-large' });
      continue;
    }
    if (totalBytes + dump.sizeBytes > CRASH_DUMP_FEEDBACK_MAX_TOTAL_BYTES) {
      skipped.push({ name: dump.name, reason: 'total-limit' });
      continue;
    }
    selected.push(dump);
    totalBytes += dump.sizeBytes;
  }
  return { selected, skipped };
}

async function includeCrashDumps(
  builder: FeedbackBundleBuilder,
  only?: ReadonlySet<string>,
): Promise<FeedbackCrashDumpsSummary | undefined> {
  const crashDumps = app.getPath('crashDumps');
  const candidates = (await listOwnCrashDumps()).filter(
    (dump) => only === undefined || only.has(dump.name),
  );

  const { selected, skipped } = planCrashDumpBundle(candidates);
  const included: { name: string; size_bytes: number; modified_at: string }[] =
    [];
  let totalBytes = 0;
  for (const candidate of selected) {
    const size = candidate.sizeBytes;
    const zipPath = posix.join(CRASH_DUMPS_ZIP_DIR, candidate.name);
    await builder.addFileIfSafe(candidate.filePath, zipPath, {
      sourceRoot: crashDumps,
    });
    if (!builder.isIncluded(zipPath)) continue;
    included.push({
      name: candidate.name,
      size_bytes: size,
      modified_at: candidate.modifiedAt.toISOString(),
    });
    totalBytes += size;
  }
  if (included.length === 0) return undefined;

  const sidecarPath = posix.join(CRASH_DUMPS_ZIP_DIR, 'crash-dumps.json');
  builder.addGeneratedJson(sidecarPath, {
    version: 1,
    may_contain_memory_contents: true,
    max_count: CRASH_DUMP_FEEDBACK_MAX_COUNT,
    max_file_bytes: CRASH_DUMP_FEEDBACK_MAX_FILE_BYTES,
    max_total_bytes: CRASH_DUMP_FEEDBACK_MAX_TOTAL_BYTES,
    total_bytes: totalBytes,
    dumps: included,
    skipped,
  });
  return {
    included: included.length,
    sidecarPath,
    mayContainMemoryContents: true,
  };
}

function getFeedbackHomeDir(): string {
  return process.env.NODE_ENV === 'test'
    ? (process.env.FEEDBACK_BUNDLE_HOME_DIR_FOR_TEST ?? homedir())
    : homedir();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildDiagnosticReportPattern(displayName: string): RegExp {
  const flavor = '(?: \\([^)]*\\))?';
  if (displayName.length === 0) {
    return /(?!)/;
  }
  return new RegExp(
    `^${escapeRegExp(displayName)}${flavor}(?: Helper${flavor})?-`,
  );
}

function hasActiveBrandBundleId(reportContents: string): boolean {
  const header = reportContents.split(/\r?\n/, 1)[0];
  try {
    const parsed: unknown = JSON.parse(header);
    if (!isRecord(parsed)) {
      return false;
    }
    const bundleId =
      typeof parsed.bundleID === 'string' ? parsed.bundleID.trim() : '';
    const brandedBundleId = escapeRegExp(BRAND.appId);
    return new RegExp(
      `^${brandedBundleId}(?:\\.(?:dev|rc))?(?:\\.helper(?:\\.(?:EH|GPU|NP|Plugin|Renderer))?)?$`,
    ).test(bundleId);
  } catch {
    return false;
  }
}

export function isCanopyDiagnosticReport(
  filename: string,
  reportContents?: string,
): boolean {
  if (!filename.endsWith('.ips')) {
    return false;
  }
  const matchesProcessName = buildDiagnosticReportPattern(
    BRAND.displayName,
  ).test(filename);
  if (!matchesProcessName || reportContents === undefined) {
    return matchesProcessName;
  }
  return hasActiveBrandBundleId(reportContents);
}

async function includePipelineDiagnostics(
  builder: FeedbackBundleBuilder,
): Promise<void> {
  const dataDir = getDataDir();
  const executionsDir = getPipelineExecutionsDir();
  let entries: Dirent<string>[];
  try {
    entries = await readdir(executionsDir, { withFileTypes: true });
  } catch {
    await builder.addDirectoryIfSafe(executionsDir, 'pipeline-executions', {
      sourceRoot: dataDir,
      scrub: 'process-output',
    });
    return;
  }
  if (builder.bounded) {
    await includeBudgetedPipelineExecutions(builder, executionsDir, entries);
    return;
  }

  await Promise.all(
    entries.map(async (entry) => {
      const sourcePath = join(executionsDir, entry.name);
      if (entry.isFile() && entry.name === 'index.json') {
        await builder.addFileIfSafe(
          sourcePath,
          posix.join('pipeline-executions', entry.name),
          { sourceRoot: dataDir },
        );
        return;
      }
      if (entry.isFile() && entry.name.endsWith('.json')) {
        await addSanitizedPipelineExecutionState(
          builder,
          sourcePath,
          posix.join('pipeline-executions', entry.name),
        );
        return;
      }
      if (entry.isDirectory()) {
        await builder.addDirectoryIfSafe(
          sourcePath,
          posix.join('pipeline-executions', entry.name),
          { sourceRoot: dataDir },
          'process-output',
        );
      }
    }),
  );
}

const PIPELINE_EXECUTIONS_BUDGET_BYTES = 16 * 1024 * 1024;
const PIPELINE_EXECUTIONS_BUDGET_FILES = 1000;

async function includeBudgetedPipelineExecutions(
  builder: FeedbackBundleBuilder,
  executionsDir: string,
  entries: Dirent<string>[],
): Promise<void> {
  const dataDir = getDataDir();
  const stateFiles = new Set<string>();
  const folders = new Set<string>();
  for (const entry of entries) {
    if (entry.isFile() && entry.name === 'index.json') {
      await builder.addFileIfSafe(
        join(executionsDir, entry.name),
        posix.join('pipeline-executions', entry.name),
        { sourceRoot: dataDir },
      );
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      stateFiles.add(entry.name.slice(0, -'.json'.length));
    } else if (entry.isDirectory()) {
      folders.add(entry.name);
    }
  }
  const names = new Set<string>();
  for (const snapshot of await readPipelineExecutionSnapshots())
    names.add(snapshot.executionDirName);
  for (const name of [...stateFiles, ...folders].sort()) names.add(name);

  let usedBytes = 0;
  let usedFiles = 0;
  let full = false;
  for (const name of names) {
    const statePath = join(executionsDir, `${name}.json`);
    const stateZipPath = posix.join('pipeline-executions', `${name}.json`);
    const folderPath = join(executionsDir, name);
    const folderZipPath = posix.join('pipeline-executions', name);
    const hasState = stateFiles.has(name);
    const hasFolder = folders.has(name);
    if (!full) {
      const state = hasState
        ? await readSanitizedPipelineExecutionState(statePath)
        : undefined;
      const stateBytes =
        state === undefined || state === null
          ? 0
          : Buffer.byteLength(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      let bytes = stateBytes;
      let files = stateBytes > 0 ? 1 : 0;
      if (hasFolder) {
        files += 1;
        const probe = new FeedbackBundleBuilder();
        await probe.addDirectoryIfSafe(
          folderPath,
          folderZipPath,
          { sourceRoot: dataDir },
          'process-output',
        );
        for (const size of probe.includedFileSizes().values()) {
          bytes += size;
          files += 1;
        }
      }
      if (
        usedBytes + bytes <= PIPELINE_EXECUTIONS_BUDGET_BYTES &&
        usedFiles + files <= PIPELINE_EXECUTIONS_BUDGET_FILES
      ) {
        usedBytes += bytes;
        usedFiles += files;
        if (state === null) builder.recordSkipped(stateZipPath, 'inaccessible');
        else if (state !== undefined)
          builder.addGeneratedJson(stateZipPath, state);
        if (hasFolder)
          await builder.addDirectoryIfSafe(
            folderPath,
            folderZipPath,
            { sourceRoot: dataDir },
            'process-output',
          );
        continue;
      }
      full = true;
    }
    if (hasState) builder.recordSkipped(stateZipPath, 'too-large');
    if (hasFolder) builder.recordSkipped(folderZipPath, 'too-large');
  }
}

async function includeWorktreePipelineDiagnostics(
  builder: FeedbackBundleBuilder,
  selections: FeedbackWorkspaceSelection[],
  includeFullExecutions: boolean,
): Promise<void> {
  const selectedWorktrees = buildSelectedWorktreeMap(selections);
  if (selectedWorktrees.size === 0) {
    return;
  }

  const snapshots = await readPipelineExecutionSnapshots();
  const selectedExecutions = selectPipelineExecutionsForWorktrees(
    snapshots,
    selectedWorktrees,
  );

  builder.addGeneratedJson('pipeline-executions/summary.json', {
    version: 1,
    generatedAt: new Date().toISOString(),
    executionCount: selectedExecutions.length,
    executions: selectedExecutions.map(toPipelineExecutionSummarySnapshot),
  });

  if (!includeFullExecutions) {
    return;
  }

  const dataDir = getDataDir();
  const executionsDir = getPipelineExecutionsDir();
  await Promise.all(
    selectedExecutions.map(async (execution) => {
      await addSanitizedPipelineExecutionState(
        builder,
        execution.sourcePath,
        posix.join('pipeline-executions', execution.stateFilename),
      );
      await builder.addDirectoryIfSafe(
        join(executionsDir, execution.executionDirName),
        posix.join('pipeline-executions', execution.executionDirName),
        { sourceRoot: dataDir },
        'process-output',
      );
    }),
  );
}

function savedWorktreeReferenceSet(
  selection: FeedbackWorkspaceSelection,
): Set<string> {
  return new Set(
    selection.worktreeIds.flatMap((worktreeId) =>
      worktreeSavedReferences(selection.workspaceId, worktreeId),
    ),
  );
}

function buildSelectedWorktreeMap(
  selections: FeedbackWorkspaceSelection[],
): Map<string, Set<string>> {
  const selectedWorktrees = new Map<string, Set<string>>();
  for (const selection of selections) {
    if (selection.worktreeIds.length === 0) {
      continue;
    }
    selectedWorktrees.set(
      selection.workspaceId,
      savedWorktreeReferenceSet(selection),
    );
  }
  return selectedWorktrees;
}

async function readPipelineExecutionSnapshots(): Promise<
  PipelineExecutionSnapshot[]
> {
  const executionsDir = getPipelineExecutionsDir();
  let entries: Dirent<string>[];
  try {
    entries = await readdir(executionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const snapshots = await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith('.json') &&
          entry.name !== 'index.json',
      )
      .map(async (entry) => {
        const sourcePath = join(executionsDir, entry.name);
        return readPipelineExecutionSnapshot(
          sourcePath,
          entry.name,
          entry.name.slice(0, -'.json'.length),
        );
      }),
  );

  return snapshots
    .filter(
      (snapshot): snapshot is PipelineExecutionSnapshot => snapshot !== null,
    )
    .sort((left, right) => {
      const leftStarted = startedAtTime(left);
      const rightStarted = startedAtTime(right);
      if (leftStarted !== rightStarted) {
        return rightStarted > leftStarted ? 1 : -1;
      }
      return right.id.localeCompare(left.id);
    });
}

function startedAtTime(snapshot: PipelineExecutionSnapshot): number {
  const time = new Date(snapshot.startedAt).getTime();
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

async function readPipelineExecutionSnapshot(
  sourcePath: string,
  stateFilename: string,
  executionDirName: string,
): Promise<PipelineExecutionSnapshot | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(sourcePath, 'utf8'));
  } catch {
    return null;
  }
  return parsePipelineExecutionSnapshot(
    parsed,
    sourcePath,
    stateFilename,
    executionDirName,
  );
}

function parsePipelineExecutionSnapshot(
  value: unknown,
  sourcePath: string,
  stateFilename: string,
  executionDirName: string,
): PipelineExecutionSnapshot | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = readStringField(value, 'id');
  const pipelineId = readStringField(value, 'pipeline_id');
  const status = readStringField(value, 'status');
  const startedAt = readStringField(value, 'started_at');
  if (
    id === undefined ||
    pipelineId === undefined ||
    status === undefined ||
    startedAt === undefined
  ) {
    return null;
  }

  const pipelineSnapshot = readRecordField(value, 'pipeline_snapshot');
  const pipelineName =
    pipelineSnapshot !== undefined
      ? readStringField(pipelineSnapshot, 'name')
      : undefined;
  const planHashBefore = readStringField(value, 'plan_hash_before');
  const planHashAfter = readStringField(value, 'plan_hash_after');
  const reportOutputs = readRecordField(value, 'report_outputs');

  return {
    id,
    pipelineId,
    pipelineName: pipelineName ?? pipelineId,
    status,
    startedAt,
    sourcePath,
    stateFilename,
    executionDirName,
    completedAt: readStringField(value, 'completed_at'),
    eventName: readStringField(value, 'event_name'),
    projectId: readStringField(value, 'project_id'),
    worktreeId: readStringField(value, 'worktree_id'),
    planId:
      readStringField(value, 'planId') ?? readStringField(value, 'plan_id'),
    planModified:
      planHashBefore !== undefined && planHashAfter !== undefined
        ? planHashBefore !== planHashAfter
        : undefined,
    hasPlan: planHashAfter !== undefined ? true : undefined,
    hasReport: reportOutputsHasReport(reportOutputs) ? true : undefined,
    rerunSourceId: readStringField(value, 'rerun_source_id'),
    parentExecutionId: readStringField(value, 'parent_execution_id'),
    parentStepId: readStringField(value, 'parent_step_id'),
    parentAttempt: readNumberField(value, 'parent_attempt'),
    parentIteration: readNumberField(value, 'parent_iteration'),
    hidden: readBooleanField(value, 'hidden'),
    triggerSource: sanitizeTriggerSource(value.trigger_source),
  };
}

function selectPipelineExecutionsForWorktrees(
  snapshots: PipelineExecutionSnapshot[],
  selectedWorktrees: Map<string, Set<string>>,
): PipelineExecutionSnapshot[] {
  const selectedIds = new Set<string>();
  const childrenByParentId = new Map<string, PipelineExecutionSnapshot[]>();

  for (const snapshot of snapshots) {
    if (snapshot.parentExecutionId !== undefined) {
      const existing = childrenByParentId.get(snapshot.parentExecutionId) ?? [];
      existing.push(snapshot);
      childrenByParentId.set(snapshot.parentExecutionId, existing);
    }
    if (matchesSelectedWorktree(snapshot, selectedWorktrees)) {
      selectedIds.add(snapshot.id);
    }
  }

  const queue = Array.from(selectedIds);
  for (let index = 0; index < queue.length; index += 1) {
    const executionId = queue[index];
    if (executionId === undefined) {
      continue;
    }
    for (const child of childrenByParentId.get(executionId) ?? []) {
      if (selectedIds.has(child.id)) {
        continue;
      }
      selectedIds.add(child.id);
      queue.push(child.id);
    }
  }

  return snapshots.filter((snapshot) => selectedIds.has(snapshot.id));
}

function matchesSelectedWorktree(
  snapshot: PipelineExecutionSnapshot,
  selectedWorktrees: Map<string, Set<string>>,
): boolean {
  if (snapshot.projectId === undefined || snapshot.worktreeId === undefined) {
    return false;
  }
  return (
    selectedWorktrees.get(snapshot.projectId)?.has(snapshot.worktreeId) === true
  );
}

function toPipelineExecutionSummarySnapshot(
  snapshot: PipelineExecutionSnapshot,
): PipelineExecutionSummarySnapshot {
  return {
    id: snapshot.id,
    pipeline_id: snapshot.pipelineId,
    pipeline_name: snapshot.pipelineName,
    status: snapshot.status,
    started_at: snapshot.startedAt,
    completed_at: snapshot.completedAt,
    event_name: snapshot.eventName,
    project_id: snapshot.projectId,
    worktree_id: snapshot.worktreeId,
    plan_id: snapshot.planId,
    plan_modified: snapshot.planModified,
    has_plan: snapshot.hasPlan,
    has_report: snapshot.hasReport,
    rerun_source_id: snapshot.rerunSourceId,
    parent_execution_id: snapshot.parentExecutionId,
    parent_step_id: snapshot.parentStepId,
    parent_attempt: snapshot.parentAttempt,
    parent_iteration: snapshot.parentIteration,
    hidden: snapshot.hidden,
    trigger_source: snapshot.triggerSource,
  };
}

function reportOutputsHasReport(
  reportOutputs: Record<string, unknown> | undefined,
): boolean {
  if (reportOutputs === undefined) {
    return false;
  }
  return (
    readStringField(reportOutputs, 'report_file') !== undefined ||
    readStringField(reportOutputs, 'report_json_file') !== undefined
  );
}

async function includeMcpServerIndex(
  builder: FeedbackBundleBuilder,
  dataDir: string,
): Promise<void> {
  const indexPath = getMcpServersIndexFilePath();
  const zipPath = dataRelativeZipPath(indexPath);
  const entry = await mcpServerIndexEntry(indexPath, dataDir);
  if (entry === 'too-large') {
    builder.recordSkipped(zipPath, 'too-large');
    return;
  }
  builder.addGeneratedJson(zipPath, entry, { maxBytes: MAX_FILE_BYTES });
}

async function mcpServerIndexEntry(
  indexPath: string,
  dataDir: string,
): Promise<Record<string, unknown> | 'too-large'> {
  const unsafeSource = { unavailable: true, reason: 'unconfirmed_source' };
  try {
    const before = await checkFeedbackSourceFile(indexPath, dataDir);
    if (before === 'unsafe') return unsafeSource;
    if (before === 'too-large') return before;
    const read = await readMcpServerIndexFromDaemon();
    const after = await checkFeedbackSourceFile(indexPath, dataDir);
    if (after === 'too-large') return after;
    if (
      after === 'unsafe' ||
      (after === 'absent' && read.index.servers.length > 0)
    ) {
      return unsafeSource;
    }
    return {
      version: read.index.version,
      ...(read.state !== undefined ? { state: read.state } : {}),
      servers: read.index.servers,
    };
  } catch (error) {
    return {
      unavailable: true,
      reason: isMcpServerReplyInvalidRefusal(error)
        ? 'background_service_reply_invalid'
        : isMcpServerReadRefusal(error)
          ? 'background_service_unavailable'
          : 'read_failed',
    };
  }
}

async function includePluginDiagnostics(
  builder: FeedbackBundleBuilder,
): Promise<void> {
  const dataDir = getDataDir();
  await builder.addFileIfSafe(
    getBundlesIndexFilePath(),
    dataRelativeZipPath(getBundlesIndexFilePath()),
    { sourceRoot: dataDir },
  );
  await includeMcpServerIndex(builder, dataDir);
  await builder.addFileIfSafe(
    getPipelinePluginPreferencesFilePath(),
    dataRelativeZipPath(getPipelinePluginPreferencesFilePath()),
    { sourceRoot: dataDir },
  );
}

async function includeWorkspaceDiagnostics(
  builder: FeedbackBundleBuilder,
  selections: FeedbackWorkspaceSelection[],
  includeChatDetails: boolean,
): Promise<void> {
  const dataDir = getDataDir();
  await Promise.all(
    selections.map(async (selection) => {
      await builder.addFileIfSafe(
        w5RecordReadPaths.manifest(selection.workspaceId),
        dataRelativeZipPath(w5RecordReadPaths.manifest(selection.workspaceId)),
        { sourceRoot: dataDir },
      );
      const project = (text: string): string =>
        projectWorktreeList(text, selection, includeChatDetails);
      const scrubOptions = { project };
      await builder.addFileIfSafe(
        w5RecordReadPaths.worktrees(selection.workspaceId),
        dataRelativeZipPath(w5RecordReadPaths.worktrees(selection.workspaceId)),
        { sourceRoot: dataDir, scrub: 'worktrees-discovery', scrubOptions },
      );
      await Promise.all(
        selection.worktreeIds.map(async (worktreeId) => {
          await builder.addDirectoryIfSafe(
            getWorkspaceScriptRunDir(selection.workspaceId, worktreeId),
            dataRelativeZipPath(
              getWorkspaceScriptRunDir(selection.workspaceId, worktreeId),
            ),
            { sourceRoot: dataDir },
            'process-output',
          );
          await includeHookRuns(builder, selection.workspaceId, worktreeId);
        }),
      );
    }),
  );
}

const FEEDBACK_HOOK_RUN_MAX_LINES = 1_000;

function feedbackHookRunsZipPath(
  workspaceId: string,
  worktreeId: string,
): string {
  return `hook-runs/${workspaceId}/${worktreeId}.json`;
}

async function includeHookRuns(
  builder: FeedbackBundleBuilder,
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  let entry: Record<string, unknown>;
  try {
    const { readHookRunHistoryInDaemon } =
      await import('../canopy-runtime/daemon-hooks-route');
    const runs = await readHookRunHistoryInDaemon({
      projectId: workspaceId,
      worktreeId,
      maxLines: FEEDBACK_HOOK_RUN_MAX_LINES,
    });
    if (runs.length === 0) return;
    entry = {
      runs: runs.map((run) => {
        const output = withheldIfCredential(run.outputLines.join('\n'));
        return {
          runId: run.runId,
          invocation: run.invocation,
          ...(run.operationId !== undefined
            ? { operationId: run.operationId }
            : {}),
          hookKey: withheldIfCredential(run.hook.hookKey),
          triggerName: withheldIfCredential(run.hook.triggerName),
          label: withheldIfCredential(run.hook.label),
          target: run.hook.target,
          actions: run.hook.actions.map((action) => action.type),
          status: run.status,
          ...(run.stoppedBy !== undefined ? { stoppedBy: run.stoppedBy } : {}),
          exitCode: run.exitCode,
          timedOut: run.timedOut,
          durationMs: run.durationMs,
          startedAt: run.startedAt,
          ...(run.completedAt !== undefined
            ? { completedAt: run.completedAt }
            : {}),
          outputLines:
            output === undefined || output === run.outputLines.join('\n')
              ? run.outputLines
              : [output],
        };
      }),
    };
  } catch {
    entry = { unavailable: true, reason: 'background_service_unavailable' };
  }
  builder.addGeneratedJson(
    feedbackHookRunsZipPath(workspaceId, worktreeId),
    entry,
    {
      maxBytes: MAX_FILE_BYTES,
    },
  );
}

const STATE_FIELD = /^(uuid|createdAt|lastTouchedAt|status|setupPhase|hidden)$/;
const NAME_FIELD = /^(id|storageKey|displayName)$/;
const isState = ([key, value]: [string, unknown]): boolean =>
  STATE_FIELD.test(key)
    ? typeof value !== 'object'
    : NAME_FIELD.test(key) &&
      typeof value === 'string' &&
      isClaimableWorktreeId(value);

function projectWorktreeList(
  text: string,
  { workspaceId, worktreeIds }: FeedbackWorkspaceSelection,
  includeChatDetails: boolean,
): string {
  const value: unknown = parseJson(text);
  if (!isRecord(value) || !Array.isArray(value.worktrees))
    return '{"withheld":"could not be read"}\n';
  const rows = value.worktrees.filter(isRecord);
  const chosen = worktreeIds.map((id) => {
    const same = rows.filter((row) => worktreeRowUuid(workspaceId, row) === id);
    const old = rows.filter((row) => [row.id, row.storageKey].includes(id));
    const [found, ...others] = isWorktreeUuid(id) ? same : old;
    return others.length === 0 ? found : undefined;
  });
  const list = {
    version: readNumberField(value, 'version') ?? 1,
    worktrees: rows.flatMap((worktree) => {
      if (!chosen.includes(worktree))
        return [Object.fromEntries(Object.entries(worktree).filter(isState))];
      if (includeChatDetails || !('chatBadges' in worktree)) {
        return [worktree];
      }
      const chatBadges = readRecordField(worktree, 'chatBadges');
      const safeWorktree = Object.fromEntries(
        Object.entries(worktree).filter(([key]) => key !== 'chatBadges'),
      );
      if (chatBadges === undefined) {
        return [safeWorktree];
      }
      return [
        {
          ...safeWorktree,
          chatBadges: {
            version: readNumberField(chatBadges, 'version') ?? 1,
            unreadChats: sanitizeChatBadgeRefs(chatBadges.unreadChats),
            approvalChats: sanitizeChatBadgeRefs(chatBadges.approvalChats),
            needsHydration:
              readBooleanField(chatBadges, 'needsHydration') ?? false,
            updatedAt: readStringField(chatBadges, 'updatedAt') ?? '',
          },
        },
      ];
    }),
  };
  return `${JSON.stringify(list, null, 2)}\n`;
}

function sanitizeChatBadgeRefs(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const refs: unknown[] = value;
  return refs.flatMap((ref) => {
    if (!isRecord(ref)) return [];
    const chatId = readStringField(ref, 'chatId');
    if (chatId === undefined) return [];
    const providerType = readStringField(ref, 'providerType');
    const markedUnread = readBooleanField(ref, 'markedUnread');
    return [
      {
        chatId,
        ...(providerType ? { providerType } : {}),
        ...(markedUnread === true ? { markedUnread } : {}),
      },
    ];
  });
}

async function includeChatProjectMetadata(
  builder: FeedbackBundleBuilder,
  chatProjectIds: string[],
): Promise<void> {
  if (chatProjectIds.length === 0) {
    return;
  }
  const dataDir = getDataDir();
  await builder.addFileIfSafe(
    getChatProjectsFilePath(),
    dataRelativeZipPath(getChatProjectsFilePath()),
    { sourceRoot: dataDir },
  );
  await Promise.all(
    chatProjectIds.map(async (chatProjectId) => {
      await builder.addFileIfSafe(
        getChatProjectProjectFilePath(chatProjectId),
        dataRelativeZipPath(getChatProjectProjectFilePath(chatProjectId)),
        { sourceRoot: dataDir },
      );
    }),
  );
}

async function includeCanonicalChatDetails(
  builder: FeedbackBundleBuilder,
  root: string,
  scopeId: string,
): Promise<void> {
  validateId(scopeId, 'chat storage scope');
  const dataDir = getDataDir();
  const manifest = join(root, 'chat-storage-manifests', `${scopeId}.json`);
  const directory = join(root, 'chat-storage-v2', scopeId);
  if (isSealedChatScope(root, scopeId)) {
    builder.recordSkipped(dataRelativeZipPath(manifest), 'policy-excluded');
    builder.recordSkipped(dataRelativeZipPath(directory), 'policy-excluded');
    return;
  }
  const options = {
    sourceRoot: dataDir,
    allowChatContent: true,
    omitForSize: true,
    excludedZipPathPrefixes: [
      dataRelativeZipPath(join(directory, 'visual-staging')),
    ],
  };
  await builder.addFileIfSafe(manifest, dataRelativeZipPath(manifest), options);
  await builder.addDirectoryIfSafe(
    directory,
    dataRelativeZipPath(directory),
    options,
  );
}

async function addLegacyChatTabsIfCurrent(
  builder: FeedbackBundleBuilder,
  root: string,
  scopeId: string,
  tabsPath: string,
): Promise<void> {
  if (isSealedChatScope(root, scopeId)) {
    builder.recordSkipped(dataRelativeZipPath(tabsPath), 'policy-excluded');
    return;
  }
  try {
    await lstat(join(root, 'chat-storage-manifests', `${scopeId}.json`));
    return;
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') return;
  }
  await builder.addFileIfSafe(tabsPath, dataRelativeZipPath(tabsPath), {
    sourceRoot: getDataDir(),
    allowChatContent: true,
    omitForSize: true,
  });
}

async function includeWorktreeChatDetails(
  builder: FeedbackBundleBuilder,
  selections: FeedbackWorkspaceSelection[],
): Promise<void> {
  const dataDir = getDataDir();
  const selectedWorktrees = new Map<string, Set<string>>();
  await Promise.all(
    selections.map(async (selection) => {
      if (selection.worktreeIds.length === 0) {
        return;
      }
      selectedWorktrees.set(
        selection.workspaceId,
        savedWorktreeReferenceSet(selection),
      );
      await Promise.all(
        selection.worktreeIds.map(async (worktreeId) => {
          const tabsFilePath = getWorkspaceChatTabsFilePath(
            selection.workspaceId,
            worktreeId,
          );
          await includeCanonicalChatDetails(
            builder,
            dirname(dirname(tabsFilePath)),
            basename(tabsFilePath, '.json'),
          );
          await addLegacyChatTabsIfCurrent(
            builder,
            dirname(dirname(tabsFilePath)),
            basename(tabsFilePath, '.json'),
            tabsFilePath,
          );
          await builder.addFileIfSafe(
            getWorktreeSummaryFilePath(selection.workspaceId, worktreeId),
            dataRelativeZipPath(
              getWorktreeSummaryFilePath(selection.workspaceId, worktreeId),
            ),
            { sourceRoot: dataDir },
          );
          const trackedPlansFile = trackedPlansFileUnder(
            dataDir,
            selection.workspaceId,
            worktreeId,
          );
          await builder.addFileIfSafe(
            trackedPlansFile,
            dataRelativeZipPath(trackedPlansFile),
            { sourceRoot: dataDir },
          );
        }),
      );
    }),
  );

  await includeMatchingTranscripts(builder, (entry) => {
    if (entry.projectId === undefined || entry.worktreeId === undefined) {
      return false;
    }
    const scopedWorktrees = selectedWorktrees.get(entry.projectId);
    return (
      scopedWorktrees !== undefined &&
      scopedWorktrees.has(entry.worktreeId) &&
      TRANSCRIPT_WORKTREE_EVENTS.has(entry.eventType)
    );
  });
}

async function addSanitizedPipelineExecutionState(
  builder: FeedbackBundleBuilder,
  sourcePath: string,
  zipPath: string,
): Promise<void> {
  const state = await readSanitizedPipelineExecutionState(sourcePath);
  if (state === null) {
    builder.recordSkipped(zipPath, 'inaccessible');
    return;
  }
  builder.addGeneratedJson(zipPath, state);
}

async function readSanitizedPipelineExecutionState(
  sourcePath: string,
): Promise<Record<string, unknown> | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(sourcePath, 'utf8'));
  } catch {
    return null;
  }
  return isRecord(parsed) ? sanitizePipelineExecutionState(parsed) : null;
}

function sanitizePipelineExecutionState(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const pipelineSnapshot = readRecordField(value, 'pipeline_snapshot');
  const pipelineName =
    pipelineSnapshot !== undefined
      ? readStringField(pipelineSnapshot, 'name')
      : undefined;
  const sanitized: Record<string, unknown> = {};

  setRecordValue(sanitized, 'version', readNumberField(value, 'version'));
  setRecordValue(sanitized, 'id', readStringField(value, 'id'));
  setRecordValue(
    sanitized,
    'pipeline_id',
    readStringField(value, 'pipeline_id'),
  );
  setRecordValue(sanitized, 'pipeline_name', pipelineName);
  setRecordValue(sanitized, 'status', readStringField(value, 'status'));
  setRecordValue(sanitized, 'started_at', readStringField(value, 'started_at'));
  setRecordValue(
    sanitized,
    'completed_at',
    readStringField(value, 'completed_at'),
  );
  setRecordValue(sanitized, 'event_name', readStringField(value, 'event_name'));
  setRecordValue(sanitized, 'project_id', readStringField(value, 'project_id'));
  setRecordValue(
    sanitized,
    'worktree_id',
    readStringField(value, 'worktree_id'),
  );
  setRecordValue(
    sanitized,
    'plan_id',
    readStringField(value, 'planId') ?? readStringField(value, 'plan_id'),
  );
  setRecordValue(
    sanitized,
    'error',
    withheldIfCredential(readStringField(value, 'error')),
  );
  setRecordValue(
    sanitized,
    'rerun_source_id',
    readStringField(value, 'rerun_source_id'),
  );
  setRecordValue(
    sanitized,
    'parent_execution_id',
    readStringField(value, 'parent_execution_id'),
  );
  setRecordValue(
    sanitized,
    'parent_step_id',
    readStringField(value, 'parent_step_id'),
  );
  setRecordValue(
    sanitized,
    'parent_attempt',
    readNumberField(value, 'parent_attempt'),
  );
  setRecordValue(
    sanitized,
    'parent_iteration',
    readNumberField(value, 'parent_iteration'),
  );
  setRecordValue(sanitized, 'hidden', readBooleanField(value, 'hidden'));
  setRecordValue(
    sanitized,
    'trigger_source',
    sanitizeTriggerSource(value.trigger_source),
  );
  setRecordValue(sanitized, 'jobs', sanitizePipelineJobs(value.jobs));

  return sanitized;
}

function sanitizeTriggerSource(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const sanitized: Record<string, unknown> = {};
  setRecordValue(sanitized, 'type', readStringField(value, 'type'));
  setRecordValue(sanitized, 'name', readStringField(value, 'name'));
  setRecordValue(sanitized, 'event_name', readStringField(value, 'event_name'));
  return sanitized;
}

function sanitizePipelineJobs(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const jobs: Record<string, unknown> = {};
  for (const [jobId, job] of Object.entries(value)) {
    if (isRecord(job)) {
      jobs[jobId] = sanitizePipelineJob(job);
    }
  }
  return jobs;
}

function sanitizePipelineJob(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  setRecordValue(sanitized, 'status', readStringField(value, 'status'));
  setRecordValue(sanitized, 'conclusion', readStringField(value, 'conclusion'));
  setRecordValue(sanitized, 'outcome', readStringField(value, 'outcome'));
  setRecordValue(sanitized, 'started_at', readStringField(value, 'started_at'));
  setRecordValue(
    sanitized,
    'completed_at',
    readStringField(value, 'completed_at'),
  );
  setRecordValue(
    sanitized,
    'retry_count',
    readNumberField(value, 'retry_count'),
  );
  setRecordValue(
    sanitized,
    'iteration_count',
    readNumberField(value, 'iteration_count'),
  );
  setRecordValue(
    sanitized,
    'report_outputs',
    sanitizeReportOutputs(value.report_outputs),
  );
  setRecordValue(sanitized, 'steps', sanitizePipelineSteps(value.steps));
  setRecordValue(
    sanitized,
    'retry_history',
    sanitizePipelineAttempts(value.retry_history),
  );
  setRecordValue(
    sanitized,
    'iteration_history',
    sanitizePipelineAttempts(value.iteration_history),
  );
  return sanitized;
}

function sanitizePipelineSteps(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const steps: Record<string, unknown> = {};
  for (const [stepId, step] of Object.entries(value)) {
    if (isRecord(step)) {
      steps[stepId] = sanitizePipelineStep(step);
    }
  }
  return steps;
}

function sanitizePipelineStep(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  setRecordValue(sanitized, 'status', readStringField(value, 'status'));
  setRecordValue(sanitized, 'conclusion', readStringField(value, 'conclusion'));
  setRecordValue(sanitized, 'outcome', readStringField(value, 'outcome'));
  setRecordValue(sanitized, 'started_at', readStringField(value, 'started_at'));
  setRecordValue(
    sanitized,
    'completed_at',
    readStringField(value, 'completed_at'),
  );
  setRecordValue(sanitized, 'exit_code', readNumberField(value, 'exit_code'));
  setRecordValue(
    sanitized,
    'error',
    withheldIfCredential(readStringField(value, 'error')),
  );
  setRecordValue(
    sanitized,
    'log_file',
    sanitizePipelinePath(readStringField(value, 'log_file')),
  );
  setRecordValue(
    sanitized,
    'log_format_hint',
    readStringField(value, 'log_format_hint'),
  );
  setRecordValue(
    sanitized,
    'agent_provider',
    readStringField(value, 'agent_provider'),
  );
  setRecordValue(
    sanitized,
    'agent_model',
    readStringField(value, 'agent_model'),
  );
  setRecordValue(
    sanitized,
    'report_outputs',
    sanitizeReportOutputs(value.report_outputs),
  );
  return sanitized;
}

function sanitizePipelineAttempts(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const attempts: unknown[] = [];
  for (const attempt of value) {
    if (isRecord(attempt)) {
      attempts.push(sanitizePipelineAttempt(attempt));
    }
  }
  return attempts;
}

function sanitizePipelineAttempt(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  setRecordValue(sanitized, 'attempt', readNumberField(value, 'attempt'));
  setRecordValue(sanitized, 'iteration', readNumberField(value, 'iteration'));
  setRecordValue(sanitized, 'status', readStringField(value, 'status'));
  setRecordValue(sanitized, 'conclusion', readStringField(value, 'conclusion'));
  setRecordValue(sanitized, 'outcome', readStringField(value, 'outcome'));
  setRecordValue(sanitized, 'started_at', readStringField(value, 'started_at'));
  setRecordValue(
    sanitized,
    'completed_at',
    readStringField(value, 'completed_at'),
  );
  setRecordValue(sanitized, 'steps', sanitizePipelineSteps(value.steps));
  return sanitized;
}

function sanitizeReportOutputs(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const sanitized: Record<string, unknown> = {};
  setRecordValue(
    sanitized,
    'report_file',
    sanitizePipelinePath(readStringField(value, 'report_file')),
  );
  setRecordValue(
    sanitized,
    'report_json_file',
    sanitizePipelinePath(readStringField(value, 'report_json_file')),
  );
  return sanitized;
}

function sanitizePipelinePath(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (isPathWithinRoot(value, getPipelineExecutionsDir())) {
    return dataRelativeZipPath(value);
  }

  const normalizedZipPath = normalizeZipPath(toZipPath(value));
  if (
    normalizedZipPath !== null &&
    (normalizedZipPath === 'pipeline-executions' ||
      normalizedZipPath.startsWith('pipeline-executions/'))
  ) {
    return normalizedZipPath;
  }

  return posix.basename(value.split('\\').join('/'));
}

async function includeStandaloneChatDetails(
  builder: FeedbackBundleBuilder,
  chatProjectIds: string[],
  oversizedRetryContext?: FeedbackContextSnapshot,
): Promise<void> {
  await Promise.all(
    chatProjectIds.map(async (chatProjectId) => {
      const workspaceId = resolveCoworkWorkspaceId(chatProjectId);
      const registeredWorkEntryIds = await listWorkEntryIds(workspaceId);
      const reportingEntry = oversizedRetryContext
        ? reportingWorkEntry(
            workspaceId,
            oversizedRetryContext,
            registeredWorkEntryIds,
          )
        : undefined;
      const tabWorktreeIds = new Set([
        ...registeredWorkEntryIds,
        COWORK_HOME_WORKTREE_ID,
      ]);
      for (const worktreeId of tabWorktreeIds) {
        const chatTabsFilePath = getWorkspaceChatTabsFilePath(
          workspaceId,
          worktreeId,
        );
        if (
          reportingEntry !== undefined &&
          worktreeId !== reportingEntry &&
          worktreeId !== COWORK_HOME_WORKTREE_ID
        ) {
          const root = dirname(dirname(chatTabsFilePath));
          for (const path of [
            join(root, 'chat-storage-v2', worktreeId),
            join(root, 'chat-storage-manifests', `${worktreeId}.json`),
            chatTabsFilePath,
          ]) {
            builder.recordSkipped(dataRelativeZipPath(path), 'policy-excluded');
          }
          continue;
        }
        await includeCanonicalChatDetails(
          builder,
          dirname(dirname(chatTabsFilePath)),
          worktreeId,
        );
        await addLegacyChatTabsIfCurrent(
          builder,
          dirname(dirname(chatTabsFilePath)),
          worktreeId,
          chatTabsFilePath,
        );
      }
      await includeStandaloneChatHistory(builder, chatProjectId);
    }),
  );

  const selectedProjectIds = new Set(chatProjectIds);
  await includeMatchingTranscripts(builder, (entry) => {
    if (!TRANSCRIPT_CHAT_EVENTS.has(entry.eventType)) {
      return false;
    }
    if (
      entry.projectId === STANDALONE_CHAT_PROJECT_ID &&
      entry.worktreeId !== undefined &&
      selectedProjectIds.has(entry.worktreeId)
    ) {
      return true;
    }
    return (
      entry.projectId !== undefined &&
      isCoworkWorkspace(entry.projectId) &&
      selectedProjectIds.has(entry.projectId)
    );
  });
}

function reportingWorkEntry(
  workspaceId: string,
  context: FeedbackContextSnapshot,
  registeredWorkEntryIds: readonly string[],
): string | undefined {
  if (
    isFeedbackScopeId(context.worktreeId) &&
    registeredWorkEntryIds.includes(context.worktreeId) &&
    resolveCoworkWorkspaceId(
      context.workspaceId ?? context.chatProjectId ?? '',
    ) === workspaceId
  ) {
    return context.worktreeId;
  }
  return undefined;
}

function isFeedbackScopeId(value: string | undefined): value is string {
  if (!value) return false;
  try {
    validateId(value, 'feedback scope');
    return true;
  } catch {
    return false;
  }
}

async function includeMatchingTranscripts(
  builder: FeedbackBundleBuilder,
  matches: (entry: AgentAuditEntry) => boolean,
): Promise<void> {
  if (builder.hasReachedCollectionLimit()) return;
  const overContents = new Set<string>();
  const auditDir = getAgentObservabilityAuditDir();
  let entries: Dirent<string>[];
  try {
    entries = await readdir(auditDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (builder.hasReachedCollectionLimit()) return;
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) {
      continue;
    }
    const auditPath = join(auditDir, entry.name);
    let source: ReadStream;
    try {
      source = createReadStream(auditPath, { encoding: 'utf8' });
    } catch {
      continue;
    }
    const sourceDone = finished(source).catch(() => undefined);
    const lines = createInterface({ input: source, crlfDelay: Infinity });
    source.on('error', () => lines.close());
    try {
      for await (const line of lines) {
        if (builder.hasReachedCollectionLimit()) return;
        if (line.trim().length === 0) {
          continue;
        }
        const auditEntry = parseAuditEntry(line);
        if (
          auditEntry === null ||
          !auditEntry.hasTranscript ||
          !matches(auditEntry)
        ) {
          continue;
        }
        if (isWorkflowAuditTranscript(auditEntry)) {
          builder.recordSkipped(
            `workflow-assistant-chats-v1/audit-transcripts/${auditEntry.worktreeId ?? 'unknown'}`,
            'policy-excluded',
          );
          continue;
        }
        let zipPath: string | undefined;
        try {
          const transcriptPath = getAgentObservabilityTranscriptFilePath({
            id: auditEntry.id,
            eventType: auditEntry.eventType,
            startedAt: auditEntry.startedAt,
          });
          zipPath = dataRelativeZipPath(transcriptPath);
          if (overContents.has(zipPath)) continue;
          await builder.addFileIfSafe(transcriptPath, zipPath, {
            sourceRoot: getDataDir(),
            allowTranscript: true,
            omitForSize: true,
          });
          if (builder.hasReachedCollectionLimit()) return;
        } catch (error) {
          if (!(error instanceof FeedbackArchiveSizeLimitError)) continue;
          if (error.limit !== 'contents' || zipPath === undefined) throw error;
          overContents.add(zipPath);
          builder.recordSkipped(zipPath, 'too-large');
        }
      }
    } catch (error) {
      if (error instanceof FeedbackArchiveSizeLimitError) throw error;
    } finally {
      lines.close();
      source.destroy();
      await sourceDone;
    }
  }
}

function parseAuditEntry(line: string): AgentAuditEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isAuditEntry(parsed)) {
    return null;
  }
  return parsed;
}

function isAuditEntry(value: unknown): value is AgentAuditEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (
    !('id' in value) ||
    !('eventType' in value) ||
    !('startedAt' in value) ||
    !('hasTranscript' in value)
  ) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    typeof value.eventType === 'string' &&
    parseAgentAuditEventType(value.eventType) !== null &&
    typeof value.startedAt === 'string' &&
    typeof value.hasTranscript === 'boolean'
  );
}

function getPipelineExecutionsDir(): string {
  return join(getDataDir(), 'pipeline-executions');
}

function dataRelativeZipPath(sourcePath: string): string {
  return toZipPath(relative(getDataDir(), sourcePath));
}

function toZipPath(pathValue: string): string {
  return pathValue.split(sep).join(posix.sep);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRecordField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumberField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readBooleanField(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

function setRecordValue(
  record: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (value !== undefined) {
    record[key] = value;
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  if (!('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function formatFeedbackTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace('.', '');
}
