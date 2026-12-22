import { createHash } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises';
import {
  basename,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ConfinedWindowReader } from '@canopy/core-runtime/node/bounded-file-reader';
import type { RecordedActivityFileDiffHost } from '@canopy/core-runtime/node/git';
import type { FilesystemScopeResolver } from '@canopy/core-runtime/node';
import {
  HookInvocationStore,
  type HookInvocationDescriptor,
} from '@canopy/core-runtime/node/initiated-work';
import { createDaemonHookSourceHost } from '@canopy/core-runtime/node/initiated-work/daemon-hook-sources';
import {
  resolveLayeredHookSources,
  type HookSourceMap,
} from '@canopy/core-runtime/node/initiated-work/hook-sources';
import {
  parseWorktreePipelineDocument,
  projectWorktreePipelineDocument,
} from '@canopy/core-runtime/node/pipeline';
import { createPlanEngine } from '@canopy/core-runtime/node/plans';
import { isCoworkProject } from '@canopy/core-runtime/node/plans/daemon-detected-plans';
import { createDaemonTrackedPlansPathResolver } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import {
  resolveProjectScriptMap,
  resolveWorkspaceRepoScriptMap,
  resolveWorkspaceRootScriptMap,
  type ConductorScripts,
  type ResolvedScriptMap,
  type ScriptSourceMap,
} from '@canopy/core-runtime/node/script/definitions';
import {
  ScriptRunLogStore,
  scriptRunFileStem,
  toWorkerScriptExecution,
} from '@canopy/core-runtime/node/script/execution';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutName,
  worktreeIdForSavedReference,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type {
  HookAction,
  WorkspaceConfigFile,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  createCoreWorktreeActivityModule,
  type CoreWorktreeActivityHost,
} from '@canopy/core-runtime/node/worktree/daemon-worktree-activity';
import {
  readActivityOutputTail,
  resolveActivityOutputPath,
} from '@canopy/core-runtime/node/worktree/activity-full-output';
import {
  readActivityWorkflowAgentTranscript,
  readActivityWorkflowRun,
  type ActivityWorkflowReadOptions,
} from '@canopy/core-runtime/node/worktree/activity-workflow-run';
import { readWorktreeSummaryFileFromDataRoot } from '@canopy/core-runtime/node/worktree/summary-read';
import { readablePlans } from '@canopy/core-runtime/plans';
import {
  CanopyJsonValueSchema,
  isHookKeyPaused,
  WorkerPipelineSurvivalAssessmentSchema,
  type CanopyJsonValue,
  type CorePipelineExecutionState,
  type CoreWorktreeActivityEntity,
  type CoreWorktreeActivityEntityType,
} from '@canopy/protocol/canopy-core';
import {
  HOOK_TRIGGER_DISPLAY_LABELS,
  isHookTriggerName,
} from '@canopy/protocol/hook-triggers';
import { hasOnlyLocalPipelineTriggers } from '@canopy/protocol/pipelines';
import {
  isScriptDefinition,
  normalizeScriptDefinition,
} from '@canopy/protocol/scripts';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import { worktreeScopedParentLocalId } from '@canopy/protocol/remote-control/shell';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import {
  createDaemonPipelineExecutionReadHost,
  type DaemonPipelineExecutionReadsOptions,
} from './pipeline-execution-reads';

/**
 * Composes `core.worktree.activityEntities.list` over the daemon's canonical
 * data root (CAN-9912). Reads tracked plans, script definitions and run log
 * tails, hook definitions/PR availability/invocation tails, local workflow
 * definitions and execution runs, and persisted worktree summaries without
 * writing to disk or starting background work.
 */

export interface DaemonWorktreeActivityOptions {
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly resolveScope?: FilesystemScopeResolver;
  readonly workspaceReads?: CoreWorkspaceReadsLoader;
  readonly repoRoot?: (sourceRepoPath: string) => Promise<string>;
  /** Worker-side file diff host from `createRecordedWorkerGitHosts` (bundled only). */
  readonly activityFileDiff?: RecordedActivityFileDiffHost;
  /** Daemon startup environment (for `HOME`/`USERPROFILE` and `CLAUDE_CONFIG_DIR`). */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly os: PlatformOperatingSystem;
  readonly windowsFs?: () => ConfinedWindowReader;
}

const PROJECT_REPO_STORAGE_KEY = 'project-root';
const MANUAL_RUN_REQUIRES_ACTIVE_PR = 'Manual run requires an active PR';
const PIPELINE_RUN_LIMIT = 20;
const RUN_TAIL_MAX_BYTES = 8 * 1024;
const STEP_TAIL_MAX_BYTES = 2 * 1024;
const STEP_TAIL_READ_BYTES = STEP_TAIL_MAX_BYTES * 2 + 4;
const STEP_TAIL_READ_CONCURRENCY = 8;
const PIPELINE_REVISION_MAX_BYTES = 1024 * 1024;
const REMOTE_CONTROL_PAUSE_REQUESTS_MAX_BYTES = 64 * 1024;
const MAX_PR_SNAPSHOT_BYTES = 1024 * 1024;
const MAX_PROJECT_PIPELINE_FILES = 200;
const MAX_PROJECT_PIPELINE_FILE_BYTES = 1024 * 1024;
const PROJECT_PIPELINE_ID_PREFIX = 'project--';

interface AsyncLimit {
  run<T>(operation: () => Promise<T>): Promise<T>;
}

function createAsyncLimit(maxConcurrency: number): AsyncLimit {
  let active = 0;
  const waiting: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    if (active < maxConcurrency) {
      active += 1;
      return;
    }
    await new Promise<void>((resolveWaiting) => {
      waiting.push((): void => {
        active += 1;
        resolveWaiting();
      });
    });
  };

  const release = (): void => {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
  };

  return {
    run: async <T>(operation: () => Promise<T>): Promise<T> => {
      await acquire();
      try {
        return await operation();
      } finally {
        release();
      }
    },
  };
}

const stepTailReadLimit = createAsyncLimit(STEP_TAIL_READ_CONCURRENCY);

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

const READ_ONLY_FILES = {
  writeFileAtomically: (): Promise<void> =>
    Promise.reject(new Error('Worktree activity reader is read-only.')),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripUndefined(value: unknown): unknown {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : stripUndefined(item),
    );
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (
        entry !== undefined &&
        !(typeof entry === 'number' && !Number.isFinite(entry))
      ) {
        out[key] = stripUndefined(entry);
      }
    }
    return out;
  }
  return value;
}

function toJsonPayload(value: unknown): CanopyJsonValue {
  return CanopyJsonValueSchema.parse(stripUndefined(value));
}

function makeEntity(
  entityType: CoreWorktreeActivityEntityType,
  localId: string,
  parentLocalId: string,
  payload: unknown,
): CoreWorktreeActivityEntity {
  return {
    entityType,
    localId,
    parentLocalId,
    payload: toJsonPayload(payload),
  };
}

