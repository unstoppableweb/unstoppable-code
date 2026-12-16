import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises';
import * as path from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { StorageHostPlatform } from '@canopy/core-runtime/storage';
import {
  flushDirectory,
  flushDirectorySync,
} from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/core-platform/owner-lock-file';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import {
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import {
  assembleWorkflowHistoryView,
  createDurableReplayFileWriter,
  workflowProvenanceLogReader,
  CORE_PIPELINE_EXECUTION_CALLER_GRANTS,
  corePipelineExecutionNotFoundError,
  corePipelineExecutionOwnedElsewhereError,
  corePipelineExecutionWriteRefusedError,
  corePipelineInvalidLogPathError,
  corePipelineInvalidReportPathError,
  corePipelineReportNotFoundError,
  corePipelineWorktreeDefinitionNotFoundError,
  createCorePipelineExecutionReadModule,
  parseWorktreePipelineDocument,
  type CorePipelineExecutionReadHost,
  type WorkflowHistoryBotSummary,
  type WorkflowHistoryRemovedScheduleEntry,
  type WorkflowHistoryScheduleEntry,
} from '@canopy/core-runtime/node/pipeline';
import {
  createPipelineDefinitionStore,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import { createDaemonPipelineDefinitionStoreEnvironment } from '@canopy/core-runtime/node/pipeline/store/daemon';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import {
  CURRENT_EXECUTION_STATE_VERSION,
  ExecutionStateWriteRefusedError,
  isPathInsideExecutionsDir,
  listExecutionSummaries,
  loadExecutionState,
  relativeToExecutionsDir,
  setExecutionHidden,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { readStepLogFile } from '@canopy/execution-engine/node/pipelines/executor/step-log-positions';
import {
  CorePipelineAdvisorSnapshotSchema,
  normalizePipelineAdvisorSnapshot,
  type CorePipelineAdvisorSnapshot,
  CorePipelineExecutionStateSchema,
  CorePipelineExecutionSummarySchema,
  CorePipelineExecutionSetHiddenResultSchema,
  CorePipelineHistoryViewSchema,
  CorePipelineQueuedEntrySchema,
  type CanopyJsonValue,
  type CanopyWorkspaceScope,
  type CorePipelineWorktreeListItem,
  type CorePipelineExecutionState,
  type CorePipelineQueuedEntry,
} from '@canopy/protocol/canopy-core';
import {
  hasOnlyLocalPipelineTriggers,
  normalizeWorkflowProvenanceLog,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { daemonBundledPipelinesDir } from './execution-hosts';
import type { PipelineLocalMetadataFile } from '@canopy/core-runtime/node/pipeline/store';
import { DAEMON_PIPELINE_LOCAL_METADATA_CODEC } from '@canopy/core-runtime/node/pipeline/store/daemon';
import { createDaemonPipelineLocalMetadataStore } from './pipeline-local-metadata';

type LocalMetadataFile = PipelineLocalMetadataFile<Record<string, unknown>>;

export { CORE_PIPELINE_EXECUTION_CALLER_GRANTS, loadExecutionState };

const PROJECT_PIPELINE_ID_PREFIX = 'project--';
const DEFAULT_WORKTREE_EXECUTION_LIST_LIMIT = 50;
const MAX_PROJECT_PIPELINE_FILES = 200;
const MAX_PROJECT_PIPELINE_FILE_BYTES = 1_048_576;

export interface DaemonPipelineExecutionReadsOptions {
  readonly dataRoot: string;
  readonly bundledPipelinesDir?: string;
  /** The daemon's own OS, which decides the definitions row (CAN-7524). */
  readonly platform?: StorageHostPlatform;
  readonly resolveScope?: FilesystemScopeResolver;
  readonly workspaceReads?: CoreWorkspaceReadsLoader;
  readonly canopyJson?: Pick<CanopyJsonSourcePort, 'candidates'>;
  /**
   * Chat title lookup by scope. When absent, history actors show no chat
   * titles (the daemon does not host the chat service yet; wire in a real
   * reader once Lane 2 lands).
   */
  readonly readChatTitles?: (scope: {
    projectId: string;
    worktreeId: string;
  }) => Promise<ReadonlyMap<string, string>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPlainRecord(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value));
}

function isSafePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  );
}

function sanitizePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_');
}

// When resolveScope is configured, verify the worktreeId is listed in
// worktrees.json before serving stored definitions to any peer. Without
// resolveScope (test/split-daemon mode) stored defs are always served.
//
// worktrees.json is written by WorkspaceManager at
// <dataRoot>/workspaces/<projectId>/worktrees.json. It may be a root
// WorktreeEntry[] (legacy) or { worktrees: WorktreeEntry[] } (current).
// Each entry carries either `uuid` or `worktreeId`; both are checked so
// the guard works across old and new manager versions.
async function isWorktreeRegisteredOnDisk(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  if (!isSafePathSegment(projectId)) return false;
  const worktreesJson = await readJsonFileOrNull(
    path.join(dataRoot, 'workspaces', projectId, 'worktrees.json'),
  );
  const list: unknown[] = Array.isArray(worktreesJson)
    ? worktreesJson
    : isRecord(worktreesJson) && Array.isArray(worktreesJson.worktrees)
      ? worktreesJson.worktrees
      : [];
  return list
    .filter(isRecord)
    .some((wt) => wt.uuid === worktreeId || wt.worktreeId === worktreeId);
}

