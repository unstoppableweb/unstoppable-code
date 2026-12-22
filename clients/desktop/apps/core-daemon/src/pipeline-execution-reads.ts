import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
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
  type FilesystemRoot,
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
  corePipelineExecutionSourceUnavailableError,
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
import {
  discoverProjectPipelineFiles as discoverSharedProjectPipelineFiles,
  UNATTENDED_PROJECT_DISCOVERY_LIMITS,
  validateProjectCheckoutRoot,
  type ProjectPipelineDiscoveryHost,
} from '@canopy/core-runtime/node/pipeline/project/discovery';
import { attachProjectPipelineShareLinksReadOnly } from '@canopy/core-runtime/node/pipeline/project/share-links-store';
import { measureSerializedBytes } from '@canopy/core-runtime/node/serialized-size-budget';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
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
  CORE_PIPELINE_WORKTREE_EXECUTION_LIST_DEFAULT_LIMIT,
  CORE_PIPELINE_WORKTREE_EXECUTION_LIST_MAX_LIMIT,
  CorePipelineAdvisorSnapshotSchema,
  normalizePipelineAdvisorSnapshot,
  type CorePipelineAdvisorSnapshot,
  CorePipelineExecutionStateSchema,
  CorePipelineExecutionSummarySchema,
  CorePipelineExecutionSetHiddenResultSchema,
  CorePipelineHistoryViewSchema,
  CorePipelineQueuedEntrySchema,
  CorePipelineWorktreeShareLinkSchema,
  type CanopyJsonValue,
  type CanopyWorkspaceScope,
  type CorePipelineWorktreeListItem,
  type CorePipelineWorktreeLocalOnlyProject,
  type CorePipelineWorktreeShareLink,
  type CorePipelineExecutionState,
  type CorePipelineQueuedEntry,
} from '@canopy/protocol/canopy-core';
import {
  hasOnlyLocalPipelineTriggers,
  normalizeWorkflowProvenanceLog,
  type PipelineExecutionScope,
  type PipelineInfo,
  type PipelineTriggerType,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { daemonBundledPipelinesDir } from './execution-hosts';
import type { PipelineLocalMetadataFile } from '@canopy/core-runtime/node/pipeline/store';
import { DAEMON_PIPELINE_LOCAL_METADATA_CODEC } from '@canopy/core-runtime/node/pipeline/store/daemon';
import { createDaemonPipelineLocalMetadataStore } from './pipeline-local-metadata';
import { withPublicAdvisorError } from './pipeline-advisor';

type LocalMetadataFile = PipelineLocalMetadataFile<Record<string, unknown>>;

export {
  CORE_PIPELINE_EXECUTION_CALLER_GRANTS,
  listExecutionSummaries,
  loadExecutionState,
};

const PROJECT_PIPELINE_ID_PREFIX = 'project--';
const STORED_PIPELINE_MAX_SERIALIZED_BYTES =
  UNATTENDED_PROJECT_DISCOVERY_LIMITS.maxSerializedBytes;

function projectBoundedShareLink(
  remote: unknown,
): CorePipelineWorktreeShareLink | undefined {
  if (!isRecord(remote)) return undefined;
  const parsed = CorePipelineWorktreeShareLinkSchema.safeParse({
    ...(remote.accountId !== undefined ? { accountId: remote.accountId } : {}),
    remoteId: remote.remoteId,
    shareScope: remote.shareScope,
  });
  return parsed.success ? parsed.data : undefined;
}

function isPortableRelativePath(value: string): boolean {
  if (!value || value.includes('\\') || value.startsWith('/')) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  const segments = value.split('/');
  return segments.every(
    (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
  );
}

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
  /**
   * CAN-9910 W623: whether a saved queue file is still waiting in the
   * daemon's operation ledger. The daemon writes the hook queue files and
   * removes each one after its operation ends, so a file can outlive its
   * entry; only an entry the ledger still holds as queued is listed. When
   * set, a file it does not confirm (or cannot read) is left out, never
   * shown as a phantom entry. Absent, every readable file is listed.
   */
  readonly queuedPipelineWaiting?: (entry: {
    readonly queueId: string;
    readonly runOperationId: string;
    readonly actionIndex: number;
  }) => Promise<boolean>;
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

/** The ledger receipt fields a saved queue file records (CAN-9910 W623). */
function queuedLedgerKey(
  raw: unknown,
): { runOperationId: string; actionIndex: number } | null {
  if (!isRecord(raw)) return null;
  const { runOperationId, actionIndex } = raw;
  if (typeof runOperationId !== 'string' || runOperationId.length === 0)
    return null;
  if (
    typeof actionIndex !== 'number' ||
    !Number.isSafeInteger(actionIndex) ||
    actionIndex < 0
  )
    return null;
  return { runOperationId, actionIndex };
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

interface DiscoveredWorktreeProjectPipeline {
  readonly pipelineId: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly relativeFilePath: string;
  readonly checkoutRelativePath: string;
  readonly filename: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly triggerTypes?: PipelineTriggerType[];
  readonly stepCount?: number;
  readonly scopes?: PipelineExecutionScope[];
  readonly content: Record<string, unknown>;
  readonly document: string;
  readonly remote?: CorePipelineWorktreeShareLink;
}

async function discoverWorktreeProjectPipelines(
  checkoutRoot: FilesystemRoot,
  dataRoot: string,
  platform: StorageHostPlatform,
  canopyJson: Pick<CanopyJsonSourcePort, 'candidates'> | undefined,
  attachShareLinks: boolean,
  signal: AbortSignal,
): Promise<{
  files: DiscoveredWorktreeProjectPipeline[];
  truncated: boolean;
}> {
  const validated = await validateProjectCheckoutRoot(
    checkoutRoot.absolutePath,
    dataRoot,
  );
  if (!validated.valid) {
    return { files: [], truncated: true };
  }
  const { realCheckoutRoot } = validated;
  const resolvedCheckout = path.resolve(checkoutRoot.absolutePath);
  const projectPipelinesDirCandidates = (root: string): string[] =>
    projectPipelinesDirs(root, canopyJson);
  const discoveryHost: ProjectPipelineDiscoveryHost = {
    projectPipelinesDirCandidates,
    defaultShell: () => (platform === 'win32' ? 'powershell' : 'bash'),
  };

  const capturedByFilePath = new Map<
    string,
    { readonly content: Record<string, unknown>; readonly raw: string }
  >();
  let scanned;
  try {
    scanned = await discoverSharedProjectPipelineFiles(
      discoveryHost,
      resolvedCheckout,
      UNATTENDED_PROJECT_DISCOVERY_LIMITS,
      'full',
      (info, pipeline, _serializedBytes, rawDocument) => {
        if (info.filePath) {
          capturedByFilePath.set(info.filePath, {
            content: toPlainRecord(pipeline),
            raw: rawDocument,
          });
        }
      },
      {
        excludedDescendantRoots: checkoutRoot.excludedDescendantRoots,
        signal,
      },
    );
  } catch (error) {
    // An aborted read ends here instead of reading on as a partial catalog.
    signal.throwIfAborted();
    process.emitWarning(
      `Project workflow discovery failed; the worktree list is partial: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { code: 'PIPELINE_DISCOVERY_FAILED' },
    );
    return { files: [], truncated: true };
  }

  let pipelines: PipelineInfo[] = scanned.pipelines;
  if (attachShareLinks && pipelines.length > 0) {
    pipelines = attachProjectPipelineShareLinksReadOnly(
      {
        dataRoot,
        projectPipelinesDirCandidates,
        flushDirectorySync,
        platform,
      },
      pipelines,
      resolvedCheckout,
      scanned.existingFilePaths,
      realCheckoutRoot,
    );
  }

  const discovered: DiscoveredWorktreeProjectPipeline[] = [];
  const seenIds = new Set<string>();
  // A parsed definition this projection cannot carry is a partial list, not
  // a silent omission.
  let truncated = scanned.truncated;
  for (const info of pipelines) {
    if (seenIds.has(info.id)) continue;
    const captured = info.filePath
      ? capturedByFilePath.get(info.filePath)
      : undefined;
    if (!info.filePath || !captured) {
      truncated = true;
      continue;
    }
    const checkoutRel = path
      .relative(resolvedCheckout, info.filePath)
      .split(path.sep)
      .join('/');
    const rel = info.filename.split(path.sep).join('/');
    if (!isPortableRelativePath(rel) || !isPortableRelativePath(checkoutRel)) {
      truncated = true;
      continue;
    }
    seenIds.add(info.id);
    const remote = projectBoundedShareLink(info.remote);
    discovered.push({
      pipelineId: info.id,
      name: info.name,
      description: info.description,
      icon: info.icon,
      relativeFilePath: rel,
      checkoutRelativePath: checkoutRel,
      filename: rel,
      createdAt: info.createdAt,
      updatedAt: info.updatedAt,
      ...(info.triggerTypes ? { triggerTypes: info.triggerTypes } : {}),
      ...(info.stepCount !== undefined ? { stepCount: info.stepCount } : {}),
      ...(info.scopes ? { scopes: info.scopes } : {}),
      content: captured.content,
      document: captured.raw,
      ...(remote ? { remote } : {}),
    });
  }

  if (truncated) {
    process.emitWarning(
      `Project workflow discovery was partial; additional workflows may be omitted.`,
      { code: 'PIPELINE_DISCOVERY_TRUNCATED' },
    );
  }
  return { files: discovered, truncated };
}

async function readAutomationOwnedPipelineIds(
  automationsPath: string,
  localMetadataRaw: LocalMetadataFile,
): Promise<ReadonlySet<string>> {
  const raw = await readJsonFileOrNull(automationsPath);
  if (!isRecord(raw) || !Array.isArray(raw.activities)) {
    return new Set();
  }
  const owned = new Set<string>();
  for (const activity of raw.activities) {
    if (!isRecord(activity) || typeof activity.id !== 'string') continue;
    const action = activity.action;
    if (
      !isRecord(action) ||
      action.type !== 'worktree_pipeline' ||
      action.pipelineSource !== 'user' ||
      typeof action.pipelineId !== 'string' ||
      action.pipelineId.length === 0
    ) {
      continue;
    }
    const metadata = readUserPipelineMetadataRecord(
      localMetadataRaw,
      action.pipelineId,
    );
    if (metadata?.ownerAutomationId === activity.id) {
      owned.add(action.pipelineId);
    }
  }
  return owned;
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
  // A failure text main's watcher stored can carry provider text or host
  // paths: only a fixed message crosses the daemon boundary (CAN-9910).
  const snapshot = CorePipelineAdvisorSnapshotSchema.parse(
    withPublicAdvisorError(stored),
  );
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
  ): Promise<FilesystemRoot | null> => {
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
        const workspace = catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID);
        const nonAttachment = catalog.roots.filter(
          (root) => root.kind !== 'attachments',
        );
        const root =
          nonAttachment.find((entry) => entry.kind === 'workspace-root') ??
          (workspace?.kind === 'standalone' ? workspace : undefined) ??
          (nonAttachment.length === 1 ? nonAttachment[0] : undefined);
        if (root) {
          return root;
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
        if (!entry) continue;
        if (options.queuedPipelineWaiting) {
          const ledger = queuedLedgerKey(parsed);
          const waiting =
            ledger !== null &&
            (await options
              .queuedPipelineWaiting({ queueId, ...ledger })
              .catch(() => false));
          if (!waiting) continue;
        }
        entries.push(entry);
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

    async listWorktreeExecutions({ projectId, worktreeId, limit }, context) {
      context.signal.throwIfAborted();
      const summaries = await listExecutionSummaries(executionsDir, {
        signal: context.signal,
      });
      context.signal.throwIfAborted();
      const filtered = summaries.filter(
        (summary) =>
          summary.project_id === projectId &&
          summary.worktree_id === worktreeId,
      );
      const effectiveLimit = Math.min(
        limit ?? CORE_PIPELINE_WORKTREE_EXECUTION_LIST_DEFAULT_LIMIT,
        CORE_PIPELINE_WORKTREE_EXECUTION_LIST_MAX_LIMIT,
      );
      const selected = filtered.slice(0, effectiveLimit);
      // Each load starts only while the request is live, so an aborted list
      // that was already answered as cancelled reads no more state files.
      const loaded = await Promise.all(
        selected.map(async (summary) => {
          context.signal.throwIfAborted();
          return loadExecutionState(summary.id, executionsDir).catch(
            () => null,
          );
        }),
      );
      context.signal.throwIfAborted();
      const executions: CorePipelineExecutionState[] = [];
      for (const state of loaded) {
        if (
          !state ||
          state.project_id !== projectId ||
          state.worktree_id !== worktreeId
        ) {
          continue;
        }
        const parsed = CorePipelineExecutionStateSchema.safeParse(state);
        if (parsed.success) {
          executions.push(parsed.data);
        }
      }
      return {
        executions,
        totalMatches: filtered.length,
        truncated: filtered.length > effectiveLimit,
      };
    },

    async getWorktreeExecution(
      { projectId, worktreeId, executionId },
      context,
    ) {
      context.signal.throwIfAborted();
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
        return {
          worktreeId: null,
          pipelines: [],
          complete: Boolean(options.resolveScope),
        };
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
        if (!registered) {
          return { worktreeId: null, pipelines: [], complete: true };
        }
      }
      const projectItems: CorePipelineWorktreeListItem[] = [];
      const localOnlyProjectPipelines: CorePipelineWorktreeLocalOnlyProject[] =
        [];
      const allProjectIds = new Set<string>();
      const effectivePlatform =
        options.platform === undefined
          ? hostOperatingSystem()
          : options.platform;
      let projectDiscoveryComplete = false;
      // With a scope resolver the daemon decides this worktree's checkout: a
      // registered worktree without roots here has no scan main may redo.
      let projectDiscoveryPartial =
        Boolean(options.resolveScope) && !checkoutRoot;

      if (checkoutRoot) {
        const discovery = await discoverWorktreeProjectPipelines(
          checkoutRoot,
          options.dataRoot,
          effectivePlatform,
          options.canopyJson,
          true,
          context.signal,
        );
        projectDiscoveryComplete =
          Boolean(options.resolveScope) && !discovery.truncated;
        // The daemon owned this checkout's scan: a partial or refused one is
        // reported, never left for the caller to rescan without its checks.
        projectDiscoveryPartial = discovery.truncated;
        for (const file of discovery.files) {
          allProjectIds.add(file.pipelineId);
          if (hasOnlyLocalPipelineTriggers(file.triggerTypes)) {
            localOnlyProjectPipelines.push({
              pipelineId: file.pipelineId,
              checkoutRelativePath: file.checkoutRelativePath,
            });
            continue;
          }
          projectItems.push({
            pipelineId: file.pipelineId,
            name: file.name,
            description: file.description,
            icon: file.icon,
            filename: file.filename,
            source: 'project',
            readonly: true,
            createdAt: file.createdAt,
            updatedAt: file.updatedAt,
            ...(file.triggerTypes ? { triggerTypes: file.triggerTypes } : {}),
            ...(file.stepCount !== undefined
              ? { stepCount: file.stepCount }
              : {}),
            ...(file.scopes ? { scopes: file.scopes } : {}),
            relativeFilePath: file.relativeFilePath,
            checkoutRelativePath: file.checkoutRelativePath,
            ...(file.remote ? { remote: file.remote } : {}),
            content: file.content,
            document: file.document,
          });
        }
      }

      const storedItems: CorePipelineWorktreeListItem[] = [];
      const shadowedStoredItems: CorePipelineWorktreeListItem[] = [];
      const seenStoredIds = new Set<string>();
      let automationOwnedIds: ReadonlySet<string> = new Set();
      try {
        automationOwnedIds = await readAutomationOwnedPipelineIds(
          automationsPath,
          localMetadata.read(),
        );
      } catch {
        // Fail soft on corrupt local metadata so the worktree list still loads.
      }
      const store = getDefinitionStore();
      const storedList = store.listStoredPipelines();
      if (storedList.success && storedList.data) {
        for (const info of storedList.data) {
          context.signal.throwIfAborted();
          if (seenStoredIds.has(info.id)) continue;
          if (
            info.source !== 'bundled' &&
            info.source !== 'project' &&
            info.source !== 'user'
          ) {
            continue;
          }
          const doc = store.getStoredPipelineText(info.id);
          if (!doc.success || !doc.data) continue;
          try {
            const parsed = parseWorktreePipelineDocument(doc.data);
            if (
              measureSerializedBytes(
                parsed.content,
                STORED_PIPELINE_MAX_SERIALIZED_BYTES,
              ).exceeded
            ) {
              continue;
            }
            const effectiveTriggers = info.triggerTypes ?? parsed.triggerTypes;
            if (hasOnlyLocalPipelineTriggers(effectiveTriggers)) continue;
            seenStoredIds.add(info.id);
            const remote = projectBoundedShareLink(info.remote);
            const item: CorePipelineWorktreeListItem = {
              pipelineId: info.id,
              // Keep authoritative index metadata separate from the document
              // so desktop main's rereadMatchesDiscovery can detect drift.
              name: info.name,
              description: info.description,
              icon: info.icon,
              filename: info.filename,
              source: info.source,
              readonly: info.readonly,
              createdAt: info.createdAt,
              updatedAt: info.updatedAt,
              ...(info.triggerTypes
                ? { triggerTypes: [...info.triggerTypes] }
                : { triggerTypes: [...parsed.triggerTypes] }),
              ...(info.stepCount !== undefined
                ? { stepCount: info.stepCount }
                : {}),
              ...(info.scopes ? { scopes: info.scopes } : {}),
              ...(remote ? { remote } : {}),
              ...(info.source === 'user' && automationOwnedIds.has(info.id)
                ? { ownedByAutomation: true }
                : {}),
              content: toPlainRecord(parsed.content),
              document: doc.data,
            };
            if (allProjectIds.has(info.id)) {
              shadowedStoredItems.push(item);
            } else {
              storedItems.push(item);
            }
          } catch {
            // Skip malformed stored files cleanly.
          }
        }
      }

      // Stored definitions first, then project definitions (project shadows stored).
      return {
        worktreeId: resolvedWorktreeId,
        pipelines: [...storedItems, ...projectItems],
        complete: projectDiscoveryComplete,
        ...(projectDiscoveryPartial ? { projectDiscoveryPartial: true } : {}),
        ...(shadowedStoredItems.length > 0
          ? { shadowedStoredPipelines: shadowedStoredItems }
          : {}),
        ...(localOnlyProjectPipelines.length > 0
          ? { localOnlyProjectPipelines }
          : {}),
      };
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
      const effectivePlatform =
        options.platform === undefined
          ? hostOperatingSystem()
          : options.platform;
      if (checkoutRoot && pipelineId.startsWith(PROJECT_PIPELINE_ID_PREFIX)) {
        const { files: projectFiles, truncated: projectDiscoveryPartial } =
          await discoverWorktreeProjectPipelines(
            checkoutRoot,
            options.dataRoot,
            effectivePlatform,
            options.canopyJson,
            false,
            context.signal,
          );
        const match = projectFiles.find(
          (file) => file.pipelineId === pipelineId,
        );
        if (match) {
          if (hasOnlyLocalPipelineTriggers(match.triggerTypes)) {
            throw corePipelineWorktreeDefinitionNotFoundError();
          }
          return {
            worktreeId: resolvedWorktreeId,
            pipelineId: match.pipelineId,
            source: 'project',
            content: match.content,
            document: match.document,
          };
        }
        if (projectDiscoveryPartial) {
          // The definition may exist past what the scan could read: report
          // the partial scan instead of not-found or a stored shadow.
          throw corePipelineExecutionSourceUnavailableError(
            'Project workflow discovery was partial for this worktree.',
          );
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