function trimUtf8Tail(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= maxBytes) return value;
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return bytes.subarray(start).toString('utf8');
}

function titleCaseIdentifier(name: string): string {
  return name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function scriptDisplayName(scriptName: string): string {
  if (scriptName === 'setup') return 'Setup';
  if (scriptName === 'launch') return 'Launch';
  if (scriptName === 'teardown') return 'Teardown';
  return titleCaseIdentifier(scriptName);
}

function classifyScriptLifecycle(
  scriptName: string,
): 'before' | 'setup' | 'after' | 'teardown' | null {
  if (scriptName === 'setup') return 'setup';
  if (
    scriptName === 'teardown' ||
    scriptName === 'before-teardown' ||
    scriptName === 'after-teardown'
  ) {
    return 'teardown';
  }
  if (scriptName.startsWith('before-')) return 'before';
  if (scriptName.startsWith('after-')) return 'after';
  return null;
}

function createScriptKey(
  target: 'project' | 'workspace-root' | 'workspace-repo',
  scriptName: string,
  repoId?: string,
): string {
  if (target === 'workspace-root') return `workspace-root:${scriptName}`;
  if (target === 'workspace-repo' && repoId) {
    return `workspace-repo:${repoId}:${scriptName}`;
  }
  return `project:${scriptName}`;
}

function createHookKey(
  target: 'project' | 'workspace-root' | 'workspace-repo',
  triggerName: string,
  repoId?: string,
): string {
  if (target === 'workspace-repo' && repoId) {
    return `workspace-repo:${repoId}:${triggerName}`;
  }
  return `${target}:${triggerName}`;
}

function hookTriggerDisplayName(triggerName: string): string {
  return isHookTriggerName(triggerName)
    ? HOOK_TRIGGER_DISPLAY_LABELS[triggerName]
    : triggerName;
}

async function readConductorScripts(
  dirPath: string,
): Promise<ConductorScripts | null> {
  try {
    const raw = await readFile(join(dirPath, 'conductor.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.scripts)) return null;
    const out: ConductorScripts = {};
    if (typeof parsed.scripts.setup === 'string') {
      out.setup = parsed.scripts.setup;
    }
    if (typeof parsed.scripts.run === 'string') {
      out.launch = parsed.scripts.run;
    }
    if (typeof parsed.scripts.archive === 'string') {
      out.teardown = parsed.scripts.archive;
    }
    return out;
  } catch {
    return null;
  }
}

function pipelineDocumentRevision(document: string): string | undefined {
  const bytes = Buffer.from(document, 'utf8');
  if (bytes.byteLength > PIPELINE_REVISION_MAX_BYTES) return undefined;
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

function mapRunStatus(status: string): string {
  return status === 'failure' ? 'failed' : status;
}

function readStringField(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumberField(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readRecordField(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = record?.[key];
  return isRecord(value) ? value : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function stepBillingRouteFromOutputs(
  outputs: Record<string, unknown> | undefined,
): 'ai_credits' | 'model_gateway' | 'account_proxy' | undefined {
  if (!outputs) return undefined;
  if (outputs['canopy_model_gateway_routed'] === 'true') return 'model_gateway';
  if (outputs['canopy_account_proxy_routed'] === 'true') return 'account_proxy';
  if (outputs['canopy_ai_credits_routed'] === 'true') return 'ai_credits';
  return undefined;
}

function executionOwnerKindOf(
  executionContext: string | undefined,
): 'personal' | 'organization' {
  return executionContext === undefined || executionContext === 'personal'
    ? 'personal'
    : 'organization';
}

function currentAttempt(job: Record<string, unknown> | undefined): number {
  const retryCount = readNumberField(job, 'retry_count') ?? 0;
  const retryHistory = job?.retry_history;
  const historyLen = Array.isArray(retryHistory) ? retryHistory.length : 0;
  return Math.max(retryCount, historyLen);
}

function currentIteration(job: Record<string, unknown> | undefined): number {
  return Math.max(1, readNumberField(job, 'iteration_count') ?? 1);
}

function currentRecovery(step: Record<string, unknown> | undefined): number {
  return readNumberField(step, 'recovery_count') ?? 0;
}

function shouldHydrateMatrixStep(step: Record<string, unknown>): boolean {
  const status = readStringField(step, 'status');
  return status === 'running' || status === 'paused' || status === 'failure';
}

function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidatePath));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function sanitizeStepLogSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_');
}

function stepLogFilePath(
  executionsDir: string,
  executionId: string,
  jobId: string,
  stepId: string,
  attempt = 0,
  iteration = 1,
  recovery = 0,
  childId?: string,
): string {
  const attemptSuffix = attempt > 0 ? `--attempt${attempt}` : '';
  const iterationSuffix = iteration > 1 ? `--iter${iteration}` : '';
  const recoverySuffix = recovery > 0 ? `--recovery${recovery}` : '';
  const childSegment = childId ? `--${sanitizeStepLogSegment(childId)}` : '';
  return join(
    executionsDir,
    executionId,
    'logs',
    `${sanitizeStepLogSegment(jobId)}${childSegment}--${sanitizeStepLogSegment(stepId)}${attemptSuffix}${iterationSuffix}${recoverySuffix}.log`,
  );
}

async function readStepOutputTail(
  executionsDir: string,
  executionId: string,
  jobId: string,
  stepId: string,
  job: Record<string, unknown>,
  step: Record<string, unknown>,
  childId?: string,
): Promise<string | undefined> {
  const explicitLogPath = readStringField(step, 'log_file');
  if (explicitLogPath !== undefined && !isAbsolute(explicitLogPath)) {
    return undefined;
  }
  const logPath =
    explicitLogPath ??
    stepLogFilePath(
      executionsDir,
      executionId,
      jobId,
      stepId,
      currentAttempt(job),
      currentIteration(job),
      currentRecovery(step),
      childId,
    );
  const resolvedPath = resolve(logPath);
  if (!isInsideDir(executionsDir, resolvedPath)) return undefined;

  return stepTailReadLimit.run(async (): Promise<string | undefined> => {
    let realExecutionsDir: string;
    let realLogPath: string;
    try {
      [realExecutionsDir, realLogPath] = await Promise.all([
        realpath(executionsDir),
        realpath(resolvedPath),
      ]);
    } catch {
      return undefined;
    }
    if (!isInsideDir(realExecutionsDir, realLogPath)) return undefined;

    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fileHandle = await open(
        realLogPath,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      );
      const stats = await fileHandle.stat();
      if (!stats.isFile() || stats.size <= 0) return undefined;
      const readLength = Math.min(stats.size, STEP_TAIL_READ_BYTES);
      const start = stats.size - readLength;
      const bytes = Buffer.allocUnsafe(readLength);
      let bytesRead = 0;
      while (bytesRead < readLength) {
        const result = await fileHandle.read(
          bytes,
          bytesRead,
          readLength - bytesRead,
          start + bytesRead,
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead === 0) return undefined;
      const raw = bytes.subarray(0, bytesRead).toString('utf8');
      return trimUtf8Tail(raw.replace(/\r\n/g, '\n'), STEP_TAIL_MAX_BYTES);
    } catch {
      return undefined;
    } finally {
      await fileHandle?.close().catch(() => undefined);
    }
  });
}

function hasChatFollowUpReference(
  state: CorePipelineExecutionState,
  kind: 'plan' | 'report',
): boolean {
  if (kind === 'plan') {
    const eventData = readRecordField(state, 'event_data');
    const planReady = readRecordField(eventData, 'plan_ready');
    const taskReady = readRecordField(eventData, 'task_ready');
    const planPath =
      readStringField(planReady, 'plan_path') ??
      readStringField(taskReady, 'plan_path');
    return typeof planPath === 'string' && planPath.length > 0;
  }
  const reportOutputs = readRecordField(state, 'report_outputs');
  const reportPath =
    readStringField(reportOutputs, 'report_file') ??
    readStringField(reportOutputs, 'report_json_file');
  return typeof reportPath === 'string' && reportPath.length > 0;
}

function projectPipelinesCandidatePaths(
  dirPath: string,
  canopyJson: CanopyJsonSourcePort,
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const candidate of canopyJson.candidates(dirPath)) {
    const base = basename(candidate, '.json');
    if (!base) continue;
    const dir = join(dirPath, `.${base}`, 'pipelines');
    if (!seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  return dirs.length > 0 ? dirs : [join(dirPath, '.canopy', 'pipelines')];
}

interface DiscoveredProjectWorkflow {
  readonly pipelineId: string;
  readonly name: string;
  readonly description: string;
  readonly filename: string;
  readonly source: 'project';
  readonly createdAt: string;
  readonly document: string;
}

async function discoverProjectWorkflows(
  checkoutDir: string,
  canopyJson: CanopyJsonSourcePort,
): Promise<DiscoveredProjectWorkflow[]> {
  let realCheckoutDir: string;
  try {
    realCheckoutDir = await realpath(checkoutDir);
  } catch {
    return [];
  }
  const discovered: DiscoveredProjectWorkflow[] = [];
  const seenIds = new Set<string>();
  const dirs = projectPipelinesCandidatePaths(checkoutDir, canopyJson);

  for (const rootDir of dirs) {
    let realRoot: string;
    try {
      realRoot = await realpath(rootDir);
      if (!isInsideDir(realCheckoutDir, realRoot)) continue;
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
        const fullPath = join(dir, entry.name);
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
        const ext = extname(entry.name).toLowerCase();
        if (ext !== '.yml' && ext !== '.yaml') continue;
        if (entryStat.size > MAX_PROJECT_PIPELINE_FILE_BYTES) continue;
        let realFile: string;
        try {
          realFile = await realpath(fullPath);
        } catch {
          continue;
        }
        if (!isInsideDir(realRoot, realFile)) continue;
        const rel = relative(realRoot, realFile).split(sep).join('/');
        const pipelineId = `${PROJECT_PIPELINE_ID_PREFIX}${rel}`;
        if (seenIds.has(pipelineId)) continue;
        let document: string;
        let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          fileHandle = await open(
            realFile,
            fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
          );
          const info = await fileHandle.stat();
          if (!info.isFile() || info.size > MAX_PROJECT_PIPELINE_FILE_BYTES) {
            continue;
          }
          document = await fileHandle.readFile({ encoding: 'utf8' });
        } catch {
          continue;
        } finally {
          await fileHandle?.close().catch(() => undefined);
        }
        try {
          const parsed = parseWorktreePipelineDocument(document);
          if (hasOnlyLocalPipelineTriggers(parsed.triggerTypes)) continue;
          seenIds.add(pipelineId);
          const createdAt =
            entryStat.birthtimeMs > 0
              ? entryStat.birthtime.toISOString()
              : entryStat.mtime.toISOString();
          discovered.push({
            pipelineId,
            name: parsed.content.name,
            description: parsed.content.description ?? '',
            filename: rel,
            source: 'project',
            createdAt,
            document,
          });
        } catch {
          // Skip malformed project workflow files cleanly.
        }
      }
    };
    await walk(realRoot);
  }
  return discovered;
}

interface WorkspaceDescriptor {
  readonly type: 'single-repo' | 'multi-repo';
  readonly config: WorkspaceConfigFile;
  readonly document: Record<string, unknown>;
  readonly checkoutRoot: string;
}

interface ScriptSummaryRow {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly scriptId: string;
  readonly scriptKey: string;
  readonly scriptName: string;
  readonly name: string;
  readonly target: 'project' | 'workspace-root' | 'workspace-repo';
  readonly repoId?: string;
  readonly repoName?: string;
  readonly command: string;
  readonly source: string;
  readonly lifecycle: 'before' | 'setup' | 'after' | 'teardown' | null;
}

function normalizeScriptSourceMap(
  record: Record<string, unknown> | undefined,
): ScriptSourceMap | undefined {
  if (!record) return undefined;
  const rawScripts = isRecord(record.scripts) ? record.scripts : undefined;
  const out: Record<string, ScriptSourceMap[string]> = {};
  if (rawScripts) {
    for (const [key, value] of Object.entries(rawScripts)) {
      if (value === null || typeof value === 'string') {
        out[key] = value;
        continue;
      }
      if (isScriptDefinition(value)) {
        const normalized = normalizeScriptDefinition(value);
        if (normalized) {
          out[key] = normalized;
        }
      }
    }
  }
  if (typeof record.setupScript === 'string' && out.setup === undefined) {
    out.setup = record.setupScript;
  }
  if (typeof record.launchScript === 'string' && out.launch === undefined) {
    out.launch = record.launchScript;
  }
  if (typeof record.teardownScript === 'string' && out.teardown === undefined) {
    out.teardown = record.teardownScript;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function toScriptRows(
  workspaceId: string,
  worktreeId: string,
  scripts: ResolvedScriptMap,
  target: 'project' | 'workspace-root' | 'workspace-repo',
  source: string,
  repo?: { readonly id: string; readonly name: string },
): ScriptSummaryRow[] {
  return Object.entries(scripts).flatMap(([name, field]) => {
    const command = field.value;
    if (!command) return [];
    const scriptKey = createScriptKey(target, name, repo?.id);
    const display = scriptDisplayName(name);
    const label =
      target === 'project'
        ? display
        : target === 'workspace-root'
          ? `${WORKSPACE_ROOT_REPO_NAME} — ${display}`
          : `${repo?.name ?? repo?.id ?? ''} — ${display}`;
    return [
      {
        workspaceLocalId: workspaceId,
        worktreeLocalId: worktreeId,
        scriptId: scriptKey,
        scriptKey,
        scriptName: name,
        name: label,
        target,
        ...(repo ? { repoId: repo.id, repoName: repo.name } : {}),
        command,
        source,
        lifecycle: classifyScriptLifecycle(name),
      },
    ];
  });
}

export function createDaemonWorktreeActivityHost(
  options: DaemonWorktreeActivityOptions,
): CoreWorktreeActivityHost {
  const { dataRoot, canopyJson, normalizer } = options;
  const workspacesRoot = join(dataRoot, 'workspaces');
  const executionsDir = join(dataRoot, 'pipeline-executions');

  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(() => undefined);
  const manifestReader = readers.manifest();
  const worktreesReader = readers.worktrees((row) => row);

  const planEngine = createPlanEngine({
    statePath: createDaemonTrackedPlansPathResolver(dataRoot),
  });

  const hookSourceHost = createDaemonHookSourceHost({
    dataRoot,
    canopyJson,
    normalizer,
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
  });

  const hookInvocationStore = new HookInvocationStore<
    HookInvocationDescriptor & {
      readonly triggerName?: string;
      readonly target?: string;
      readonly repoId?: string;
      readonly repoName?: string;
    }
  >({
    invocationsDir: (workspaceId, worktreeId): string =>
      join(
        workspacesRoot,
        workspaceId,
        'worktree-data',
        worktreeStorageKey(workspaceId, worktreeId),
        'hook-invocations',
      ),
    files: READ_ONLY_FILES,
  });

  const scriptRunLogStore = new ScriptRunLogStore({
    paths: {
      runDir: (workspaceId, worktreeId): string =>
        join(
          workspacesRoot,
          workspaceId,
          'script-runs',
          worktreeStorageKey(workspaceId, worktreeId),
        ),
      fileStem: scriptRunFileStem,
    },
    files: READ_ONLY_FILES,
  });

  const pipelineReadOptions: DaemonPipelineExecutionReadsOptions = {
    dataRoot,
    canopyJson: {
      ...canopyJson,
      candidates: (dirPath): string[] =>
        projectPipelinesCandidatePaths(dirPath, canopyJson),
    },
    ...(options.resolveScope ? { resolveScope: options.resolveScope } : {}),
    ...(options.workspaceReads
      ? { workspaceReads: options.workspaceReads }
      : {}),
  };
  const pipelineReadHost =
    createDaemonPipelineExecutionReadHost(pipelineReadOptions);

  async function readWorkspaceDescriptor(
    workspaceId: string,
  ): Promise<WorkspaceDescriptor | null> {
    const indexRead = await indexReader.read();
    const candidates = indexRead.entries
      .filter((entry) => entry.id === workspaceId)
      .sort((left, right) => left.order - right.order);
    const entry = candidates[0];
    if (!entry || entry.type === 'cowork') return null;
    const manifestRead = await manifestReader.read(workspaceId);
    if (manifestRead.authority !== 'ok') return null;
    const config = normalizer.normalizeWorkspaceConfig(manifestRead).config;
    return {
      type: entry.type,
      config,
      document: manifestRead.document,
      checkoutRoot: worktreeCheckoutRootOfManifest(manifestRead.document),
    };
  }

  function worktreeCheckoutDir(
    descriptor: WorkspaceDescriptor,
    workspaceId: string,
    worktreeId: string,
  ): string {
    return join(
      workspacesRoot,
      workspaceId,
      descriptor.checkoutRoot,
      worktreeCheckoutName(workspaceId, worktreeId),
    );
  }

  async function readCanopyJsonScripts(
    dirPath: string,
  ): Promise<Awaited<ReturnType<CanopyJsonSourcePort['read']>>> {
    return canopyJson.read(dirPath);
  }

  async function listPlanEntities(
    workspaceId: string,
    worktreeId: string,
    parentLocalId: string,
  ): Promise<CoreWorktreeActivityEntity[]> {
    if (await isCoworkProject(dataRoot, workspaceId)) return [];
    const read = await planEngine.listWithSkipped({
      projectId: workspaceId,
      worktreeId,
    });
    const plans = readablePlans(read.plans);
    return plans.map((plan) => {
      const normalizedWorktreeId = worktreeIdForSavedReference(
        plan.projectId,
        plan.worktreeId,
      );
      const summary = {
        workspaceLocalId: plan.projectId,
        worktreeLocalId: normalizedWorktreeId,
        planId: plan.id,
        title: plan.title,
        status: plan.reviewStatus,
        source: plan.source,
        ...(plan.source === 'imported' && plan.sourceFilePath
          ? { sourceFilePath: plan.sourceFilePath }
          : {}),
        updatedAt: plan.updatedAt,
      };
      return makeEntity(
        'plan',
        plan.id,
        worktreeScopedParentLocalId(plan.projectId, normalizedWorktreeId) ||
          parentLocalId,
        summary,
      );
    });
  }

  async function listScriptEntities(
    workspaceId: string,
    worktreeId: string,
    parentLocalId: string,
    descriptor: WorkspaceDescriptor | null,
  ): Promise<CoreWorktreeActivityEntity[]> {
    if (!descriptor) return [];
    const checkoutDir = worktreeCheckoutDir(
      descriptor,
      workspaceId,
      worktreeId,
    );
    let scripts: ScriptSummaryRow[] = [];

    if (descriptor.type === 'single-repo') {
      const localScripts = normalizeScriptSourceMap(descriptor.document);
      const canopyVerdict = await readCanopyJsonScripts(checkoutDir).catch(
        () => ({ kind: 'missing' as const }),
      );
      const resolved = await resolveProjectScriptMap({
        repoScripts:
          canopyVerdict.kind === 'valid'
            ? canopyVerdict.file.scripts
            : undefined,
        localScripts,
        readConductor: () => readConductorScripts(checkoutDir),
      }).catch((): ResolvedScriptMap => ({}));
      scripts = toScriptRows(
        workspaceId,
        worktreeId,
        resolved,
        'project',
        'project',
      );
    } else {
      const rawDoc = descriptor.document;
      const rootLocalScripts = normalizeScriptSourceMap(rawDoc);
      const rootCanopy = await readCanopyJsonScripts(checkoutDir).catch(() => ({
        kind: 'missing' as const,
      }));
      const rootManifest = rootCanopy.kind === 'valid' ? rootCanopy.file : null;
      const rootResolved = await resolveWorkspaceRootScriptMap({
        workspaceManifestScripts: rootManifest?.scripts,
        localScripts: rootLocalScripts,
        readConductor: () => readConductorScripts(checkoutDir),
      }).catch((): ResolvedScriptMap => ({}));
      const rootRows = toScriptRows(
        workspaceId,
        worktreeId,
        rootResolved,
        'workspace-root',
        'workspace-root',
      );

      const reposRoot = join(checkoutDir, 'repos');
      const rawRepos: readonly unknown[] = Array.isArray(rawDoc.repos)
        ? rawDoc.repos
        : [];
      const repoRowsList = await Promise.all(
        descriptor.config.repos.map(async (repo) => {
          if (!isSafePathSegment(repo.id)) return [];
          const repoPath = join(reposRoot, repo.id);
          if (!isInsideDir(reposRoot, repoPath)) return [];
          const repoCanopy = await readCanopyJsonScripts(repoPath).catch(
            () => ({
              kind: 'missing' as const,
            }),
          );
          const rawRepoEntry = rawRepos.find(
            (candidate): candidate is Record<string, unknown> =>
              isRecord(candidate) && candidate.id === repo.id,
          );
          const localRepoScripts = rawRepoEntry
            ? normalizeScriptSourceMap(rawRepoEntry)
            : undefined;
          const manifestRepo = rootManifest
            ? canopyJson.repoEntry(rootManifest, repo.id)
            : undefined;
          const repoResolved = await resolveWorkspaceRepoScriptMap({
            repoScripts:
              repoCanopy.kind === 'valid' ? repoCanopy.file.scripts : undefined,
            workspaceManifestScripts: manifestRepo?.scripts,
            localScripts: localRepoScripts,
            readConductor: () => readConductorScripts(repoPath),
          }).catch((): ResolvedScriptMap => ({}));
          return toScriptRows(
            workspaceId,
            worktreeId,
            repoResolved,
            'workspace-repo',
            repo.name,
            { id: repo.id, name: repo.name },
          );
        }),
      );
      scripts = [...rootRows, ...repoRowsList.flat()];
    }

    const descriptorEntities = scripts.map((script) =>
      makeEntity(
        'script_descriptor',
        `${worktreeId}:${script.scriptId}`,
        parentLocalId,
        script,
      ),
    );

    const runEntities = (
      await Promise.all(
        scripts.map(async (script) => {
          const { meta, lines } = await scriptRunLogStore
            .readTail({
              projectId: workspaceId,
              worktreeId,
              scriptKey: script.scriptId,
              maxLines: 80,
            })
            .catch((): { meta: null; lines: string[] } => ({
              meta: null,
              lines: [],
            }));
          if (!meta) return null;
          const execution = toWorkerScriptExecution(meta);
          const baseStatus =
            execution.status === 'orphaned'
              ? 'running'
              : execution.status === 'lost'
                ? 'cancelled'
                : execution.status;
          const status =
            execution.status !== 'orphaned' && execution.timedOut
              ? 'timed_out'
              : baseStatus;
          return makeEntity(
            'script_run',
            execution.executionId,
            parentLocalId,
            {
              workspaceLocalId: workspaceId,
              worktreeLocalId: worktreeId,
              localId: execution.executionId,
              runId: execution.executionId,
              scriptId: script.scriptId,
              scriptKey: script.scriptKey,
              scriptName: script.scriptName,
              name: script.name,
              target: script.target,
              repoId: script.repoId,
              repoName: script.repoName,
              status,
              startedAt: execution.startedAt,
              finishedAt: execution.completedAt ?? undefined,
              outputTail: lines.join('\n'),
            },
          );
        }),
      )
    ).filter((entity): entity is CoreWorktreeActivityEntity => entity !== null);

    return [...descriptorEntities, ...runEntities];
  }

  async function hasActivePrSnapshot(
    workspaceId: string,
    worktreeId: string,
    target: 'project' | 'workspace-root' | 'workspace-repo',
    repoId?: string,
  ): Promise<boolean> {
    const repoStorageKey =
      target === 'project'
        ? PROJECT_REPO_STORAGE_KEY
        : target === 'workspace-root'
          ? WORKSPACE_ROOT_REPO_ID
          : repoId !== undefined && isSafePathSegment(repoId)
            ? repoId
            : null;
    if (!repoStorageKey) return false;
    const prRoot = join(
      workspacesRoot,
      workspaceId,
      'worktree-data',
      worktreeStorageKey(workspaceId, worktreeId),
      'github-pr',
    );
    const currentSnapshotPath = join(prRoot, repoStorageKey, 'current.json');
    if (!isInsideDir(prRoot, currentSnapshotPath)) return false;

    let realPrRoot: string;
    let realSnapshotPath: string;
    try {
      [realPrRoot, realSnapshotPath] = await Promise.all([
        realpath(prRoot),
        realpath(currentSnapshotPath),
      ]);
    } catch {
      return false;
    }
    if (!isInsideDir(realPrRoot, realSnapshotPath)) return false;

    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fileHandle = await open(
        realSnapshotPath,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      );
      const info = await fileHandle.stat();
      if (
        !info.isFile() ||
        info.size <= 0 ||
        info.size > MAX_PR_SNAPSHOT_BYTES
      ) {
        return false;
      }
      const raw = await fileHandle.readFile({ encoding: 'utf8' });
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) && parsed.version === 1;
    } catch {
      return false;
    } finally {
      await fileHandle?.close().catch(() => undefined);
    }
  }

  async function readWorktreeState(
    workspaceId: string,
    worktreeId: string,
  ): Promise<{
    readonly registered: boolean;
    readonly pausedHookKeys: ReadonlySet<string>;
  }> {
    const read = await worktreesReader.read(workspaceId);
    if (read.authority !== 'ok') {
      return { registered: false, pausedHookKeys: new Set() };
    }
    const row = read.worktrees.find(
      (candidate) => candidate.uuid === worktreeId,
    );
    if (!row) {
      return { registered: false, pausedHookKeys: new Set() };
    }
    const rawKeys = isRecord(row) ? row.pausedHookKeys : undefined;
    const pausedHookKeys = Array.isArray(rawKeys)
      ? new Set(
          rawKeys.filter((value): value is string => typeof value === 'string'),
        )
      : new Set<string>();
    return { registered: true, pausedHookKeys };
  }

  async function listHookEntities(
    workspaceId: string,
    worktreeId: string,
    parentLocalId: string,
    descriptor: WorkspaceDescriptor | null,
    pausedHookKeys: ReadonlySet<string>,
  ): Promise<CoreWorktreeActivityEntity[]> {
    const descriptorEntities: CoreWorktreeActivityEntity[] = [];

    if (descriptor) {
      const rawRows: Array<{
        workspaceLocalId: string;
        worktreeLocalId: string;
        hookId: string;
        hookKey: string;
        name: string;
        triggerName: string;
        target: 'project' | 'workspace-root' | 'workspace-repo';
        repoId?: string;
        repoName?: string;
        source: string;
        paused: boolean;
      }> = [];

      const readResolved = async (
        target:
          | {
              kind: 'project';
              workspaceId: string;
              worktreeId: string;
            }
          | {
              kind: 'workspace-root';
              workspaceId: string;
              worktreeId: string;
            }
          | {
              kind: 'workspace-repo';
              workspaceId: string;
              repoId: string;
              worktreeId: string;
            },
      ): Promise<HookSourceMap<HookAction>> => {
        try {
          const layerRead = await hookSourceHost.readLayers(target);
          return await resolveLayeredHookSources(
            layerRead.layers,
            layerRead.bindLocalHooks,
          );
        } catch {
          return {};
        }
      };

      if (descriptor.type === 'single-repo') {
        const hooks = await readResolved({
          kind: 'project',
          workspaceId,
          worktreeId,
        });
        for (const [triggerName, field] of Object.entries(hooks)) {
          if (!field.actions || field.actions.length === 0) continue;
          const hookKey = createHookKey('project', triggerName);
          rawRows.push({
            workspaceLocalId: workspaceId,
            worktreeLocalId: worktreeId,
            hookId: hookKey,
            hookKey,
            name: hookTriggerDisplayName(triggerName),
            triggerName,
            target: 'project',
            source: 'project',
            paused: isHookKeyPaused(pausedHookKeys, hookKey),
          });
        }
      } else {
        const rootHooks = await readResolved({
          kind: 'workspace-root',
          workspaceId,
          worktreeId,
        });
        for (const [triggerName, field] of Object.entries(rootHooks)) {
          if (!field.actions || field.actions.length === 0) continue;
          const hookKey = createHookKey('workspace-root', triggerName);
          rawRows.push({
            workspaceLocalId: workspaceId,
            worktreeLocalId: worktreeId,
            hookId: hookKey,
            hookKey,
            name: `${WORKSPACE_ROOT_REPO_NAME} — ${hookTriggerDisplayName(triggerName)}`,
            triggerName,
            target: 'workspace-root',
            source: 'workspace-root',
            paused: isHookKeyPaused(pausedHookKeys, hookKey),
          });
        }
        const repoHookResults = await Promise.all(
          descriptor.config.repos.map(async (repo) => {
            const hooks = await readResolved({
              kind: 'workspace-repo',
              workspaceId,
              repoId: repo.id,
              worktreeId,
            });
            return { repo, hooks };
          }),
        );
        for (const { repo, hooks } of repoHookResults) {
          for (const [triggerName, field] of Object.entries(hooks)) {
            if (!field.actions || field.actions.length === 0) continue;
            const hookKey = createHookKey(
              'workspace-repo',
              triggerName,
              repo.id,
            );
            rawRows.push({
              workspaceLocalId: workspaceId,
              worktreeLocalId: worktreeId,
              hookId: hookKey,
              hookKey,
              name: `${repo.name} — ${hookTriggerDisplayName(triggerName)}`,
              triggerName,
              target: 'workspace-repo',
              repoId: repo.id,
              repoName: repo.name,
              source: repo.name,
              paused: isHookKeyPaused(pausedHookKeys, hookKey),
            });
          }
        }
      }

      const activePrByTarget = new Map<string, Promise<boolean>>();
      const hydratedHooks = await Promise.all(
        rawRows.map(async (row) => {
          const targetKey = `${row.target}:${row.repoId ?? ''}`;
          let activePrPromise = activePrByTarget.get(targetKey);
          if (!activePrPromise) {
            activePrPromise = hasActivePrSnapshot(
              workspaceId,
              worktreeId,
              row.target,
              row.repoId,
            );
            activePrByTarget.set(targetKey, activePrPromise);
          }
          const activePr = await activePrPromise;
          return {
            ...row,
            ...(activePr
              ? {}
              : {
                  runDisabled: true,
                  runDisabledReason: MANUAL_RUN_REQUIRES_ACTIVE_PR,
                }),
          };
        }),
      );
      for (const hook of hydratedHooks) {
        descriptorEntities.push(
          makeEntity('hook_descriptor', hook.hookId, parentLocalId, hook),
        );
      }
    }

    const runs = await hookInvocationStore
      .listTails({
        projectId: workspaceId,
        worktreeId,
        maxLines: 80,
      })
      .catch(() => []);
    const runEntities = runs.map(({ meta, lines }) =>
      makeEntity('hook_run', meta.runId, parentLocalId, {
        workspaceLocalId: workspaceId,
        worktreeLocalId: worktreeId,
        localId: meta.runId,
        runId: meta.runId,
        hookId: meta.hook.hookKey,
        hookKey: meta.hook.hookKey,
        name: meta.hook.label,
        triggerName: meta.hook.triggerName ?? '',
        target: meta.hook.target ?? 'project',
        repoId: meta.hook.repoId,
        repoName: meta.hook.repoName,
        status: meta.timedOut ? 'timed_out' : meta.status,
        startedAt: meta.startedAt,
        finishedAt: meta.completedAt,
        outputTail: lines.join('\n'),
      }),
    );

    return [...descriptorEntities, ...runEntities];
  }

  async function listPipelineEntities(
    workspaceId: string,
    worktreeId: string,
    parentLocalId: string,
    descriptor: WorkspaceDescriptor | null,
    worktreeRegistered: boolean,
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityEntity[]> {
    const emptyExecutions = (): {
      executions: CorePipelineExecutionState[];
      totalMatches: number;
      truncated: boolean;
    } => ({ executions: [], totalMatches: 0, truncated: false });

    const checkoutDir =
      descriptor && worktreeRegistered
        ? worktreeCheckoutDir(descriptor, workspaceId, worktreeId)
        : null;
    const safeCheckoutDir =
      checkoutDir && isInsideDir(workspacesRoot, checkoutDir)
        ? checkoutDir
        : null;

    const [projectPipelines, listedPipelines, listedExecutions] =
      await Promise.all([
        safeCheckoutDir
          ? discoverProjectWorkflows(safeCheckoutDir, canopyJson).catch(
              (): DiscoveredProjectWorkflow[] => [],
            )
          : Promise.resolve<DiscoveredProjectWorkflow[]>([]),
        pipelineReadHost
          .listWorktreePipelines(
            { projectId: workspaceId, worktreeId },
            context,
          )
          .catch(() => ({ worktreeId: null, pipelines: [] })),
        pipelineReadHost
          .listWorktreeExecutions(
            { projectId: workspaceId, worktreeId, limit: PIPELINE_RUN_LIMIT },
            context,
          )
          .catch(emptyExecutions),
      ]);

    // Project workflows discovered from the validated worktree checkout root
    // cover single-repo, multi-repo, and split-worker daemons and shadow
    // stored definitions with the same pipelineId.
    const seenPipelineIds = new Set<string>();
    const mergedPipelines: Array<{
      readonly pipelineId: string;
      readonly name: string;
      readonly description: string;
      readonly filename: string;
      readonly source: 'bundled' | 'user' | 'project';
      readonly createdAt: string;
      readonly document: string;
    }> = [];
    for (const item of projectPipelines) {
      if (seenPipelineIds.has(item.pipelineId)) continue;
      seenPipelineIds.add(item.pipelineId);
      mergedPipelines.push(item);
    }
    for (const item of listedPipelines.pipelines) {
      if (seenPipelineIds.has(item.pipelineId)) continue;
      seenPipelineIds.add(item.pipelineId);
      mergedPipelines.push(item);
    }

    const pipelineEntities: CoreWorktreeActivityEntity[] = [];
    for (const item of mergedPipelines) {
      const projected = projectWorktreePipelineDocument(item.document);
      const installedAt =
        item.source === 'user'
          ? normalizeInstalledAt(item.createdAt)
          : undefined;
      const revision = pipelineDocumentRevision(item.document);
      const summary = {
        workspaceLocalId: workspaceId,
        worktreeLocalId: worktreeId,
        pipelineId: item.pipelineId,
        name: item.name,
        ...(projected.hasRequiredInputs !== undefined
          ? { hasRequiredInputs: projected.hasRequiredInputs }
          : {}),
        description: item.description,
        source: item.filename,
        origin:
          item.source === 'bundled' || item.source === 'user'
            ? item.source
            : 'project',
        ...(projected.triggerTypes
          ? { triggerTypes: projected.triggerTypes }
          : {}),
        ...(projected.stepCount !== undefined
          ? { stepCount: projected.stepCount }
          : {}),
        scopes: projected.scopes,
        ...(installedAt === undefined ? {} : { installedAt }),
        ...projected.metadata,
        ...(revision ? { revision } : {}),
      };
      pipelineEntities.push(
        makeEntity(
          'pipeline',
          `${worktreeId}:${item.pipelineId}`,
          parentLocalId,
          summary,
        ),
      );
    }

    interface ProjectedStep {
      readonly stepId: string;
      readonly name: string;
      readonly status: string;
      readonly attempt: number;
      readonly iteration: number;
      readonly outputTail?: string;
      readonly billingRoute?: 'ai_credits' | 'model_gateway' | 'account_proxy';
    }
    interface ProjectedPhysicalJob {
      readonly jobId: string;
      readonly name: string;
      readonly status: string;
      readonly matrix: Record<string, unknown>;
      readonly steps: readonly ProjectedStep[];
    }

    const runEntities = await Promise.all(
      listedExecutions.executions.map(async (state) => {
        const snapshotJobs =
          readRecordField(state.pipeline_snapshot, 'jobs') ?? {};
        const jobs = await Promise.all(
          Object.entries(snapshotJobs).map(
            async ([logicalJobId, rawLogical]) => {
              const logicalJob = isRecord(rawLogical) ? rawLogical : {};
              const rawGroup = state.job_groups[logicalJobId];
              const group = isRecord(rawGroup) ? rawGroup : undefined;
              const groupKind = readStringField(group, 'kind');
              const variantIds = readStringArray(group?.variant_job_ids);
              const logicalNeeds = readStringArray(logicalJob.needs);

              const projectPhysical = async (
                physicalJobId: string,
              ): Promise<ProjectedPhysicalJob> => {
                const rawDef = state.job_definitions[physicalJobId];
                const definition = isRecord(rawDef) ? rawDef : logicalJob;
                const rawResult = state.jobs[physicalJobId];
                const result = isRecord(rawResult) ? rawResult : undefined;
                const rawSteps = Array.isArray(definition.steps)
                  ? definition.steps.filter(isRecord)
                  : [];
                const resultSteps = readRecordField(result, 'steps');
                const artifactLocator = readRecordField(
                  definition,
                  'artifact_locator',
                );
                const artifactJobId =
                  readStringField(artifactLocator, 'job_id') ?? physicalJobId;
                const matrixChildId = readStringField(
                  artifactLocator,
                  'matrix_child_id',
                );

                const steps = await Promise.all(
                  rawSteps.map(async (stepDef): Promise<ProjectedStep> => {
                    const stepId = readStringField(stepDef, 'id') ?? '';
                    const step = readRecordField(resultSteps, stepId);
                    const shouldRead =
                      step !== undefined &&
                      result !== undefined &&
                      (groupKind !== 'matrix' || shouldHydrateMatrixStep(step));
                    const outputTail =
                      shouldRead && step && result
                        ? await readStepOutputTail(
                            executionsDir,
                            state.id,
                            artifactJobId,
                            stepId,
                            result,
                            step,
                            matrixChildId,
                          )
                        : undefined;
                    const billingRoute = stepBillingRouteFromOutputs(
                      readRecordField(step, 'outputs'),
                    );
                    return {
                      stepId,
                      name: readStringField(stepDef, 'name') ?? stepId,
                      status: mapRunStatus(
                        readStringField(step, 'status') ?? 'pending',
                      ),
                      attempt: currentAttempt(result),
                      iteration: currentIteration(result),
                      ...(outputTail ? { outputTail } : {}),
                      ...(billingRoute ? { billingRoute } : {}),
                    };
                  }),
                );
                const matrix = readRecordField(
                  readRecordField(definition, 'matrix'),
                  'values',
                );
                return {
                  jobId: physicalJobId,
                  name: readStringField(definition, 'name') ?? physicalJobId,
                  status: mapRunStatus(
                    readStringField(result, 'status') ?? 'pending',
                  ),
                  matrix: matrix ?? {},
                  steps,
                };
              };

              if (groupKind === 'matrix') {
                const variants = await Promise.all(
                  variantIds.map(projectPhysical),
                );
                const expansionError = readStringField(group, 'error');
                const emptySteps: readonly ProjectedStep[] = [];
                return {
                  jobId: logicalJobId,
                  name: readStringField(logicalJob, 'name') ?? logicalJobId,
                  status: mapRunStatus(
                    readStringField(group, 'status') ?? 'pending',
                  ),
                  needs: logicalNeeds,
                  steps: emptySteps,
                  variants,
                  expansion: group?.expansion,
                  ...(expansionError ? { expansionError } : {}),
                };
              }
              const physicalJobId = variantIds[0] ?? logicalJobId;
              const physical = await projectPhysical(physicalJobId);
              return {
                jobId: logicalJobId,
                name: readStringField(logicalJob, 'name') ?? logicalJobId,
                status: physical.status,
                needs: logicalNeeds,
                steps: physical.steps,
              };
            },
          ),
        );

        const outputTail = trimUtf8Tail(
          jobs
            .flatMap((job) => [
              ...job.steps.map((step) => step.outputTail ?? ''),
              ...('variants' in job && job.variants
                ? job.variants.flatMap((variant) =>
                    variant.steps.map((step) => step.outputTail ?? ''),
                  )
                : []),
            ])
            .filter(Boolean)
            .join('\n'),
          RUN_TAIL_MAX_BYTES,
        );

        let remainingPauseBytes = REMOTE_CONTROL_PAUSE_REQUESTS_MAX_BYTES;
        const rawPauses = Array.isArray(state.pending_pauses)
          ? state.pending_pauses.filter(isRecord)
          : [];
        const pendingPauses = rawPauses.map((checkpoint) => {
          const identity = {
            id: readStringField(checkpoint, 'id') ?? '',
            kind: readStringField(checkpoint, 'kind') ?? '',
            jobId: readStringField(checkpoint, 'job_id') ?? '',
            logicalJobId: readStringField(checkpoint, 'logical_job_id') ?? '',
            stepId: readStringField(checkpoint, 'step_id') ?? '',
          };
          const rawRequest = readRecordField(checkpoint, 'request');
          if (!rawRequest) return identity;
          const title = readStringField(rawRequest, 'title');
          const message = readStringField(rawRequest, 'message');
          const fields = Array.isArray(rawRequest.fields)
            ? rawRequest.fields.filter(isRecord).map((field) => ({ ...field }))
            : [];
          const request = {
            ...(title ? { title } : {}),
            ...(message ? { message } : {}),
            fields,
          };
          const bytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
          if (bytes > remainingPauseBytes) {
            return { ...identity, requestUnavailableReason: 'too_large' };
          }
          remainingPauseBytes -= bytes;
          return { ...identity, request };
        });

        const rawStatusReasons = Array.isArray(state.status_reasons)
          ? state.status_reasons.filter(isRecord)
          : [];
        const statusReasons = rawStatusReasons.map((reason) => {
          const provider = readStringField(reason, 'provider');
          const resetsAt = readStringField(reason, 'resets_at');
          return {
            id: readStringField(reason, 'id') ?? '',
            kind: readStringField(reason, 'kind') ?? '',
            code: readStringField(reason, 'code') ?? '',
            ...(provider ? { provider } : {}),
            ...(resetsAt ? { resetsAt } : {}),
          };
        });

        return makeEntity('pipeline_run', state.id, parentLocalId, {
          localId: state.id,
          runId: state.id,
          pipelineId: state.pipeline_id,
          pipelineName:
            readStringField(state.pipeline_snapshot, 'name') ??
            state.pipeline_id,
          survival: WorkerPipelineSurvivalAssessmentSchema.safeParse(
            state.survival_assessment,
          ).data,
          pausedAt: readStringField(state, 'paused_at'),
          ownerKind: executionOwnerKindOf(
            readStringField(state, 'execution_context'),
          ),
          workspaceLocalId: readStringField(state, 'project_id') ?? workspaceId,
          worktreeLocalId: readStringField(state, 'worktree_id') ?? worktreeId,
          status: mapRunStatus(state.status),
          startedAt: state.started_at,
          finishedAt: readStringField(state, 'completed_at'),
          parentExecutionId: readStringField(state, 'parent_execution_id'),
          hidden: typeof state.hidden === 'boolean' ? state.hidden : undefined,
          outputTail,
          statusReasons,
          pendingPauses,
          jobs,
          chatFollowUp: {
            planAvailable: hasChatFollowUpReference(state, 'plan'),
            reportAvailable: hasChatFollowUpReference(state, 'report'),
          },
        });
      }),
    );

    return [...pipelineEntities, ...runEntities];
  }

  async function listSummaryEntities(
    workspaceId: string,
    worktreeId: string,
    parentLocalId: string,
    summaryGenerating: boolean,
  ): Promise<CoreWorktreeActivityEntity[]> {
    const file = await readWorktreeSummaryFileFromDataRoot(
      dataRoot,
      workspaceId,
      worktreeId,
    );
    if (!file) return [];
    const { summary } = file;
    return [
      makeEntity('worktree_summary', worktreeId, parentLocalId, {
        workspaceLocalId: workspaceId,
        worktreeLocalId: worktreeId,
        title: summary.title,
        description: summary.description,
        highlights: summary.highlights,
        repos: summary.repos,
        generatedAt: summary.generatedAt,
        lastFullRefreshAt: summary.lastFullRefreshAt,
        generating: summaryGenerating,
      }),
    ];
  }

  function readEnvValue(name: string): string | undefined {
    const env = options.environment;
    if (!env) return undefined;
    if (options.os !== 'win32') {
      const value = env[name]?.trim();
      return value ? value : undefined;
    }
    const upper = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === upper) {
        const trimmed = value?.trim();
        if (trimmed) return trimmed;
      }
    }
    return undefined;
  }

  /** The run's and its agents' reads share one path policy (CAN-9912). */
  function workflowReadOptions(
    signal: AbortSignal,
  ): ActivityWorkflowReadOptions {
    const homeDir =
      options.homeDir?.trim() ||
      readEnvValue('HOME') ||
      readEnvValue('USERPROFILE');
    const claudeConfigDir = readEnvValue('CLAUDE_CONFIG_DIR');
    return {
      ...(homeDir ? { homeDir } : {}),
      ...(claudeConfigDir ? { claudeConfigDir } : {}),
      signal,
      platform: options.os,
      ...(options.windowsFs ? { windowsFs: options.windowsFs } : {}),
    };
  }

  const activityFileDiff = options.activityFileDiff;
  return {
    async listActivityEntities(
      { workspaceId, worktreeId, summaryGenerating },
      context,
    ): Promise<readonly CoreWorktreeActivityEntity[]> {
      const parentLocalId = worktreeScopedParentLocalId(
        workspaceId,
        worktreeId,
      );
      const [descriptor, worktreeState] = await Promise.all([
        readWorkspaceDescriptor(workspaceId).catch(() => null),
        readWorktreeState(workspaceId, worktreeId).catch(() => ({
          registered: false,
          pausedHookKeys: new Set<string>(),
        })),
      ]);
      const sections = await Promise.all([
        listPlanEntities(workspaceId, worktreeId, parentLocalId).catch(
          (): CoreWorktreeActivityEntity[] => [],
        ),
        listScriptEntities(
          workspaceId,
          worktreeId,
          parentLocalId,
          descriptor,
        ).catch((): CoreWorktreeActivityEntity[] => []),
        listHookEntities(
          workspaceId,
          worktreeId,
          parentLocalId,
          descriptor,
          worktreeState.pausedHookKeys,
        ).catch((): CoreWorktreeActivityEntity[] => []),
        listPipelineEntities(
          workspaceId,
          worktreeId,
          parentLocalId,
          descriptor,
          worktreeState.registered,
          context,
        ).catch((): CoreWorktreeActivityEntity[] => []),
        listSummaryEntities(
          workspaceId,
          worktreeId,
          parentLocalId,
          summaryGenerating,
        ).catch((): CoreWorktreeActivityEntity[] => []),
      ]);
      return sections.flat();
    },
    ...(activityFileDiff
      ? {
          getFileDiff: (params, context) =>
            activityFileDiff.getFileDiff(params, context),
          getTurnFileDiff: (params, context) =>
            activityFileDiff.getTurnFileDiff(params, context),
        }
      : {}),
    async readWorkflowRun({ transcriptDir, runId }, context) {
      return readActivityWorkflowRun(
        transcriptDir,
        runId,
        workflowReadOptions(context.signal),
      );
    },
    async readWorkflowAgentTranscript({ transcriptDir, agentId }, context) {
      return readActivityWorkflowAgentTranscript(
        transcriptDir,
        agentId,
        workflowReadOptions(context.signal),
      );
    },
    // CAN-8398: only this process's own temp folders; no caller flag widens
    // them (Electron main keeps its CLAUDE_CODE_TMPDIR reads in process).
    async readFullOutput({ outputFile }) {
      const { path } = await resolveActivityOutputPath(outputFile, null);
      return readActivityOutputTail(path, { os: hostOperatingSystem() });
    },
  };
}

export function createDaemonWorktreeActivityModule(
  options: DaemonWorktreeActivityOptions,
): RuntimeModule {
  return createCoreWorktreeActivityModule(
    createDaemonWorktreeActivityHost(options),
  );
}