function buildStepLogFilePath(
  executionsDir: string,
  executionId: string,
  jobId: string,
  stepId: string,
  attempt: number,
  iteration: number,
  recovery: number,
): string {
  const attemptSuffix = attempt > 0 ? `--attempt${attempt}` : '';
  const iterationSuffix = iteration > 1 ? `--iter${iteration}` : '';
  const recoverySuffix = recovery > 0 ? `--recovery${recovery}` : '';
  return path.join(
    executionsDir,
    executionId,
    'logs',
    `${sanitizePathSegment(jobId)}--${sanitizePathSegment(stepId)}${attemptSuffix}${iterationSuffix}${recoverySuffix}.log`,
  );
}

function isWithinDir(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readJsonFileOrNull(filePath: string): Promise<unknown> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseQueuedHookEntry(
  raw: unknown,
  fileQueueId: string,
): CorePipelineQueuedEntry | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 1 || raw.kind !== 'pipeline') return null;
  if (typeof raw.queueId !== 'string' || raw.queueId !== fileQueueId)
    return null;
  const payload = raw.payload;
  if (!isRecord(payload)) return null;
  if (
    typeof payload.projectId !== 'string' ||
    typeof payload.worktreeId !== 'string' ||
    typeof payload.pipelineId !== 'string' ||
    typeof payload.pipelineName !== 'string' ||
    typeof payload.executionId !== 'string' ||
    typeof payload.enqueuedAt !== 'string' ||
    !isRecord(payload.triggerSource)
  ) {
    return null;
  }
  return CorePipelineQueuedEntrySchema.parse({
    queueId: raw.queueId,
    executionId: payload.executionId,
    projectId: payload.projectId,
    worktreeId: payload.worktreeId,
    pipelineId: payload.pipelineId,
    pipelineName: payload.pipelineName,
    reason: 'pipeline-concurrency',
    reasonLabel: 'Waiting for active pipeline runs to finish',
    enqueuedAt: payload.enqueuedAt,
    trigger_source: payload.triggerSource,
  });
}

/** A user pipeline's entry, through the daemon's store (CAN-9910 O3a). */
function readUserPipelineMetadataRecord(
  file: LocalMetadataFile,
  pipelineId: string,
): Record<string, unknown> | undefined {
  return file.entries[
    DAEMON_PIPELINE_LOCAL_METADATA_CODEC.userPipelineKey(pipelineId)
  ];
}

function scheduledUserPipelineIdFromRaw(
  activity: Record<string, unknown>,
  localMetadataRaw: LocalMetadataFile,
  hasStoredUserPipeline: (pipelineId: string) => boolean,
): string | undefined {
  const action = activity.action;
  if (!isRecord(action) || action.type !== 'worktree_pipeline')
    return undefined;
  const pipelineId = action.pipelineId;
  if (typeof pipelineId !== 'string' || pipelineId.length === 0)
    return undefined;
  if (action.pipelineSource === 'user') return pipelineId;
  if (action.pipelineSource !== undefined) return undefined;
  const metadata = readUserPipelineMetadataRecord(localMetadataRaw, pipelineId);
  if (
    metadata &&
    (metadata.ownerAutomationId !== undefined ||
      metadata.workflowPage === true ||
      metadata.agentHidden === true)
  ) {
    return pipelineId;
  }
  const target = isRecord(action.target) ? action.target : undefined;
  const noProject =
    target?.kind === 'global' ||
    (action.target === undefined && action.workspaceId === undefined);
  return noProject && hasStoredUserPipeline(pipelineId)
    ? pipelineId
    : undefined;
}

function projectPipelinesDirs(
  checkoutRoot: string,
  canopyJson?: Pick<CanopyJsonSourcePort, 'candidates'>,
): string[] {
  if (canopyJson) {
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (const candidate of canopyJson.candidates(checkoutRoot)) {
      const dir = path.join(path.dirname(candidate), 'pipelines');
      if (!seen.has(dir)) {
        seen.add(dir);
        dirs.push(dir);
      }
    }
    if (dirs.length > 0) return dirs;
  }
  return [path.join(checkoutRoot, '.canopy', 'pipelines')];
}

function getProjectPipelineId(relativeFilePath: string): string {
  const normalized = relativeFilePath.split(path.sep).join('/');
  return `${PROJECT_PIPELINE_ID_PREFIX}${normalized}`;
}

interface DiscoveredProjectPipeline {
  readonly pipelineId: string;
  readonly relativeFilePath: string;
  readonly filename: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly document: string;
}

async function discoverProjectPipelineFiles(
  checkoutRoot: string,
  canopyJson?: Pick<CanopyJsonSourcePort, 'candidates'>,
): Promise<{ files: DiscoveredProjectPipeline[]; truncated: boolean }> {
  const discovered: DiscoveredProjectPipeline[] = [];
  const seenIds = new Set<string>();
  const dirs = projectPipelinesDirs(checkoutRoot, canopyJson);

  for (const rootDir of dirs) {
    let realRoot: string;
    try {
      realRoot = await realpath(rootDir);
      if (!(await stat(realRoot)).isDirectory()) continue;
    } catch {
      continue;
    }
    const walk = async (dir: string): Promise<void> => {
      if (discovered.length >= MAX_PROJECT_PIPELINE_FILES) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (discovered.length >= MAX_PROJECT_PIPELINE_FILES) return;
        const fullPath = path.join(dir, entry.name);
        let entryStat;
        try {
          entryStat = await lstat(fullPath);
        } catch {
          continue;
        }
        if (entryStat.isSymbolicLink()) continue;
        if (entryStat.isDirectory()) {
          await walk(fullPath);
          continue;
        }
        if (!entryStat.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (ext !== '.yml' && ext !== '.yaml') continue;
        if (entryStat.size > MAX_PROJECT_PIPELINE_FILE_BYTES) continue;
        let realFile: string;
        try {
          realFile = await realpath(fullPath);
        } catch {
          continue;
        }
        if (!isWithinDir(realRoot, realFile)) continue;
        const rel = path.relative(realRoot, realFile).split(path.sep).join('/');
        const pipelineId = getProjectPipelineId(rel);
        if (seenIds.has(pipelineId)) continue;
        let document: string;
        try {
          document = await readFile(realFile, 'utf8');
        } catch {
          continue;
        }
        seenIds.add(pipelineId);
        const createdAt =
          entryStat.birthtimeMs > 0
            ? entryStat.birthtime.toISOString()
            : entryStat.mtime.toISOString();
        discovered.push({
          pipelineId,
          relativeFilePath: rel,
          filename: rel,
          createdAt,
          updatedAt: entryStat.mtime.toISOString(),
          document,
        });
      }
    };
    await walk(realRoot);
  }
  const truncated = discovered.length >= MAX_PROJECT_PIPELINE_FILES;
  if (truncated) {
    process.emitWarning(
      `Project workflow discovery reached its ${MAX_PROJECT_PIPELINE_FILES}-file limit; additional workflows may be omitted.`,
      { code: 'PIPELINE_DISCOVERY_TRUNCATED' },
    );
  }
  return { files: discovered, truncated };
}

// Leave room for the response envelope and the list's JSON delimiters.
const ADVISOR_BYTES = 4 * 1024 * 1024 - 4096;

async function advisorRoot(dataRoot: string): Promise<string | null> {
  const canonical = await realpath(dataRoot).catch(() => null);
  if (!canonical) return null;
  const root = path.join(canonical, 'pipeline-executions');
  const info = await lstat(root).catch(() => null);
  return info?.isDirectory() &&
    (await realpath(root).catch(() => null)) === root
    ? root
    : null;
}

// The writer atomically replaces these files. Read one opened generation,
// refusing links (including directory junctions) and checking its identity
// against the confined name before using any bytes.
async function readAdvisorJson(
  root: string,
  ...parts: string[]
): Promise<unknown> {
  const file = path.join(root, ...parts);
  try {
    if (parts.length > 1 && !(await lstat(path.dirname(file))).isDirectory())
      return null;
    const before = await lstat(file, { bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size > ADVISOR_BYTES ||
      (await realpath(file)) !== file
    )
      return null;
    const handle = await open(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const current = await handle.stat({ bigint: true });
      if (
        current.dev !== before.dev ||
        current.ino !== before.ino ||
        current.size !== before.size ||
        current.nlink !== 1n ||
        (await realpath(file)) !== file
      )
        return null;
      const bytes = Buffer.alloc(Number(current.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      return JSON.parse(bytes.toString('utf8'));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

interface SizedAdvisorSnapshot {
  snapshot: CorePipelineAdvisorSnapshot;
  size: number;
}

async function readAdvisor(
  root: string,
  executionId: string,
): Promise<SizedAdvisorSnapshot | null> {
  if (!isValidId(executionId) || isWindowsDeviceName(executionId)) return null;
  const stored = normalizePipelineAdvisorSnapshot(
    await readAdvisorJson(root, executionId, 'pipeline-advisor.json'),
    executionId,
  );
  if (!stored) return null;
  const snapshot = CorePipelineAdvisorSnapshotSchema.parse(stored);
  if (!snapshot.pipelineStartedAt) {
    const state = await readAdvisorJson(root, `${executionId}.json`);
    if (
      isRecord(state) &&
      state.id === executionId &&
      typeof state.version === 'number' &&
      Number.isInteger(state.version) &&
      state.version >= 1 &&
      state.version <= CURRENT_EXECUTION_STATE_VERSION &&
      typeof state.started_at === 'string' &&
      state.started_at.trim()
    ) {
      snapshot.pipelineStartedAt = state.started_at;
      snapshot.startedAtFromState = true;
    }
  }
  const size = Buffer.byteLength(JSON.stringify(snapshot));
  return size <= ADVISOR_BYTES ? { snapshot, size } : null;
}

async function listAdvisors(
  root: string,
  requested: string[] | undefined,
  signal: AbortSignal,
): Promise<CorePipelineAdvisorSnapshot[]> {
  const ids =
    requested ??
    (await readdir(root, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  const snapshots: SizedAdvisorSnapshot[] = [];
  let bytes = 0;
  let firstOmitted: string | undefined;
  // Compact in batches so an unfiltered history never retains the whole store.
  const compact = (): void => {
    snapshots.sort((a, b) =>
      b.snapshot.lastUpdatedAt.localeCompare(a.snapshot.lastUpdatedAt),
    );
    bytes = 0;
    for (const [index, entry] of snapshots.entries()) {
      const size = entry.size + (index ? 1 : 0);
      if (bytes + size > ADVISOR_BYTES) {
        firstOmitted = entry.snapshot.lastUpdatedAt;
        snapshots.length = index;
        break;
      }
      bytes += size;
    }
  };
  for (const id of ids) {
    signal.throwIfAborted();
    const entry = await readAdvisor(root, id);
    if (!entry) continue;
    // A previous batch already filled the prefix up to this point.
    if (
      firstOmitted &&
      entry.snapshot.lastUpdatedAt.localeCompare(firstOmitted) <= 0
    )
      continue;
    snapshots.push(entry);
    bytes += entry.size + 1;
    if (bytes >= 2 * ADVISOR_BYTES) compact();
  }
  compact();
  return snapshots.map((entry) => entry.snapshot);
}

/**
 * Core-daemon host implementation of S4 pipeline execution reads and light
 * writes over `${dataRoot}` (CAN-3166 S4).
 */
export function createDaemonPipelineExecutionReadHost(
  options: DaemonPipelineExecutionReadsOptions,
): CorePipelineExecutionReadHost {
  const executionsDir = path.join(options.dataRoot, 'pipeline-executions');
  const hookQueueDir = path.join(
    options.dataRoot,
    'initiated-work',
    'hook-queue',
  );
  const localMetadata = createDaemonPipelineLocalMetadataStore(
    options.dataRoot,
  );
  const automationsPath = path.join(options.dataRoot, 'automations.json');
  const botsPath = path.join(options.dataRoot, 'bots.json');

  let definitionStore: PipelineDefinitionStore | undefined;
  const getDefinitionStore = (): PipelineDefinitionStore => {
    if (!definitionStore) {
      definitionStore = createPipelineDefinitionStore(
        createDaemonPipelineDefinitionStoreEnvironment({
          dataRoot: options.dataRoot,
          bundledPipelinesDir:
            options.bundledPipelinesDir ?? daemonBundledPipelinesDir(),
          lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
          flushDirectorySync,
          platform:
            options.platform === undefined
              ? hostOperatingSystem()
              : options.platform,
        }),
      );
    }
    return definitionStore;
  };

  const resolveDefaultWorktreeId = async (
    projectId: string,
    context: CanopyHandlerContext,
  ): Promise<string | null> => {
    if (options.workspaceReads) {
      try {
        const loaded = await options.workspaceReads.load();
        const workspace = await loaded.handlers['core.workspace.get'](
          { workspaceId: projectId },
          context,
        );
        const rawWorktrees = workspace.worktrees;
        if (Array.isArray(rawWorktrees)) {
          const worktrees = rawWorktrees.filter(
            (wt): wt is { [key: string]: CanopyJsonValue } =>
              typeof wt === 'object' && wt !== null && !Array.isArray(wt),
          );
          const preferred =
            worktrees.find((wt) => wt['setupPhase'] !== 'git-pending') ??
            worktrees[0];
          if (typeof preferred?.['worktreeId'] === 'string')
            return preferred['worktreeId'];
        }
      } catch {
        // Fall through to on-disk worktrees.json lookup below.
      }
    }
    if (!isSafePathSegment(projectId)) return null;
    const worktreesJson = await readJsonFileOrNull(
      path.join(options.dataRoot, 'workspaces', projectId, 'worktrees.json'),
    );
    const list = Array.isArray(worktreesJson)
      ? worktreesJson
      : isRecord(worktreesJson) && Array.isArray(worktreesJson.worktrees)
        ? worktreesJson.worktrees
        : [];
    const entries = list.filter(isRecord);
    const preferred =
      entries.find((wt) => wt.setupPhase !== 'git-pending') ?? entries[0];
    return typeof preferred?.uuid === 'string'
      ? preferred.uuid
      : typeof preferred?.worktreeId === 'string'
        ? preferred.worktreeId
        : null;
  };

  const resolveWorktreeCheckoutRoot = async (
    projectId: string,
    worktreeId: string,
  ): Promise<string | null> => {
    if (options.resolveScope) {
      const scope: CanopyWorkspaceScope = {
        workspaceId: projectId,
        worktreeId,
      };
      try {
        const catalog = await readFilesystemScope(
          scope,
          await options.resolveScope(scope, 'roots'),
          'roots',
        );
        const roots = catalog.roots
          .filter((root) => root.kind !== 'attachments')
          .map((root) => root.absolutePath);
        if (roots.length === 1) {
          return roots[0];
        }
        // Multiple roots: use in-process which picks the primary checkout root.
        if (roots.length > 1) {
          return null;
        }
      } catch {
        // scope resolver has no entry for this worktree
      }
      return null;
    }
    return null;
  };

  return {
    async getAdvisor({ executionId }) {
      const root = await advisorRoot(options.dataRoot);
      const entry = root && (await readAdvisor(root, executionId));
      return { snapshot: entry ? entry.snapshot : null };
    },

    async listAdvisors({ executionIds }, context) {
      const root = await advisorRoot(options.dataRoot);
      return {
        snapshots: root
          ? await listAdvisors(root, executionIds, context.signal)
          : [],
      };
    },

    async getExecution({ executionId }) {
      const state = await loadExecutionState(executionId, executionsDir);
      return {
        execution: state ? CorePipelineExecutionStateSchema.parse(state) : null,
      };
    },

    async listExecutions({ projectId, worktreeId, pipelineId, limit }) {
      let summaries = await listExecutionSummaries(executionsDir);
      if (projectId !== undefined) {
        summaries = summaries.filter((s) => s.project_id === projectId);
      }
      if (worktreeId !== undefined) {
        summaries = summaries.filter((s) => s.worktree_id === worktreeId);
      }
      if (pipelineId !== undefined) {
        summaries = summaries.filter((s) => s.pipeline_id === pipelineId);
      }
      if (limit !== undefined) {
        summaries = summaries.slice(0, limit);
      }
      return {
        executions: summaries.map((summary) =>
          CorePipelineExecutionSummarySchema.parse(summary),
        ),
      };
    },

    async setExecutionHidden({ executionId, hidden }, context) {
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            context.caller.principalId,
            context.caller.clientInstanceId,
            context.metadata.idempotencyKey,
          ]),
        )
        .digest('hex');
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ executionId, hidden }))
        .digest('hex');
      const receiptsDir = path.join(executionsDir, 'visibility-receipts');
      const receiptPath = path.join(receiptsDir, `${key}.json`);
      const artifactsDir = path.join(executionsDir, executionId);
      const outcomesDir = path.join(artifactsDir, 'visibility-receipts');
      const outcomePath = path.join(outcomesDir, `${key}.json`);
      await mkdir(receiptsDir, { recursive: true, mode: 0o700 });
      await flushDirectory(executionsDir);
      // Exclusive admission precedes the effect. A durable pending receipt
      // survives a crash and refuses retries whose outcome is uncertain.
      let reservation;
      try {
        reservation = await open(receiptPath, 'wx', 0o600);
      } catch (error) {
        if (!isRecord(error) || error.code !== 'EEXIST') throw error;
        let saved: unknown;
        try {
          saved = JSON.parse(await readFile(receiptPath, 'utf8'));
        } catch (cause) {
          throw corePipelineExecutionWriteRefusedError(
            "Couldn't update workflow visibility. A saved change couldn't be read. Refresh before trying again.",
            cause,
          );
        }
        if (!isRecord(saved) || saved.version !== 1) {
          throw corePipelineExecutionWriteRefusedError(
            "Couldn't update workflow visibility. A saved change couldn't be read. Refresh before trying again.",
          );
        }
        if (saved.fingerprint !== fingerprint) {
          throw new CanopyOperationError({
            kind: 'conflict',
            message:
              "Couldn't update workflow visibility. This request was already used for a different change.",
            retry: { kind: 'never' },
          });
        }
        if (saved.status === 'completed') {
          // Reflush a prior settlement whose directory flush may have failed.
          await flushDirectory(receiptsDir);
          if (!(await loadExecutionState(executionId, executionsDir))) {
            throw corePipelineExecutionNotFoundError(executionId);
          }
          let outcome: unknown;
          try {
            outcome = JSON.parse(await readFile(outcomePath, 'utf8'));
          } catch (cause) {
            if (!(await loadExecutionState(executionId, executionsDir))) {
              throw corePipelineExecutionNotFoundError(executionId);
            }
            throw corePipelineExecutionWriteRefusedError(
              "Couldn't update workflow visibility. A saved change couldn't be read. Refresh before trying again.",
              cause,
            );
          }
          const parsed =
            CorePipelineExecutionSetHiddenResultSchema.safeParse(outcome);
          if (
            !parsed.success ||
            parsed.data.executionId !== executionId ||
            parsed.data.hidden !== hidden ||
            parsed.data.execution.id !== executionId
          ) {
            throw corePipelineExecutionWriteRefusedError(
              "Couldn't update workflow visibility. A saved change couldn't be read. Refresh before trying again.",
            );
          }
          return parsed.data;
        }
        if (saved.status === 'not_found')
          throw corePipelineExecutionNotFoundError(executionId);
        if (saved.status === 'owner_refused')
          throw corePipelineExecutionOwnedElsewhereError();
        throw corePipelineExecutionWriteRefusedError(
          "Couldn't update workflow visibility. An earlier change hasn't finished. Refresh before trying again.",
        );
      }
      try {
        await reservation.writeFile(
          JSON.stringify({ version: 1, fingerprint, status: 'pending' }),
        );
        await reservation.sync();
      } finally {
        await reservation.close();
      }
      await flushDirectory(receiptsDir);
      const saveReceipt = createDurableReplayFileWriter(flushDirectory);
      let state;
      try {
        state = await setExecutionHidden(
          executionId,
          hidden,
          executionsDir,
          async (updated) => {
            // Cleanup deletes this execution's artifact tree. The state writer
            // holds its existing lock through payload and tombstone settlement,
            // so a deletion cannot race a later payload installation.
            await mkdir(outcomesDir, { recursive: true, mode: 0o700 });
            await flushDirectory(artifactsDir);
            await flushDirectory(executionsDir);
            await saveReceipt(
              outcomePath,
              JSON.stringify({
                executionId,
                hidden,
                execution: CorePipelineExecutionStateSchema.parse(updated),
              }),
            );
            // Only the non-sensitive fingerprint/status survives deletion.
            await saveReceipt(
              receiptPath,
              JSON.stringify({ version: 1, fingerprint, status: 'completed' }),
            );
          },
          context.signal,
        );
      } catch (error) {
        if (
          error instanceof ExecutionStateWriteRefusedError &&
          error.reason === 'owned_by_other_process'
        ) {
          // The owner fence refused under the execution lock before any
          // install: nothing was written. Settle the key durably so its
          // sender may hand the write to the run's owner (CAN-9910 #12836).
          await saveReceipt(
            receiptPath,
            JSON.stringify({
              version: 1,
              fingerprint,
              status: 'owner_refused',
            }),
          );
          throw corePipelineExecutionOwnedElsewhereError(error);
        }
        if (error instanceof ExecutionStateWriteRefusedError) {
          throw corePipelineExecutionWriteRefusedError(error.message, error);
        }
        throw error;
      }
      if (!state) {
        await saveReceipt(
          receiptPath,
          JSON.stringify({ version: 1, fingerprint, status: 'not_found' }),
        );
        throw corePipelineExecutionNotFoundError(executionId);
      }
      const result = {
        executionId,
        hidden,
        execution: CorePipelineExecutionStateSchema.parse(state),
      };
      return result;
    },

    async readReportFile({ executionId, kind }) {
      const state = await loadExecutionState(executionId, executionsDir);
      if (!state) {
        throw corePipelineExecutionNotFoundError(executionId);
      }
      const filePath =
        kind === 'text'
          ? state.report_outputs?.report_file
          : state.report_outputs?.report_json_file;
      if (!filePath) {
        throw corePipelineReportNotFoundError(kind);
      }
      const resolvedPath = path.resolve(filePath);
      const relativePath = relativeToExecutionsDir(executionsDir, resolvedPath);
      if (relativePath === null) {
        throw corePipelineInvalidReportPathError();
      }
      let content: string;
      try {
        content = await readFile(resolvedPath, 'utf8');
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        ) {
          throw corePipelineReportNotFoundError(kind);
        }
        throw error;
      }
      return {
        executionId,
        kind,
        content,
        relativePath,
      };
    },

    async readStepLog({ locator, format }) {
      if (locator.kind === 'step' && !isSafePathSegment(locator.executionId)) {
        throw corePipelineInvalidLogPathError();
      }
      const resolvedPath =
        locator.kind === 'relativePath'
          ? path.resolve(executionsDir, locator.relativePath)
          : buildStepLogFilePath(
              executionsDir,
              locator.executionId,
              locator.jobId,
              locator.stepId,
              locator.attempt ?? 0,
              locator.iteration ?? 1,
              locator.recovery ?? 0,
            );
      if (!isPathInsideExecutionsDir(executionsDir, resolvedPath)) {
        throw corePipelineInvalidLogPathError();
      }
      const data = await readStepLogFile(resolvedPath, {
        format: format === 'text' ? 'text' : 'lines',
      });
      return {
        lines: data.lines,
        ...(data.text !== undefined ? { text: data.text } : {}),
        byteLength: data.byteLength ?? 0,
        ...(data.generation !== undefined
          ? { generation: data.generation }
          : {}),
      };
    },

    async listQueuedExecutions() {
      let names: string[];
      try {
        names = await readdir(hookQueueDir);
      } catch {
        return { entries: [] };
      }
      const entries: CorePipelineQueuedEntry[] = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const queueId = name.slice(0, -'.json'.length);
        const parsed = await readJsonFileOrNull(path.join(hookQueueDir, name));
        const entry = parseQueuedHookEntry(parsed, queueId);
        if (entry) entries.push(entry);
      }
      entries.sort((left, right) => {
        const leftAt =
          typeof left.enqueuedAt === 'string' ? left.enqueuedAt : '';
        const rightAt =
          typeof right.enqueuedAt === 'string' ? right.enqueuedAt : '';
        return leftAt.localeCompare(rightAt);
      });
      return { entries };
    },

    async getHistory({ pipelineId }) {
      const store = getDefinitionStore();
      const presence = store.readStoredPipelinePresence(pipelineId);
      if (presence !== 'present') {
        return { history: null };
      }
      const localMetadataRaw = localMetadata.read();
      const readLog = workflowProvenanceLogReader();
      const history = await assembleWorkflowHistoryView(pipelineId, {
        workflowLog: (id): Promise<WorkflowProvenanceLog | undefined> => {
          const entry = readUserPipelineMetadataRecord(localMetadataRaw, id);
          const raw = normalizeWorkflowProvenanceLog(entry?.workflowProvenance);
          return Promise.resolve(raw ? readLog(raw) : undefined);
        },
        scheduleProvenance: async () => {
          const raw = await readJsonFileOrNull(automationsPath);
          if (!isRecord(raw)) return { schedules: [], removed: [] };
          const activities = Array.isArray(raw.activities)
            ? raw.activities.filter(isRecord)
            : [];
          const schedules: WorkflowHistoryScheduleEntry[] = [];
          for (const activity of activities) {
            if (typeof activity.id !== 'string') continue;
            const normalized = normalizeWorkflowProvenanceLog(
              activity.workflowProvenance,
            );
            if (!normalized) continue;
            const log = readLog(normalized);
            const targetPipelineId = scheduledUserPipelineIdFromRaw(
              activity,
              localMetadataRaw,
              (id) => store.readStoredPipelinePresence(id) === 'present',
            );
            schedules.push({
              scheduleId: activity.id,
              ...(targetPipelineId ? { pipelineId: targetPipelineId } : {}),
              log,
            });
          }
          const removedRaw = Array.isArray(raw.removedScheduleHistory)
            ? raw.removedScheduleHistory.filter(isRecord)
            : [];
          const removed: WorkflowHistoryRemovedScheduleEntry[] = [];
          for (const item of removedRaw) {
            if (typeof item.scheduleId !== 'string') continue;
            const normalized = normalizeWorkflowProvenanceLog(item.log);
            if (!normalized) continue;
            removed.push({
              scheduleId: item.scheduleId,
              log: readLog(normalized),
            });
          }
          return { schedules, removed };
        },
        chatTitles: ({ projectId, worktreeId }) =>
          options.readChatTitles
            ? options.readChatTitles({ projectId, worktreeId })
            : Promise.resolve(new Map<string, string>()),
        bots: async (): Promise<
          ReadonlyMap<string, WorkflowHistoryBotSummary>
        > => {
          const raw = await readJsonFileOrNull(botsPath);
          const map = new Map<string, WorkflowHistoryBotSummary>();
          const botsList =
            isRecord(raw) && Array.isArray(raw.bots)
              ? raw.bots.filter(isRecord)
              : [];
          for (const bot of botsList) {
            if (typeof bot.botId !== 'string' || typeof bot.name !== 'string')
              continue;
            map.set(bot.botId, {
              name: bot.name,
              deleted: bot.deletedAt !== null && bot.deletedAt !== undefined,
            });
          }
          return map;
        },
      });
      return { history: CorePipelineHistoryViewSchema.parse(history) };
    },

    async listWorktreeExecutions({ projectId, worktreeId, limit }) {
      const summaries = await listExecutionSummaries(executionsDir);
      const filtered = summaries.filter(
        (summary) =>
          summary.project_id === projectId &&
          summary.worktree_id === worktreeId,
      );
      const effectiveLimit = limit ?? DEFAULT_WORKTREE_EXECUTION_LIST_LIMIT;
      const selected = filtered.slice(0, effectiveLimit);
      const loaded = await Promise.all(
        selected.map((summary) =>
          loadExecutionState(summary.id, executionsDir).catch(() => null),
        ),
      );
      const executions: CorePipelineExecutionState[] = [];
      for (const state of loaded) {
        if (
          !state ||
          state.project_id !== projectId ||
          state.worktree_id !== worktreeId
        ) {
          continue;
        }
        executions.push(CorePipelineExecutionStateSchema.parse(state));
      }
      return {
        executions,
        totalMatches: filtered.length,
        truncated: filtered.length > effectiveLimit,
      };
    },

    async getWorktreeExecution({ projectId, worktreeId, executionId }) {
      const state = await loadExecutionState(executionId, executionsDir);
      if (
        !state ||
        state.project_id !== projectId ||
        state.worktree_id !== worktreeId
      ) {
        throw corePipelineExecutionNotFoundError();
      }
      return { execution: CorePipelineExecutionStateSchema.parse(state) };
    },

    async listWorktreePipelines({ projectId, worktreeId }, context) {
      const resolvedWorktreeId =
        worktreeId ?? (await resolveDefaultWorktreeId(projectId, context));
      if (!resolvedWorktreeId) {
        return { worktreeId: null, pipelines: [] };
      }
      const checkoutRoot = await resolveWorktreeCheckoutRoot(
        projectId,
        resolvedWorktreeId,
      );
      if (options.resolveScope && !checkoutRoot) {
        // With a scope resolver, null checkoutRoot means the worktree has no
        // roots on this machine. Block foreign project/worktree combinations;
        // serve stored defs only when the worktreeId is registered on disk.
        const registered = await isWorktreeRegisteredOnDisk(
          options.dataRoot,
          projectId,
          resolvedWorktreeId,
        );
        if (!registered) return { worktreeId: null, pipelines: [] };
      }
      const items: CorePipelineWorktreeListItem[] = [];
      const seenIds = new Set<string>();

      if (checkoutRoot) {
        const { files: projectFiles } = await discoverProjectPipelineFiles(
          checkoutRoot,
          options.canopyJson,
        );
        for (const file of projectFiles) {
          try {
            const parsed = parseWorktreePipelineDocument(file.document);
            if (hasOnlyLocalPipelineTriggers(parsed.triggerTypes)) continue;
            seenIds.add(file.pipelineId);
            items.push({
              pipelineId: file.pipelineId,
              name: parsed.content.name,
              description: parsed.content.description ?? '',
              icon: parsed.content.icon ?? '',
              filename: file.filename,
              source: 'project',
              readonly: true,
              createdAt: file.createdAt,
              updatedAt: file.updatedAt,
              relativeFilePath: file.relativeFilePath,
              content: toPlainRecord(parsed.content),
              document: file.document,
            });
          } catch {
            // Skip malformed project files cleanly.
          }
        }
      }

      const store = getDefinitionStore();
      const storedList = store.listStoredPipelines();
      if (storedList.success && storedList.data) {
        for (const info of storedList.data) {
          if (seenIds.has(info.id)) continue;
          if (
            info.source !== 'bundled' &&
            info.source !== 'project' &&
            info.source !== 'user'
          )
            continue;
          const doc = store.getStoredPipelineText(info.id);
          if (!doc.success || !doc.data) continue;
          try {
            const parsed = parseWorktreePipelineDocument(doc.data);
            if (hasOnlyLocalPipelineTriggers(parsed.triggerTypes)) continue;
            seenIds.add(info.id);
            items.push({
              pipelineId: info.id,
              name: parsed.content.name,
              description: parsed.content.description ?? info.description,
              icon: parsed.content.icon ?? info.icon,
              filename: info.filename,
              source: info.source,
              readonly: info.readonly,
              createdAt: info.createdAt,
              updatedAt: info.updatedAt,
              content: toPlainRecord(parsed.content),
              document: doc.data,
            });
          } catch {
            // Skip malformed stored files cleanly.
          }
        }
      }

      return { worktreeId: resolvedWorktreeId, pipelines: items };
    },

    async getWorktreePipeline({ projectId, worktreeId, pipelineId }, context) {
      const resolvedWorktreeId =
        worktreeId ?? (await resolveDefaultWorktreeId(projectId, context));
      if (!resolvedWorktreeId) {
        throw corePipelineWorktreeDefinitionNotFoundError();
      }
      const checkoutRoot = await resolveWorktreeCheckoutRoot(
        projectId,
        resolvedWorktreeId,
      );
      if (options.resolveScope && !checkoutRoot) {
        // Same policy as listWorktreePipelines: block foreign worktrees.
        const registered = await isWorktreeRegisteredOnDisk(
          options.dataRoot,
          projectId,
          resolvedWorktreeId,
        );
        if (!registered) throw corePipelineWorktreeDefinitionNotFoundError();
      }
      if (checkoutRoot && pipelineId.startsWith(PROJECT_PIPELINE_ID_PREFIX)) {
        const { files: projectFiles } = await discoverProjectPipelineFiles(
          checkoutRoot,
          options.canopyJson,
        );
        const match = projectFiles.find(
          (file) => file.pipelineId === pipelineId,
        );
        if (match) {
          let parsed;
          try {
            parsed = parseWorktreePipelineDocument(match.document);
          } catch {
            throw corePipelineWorktreeDefinitionNotFoundError();
          }
          if (hasOnlyLocalPipelineTriggers(parsed.triggerTypes)) {
            throw corePipelineWorktreeDefinitionNotFoundError();
          }
          return {
            worktreeId: resolvedWorktreeId,
            pipelineId: match.pipelineId,
            source: 'project',
            content: toPlainRecord(parsed.content),
            document: match.document,
          };
        }
      }

      const store = getDefinitionStore();
      // Use getStoredPipelineText directly — readStoredPipelinePresence only
      // checks the user index and returns absent for bundled pipeline ids.
      const doc = store.getStoredPipelineText(pipelineId);
      const storedList = store.listStoredPipelines();
      const storedInfo =
        storedList.success && storedList.data
          ? storedList.data.find((i) => i.id === pipelineId)
          : undefined;
      if (!doc.success || !doc.data) {
        throw corePipelineWorktreeDefinitionNotFoundError();
      }
      let parsed;
      try {
        parsed = parseWorktreePipelineDocument(doc.data);
      } catch {
        throw corePipelineWorktreeDefinitionNotFoundError();
      }
      if (hasOnlyLocalPipelineTriggers(parsed.triggerTypes)) {
        throw corePipelineWorktreeDefinitionNotFoundError();
      }
      const rawSource = storedInfo?.source;
      const source: 'bundled' | 'project' | 'user' =
        rawSource === 'bundled' || rawSource === 'project' ? rawSource : 'user';
      return {
        worktreeId: resolvedWorktreeId,
        pipelineId,
        source,
        content: toPlainRecord(parsed.content),
        document: doc.data,
      };
    },
  };
}

/**
 * Composes the S4 pipeline execution reads & light writes module for
 * core-daemon (`core.pipeline.executions`).
 */
export function createDaemonPipelineExecutionReadsModule(
  options: DaemonPipelineExecutionReadsOptions,
): RuntimeModule {
  return createCorePipelineExecutionReadModule(
    createDaemonPipelineExecutionReadHost(options),
  );
}
