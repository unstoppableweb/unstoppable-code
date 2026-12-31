import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
  getShareablePluginRefKey,
  normalizeGitHubRepoRef,
  normalizeShareablePluginRef,
  normalizeShareableSource,
  type ShareablePluginRef,
  type ShareablePluginSource,
} from '@canopy/protocol';
import {
  HOOK_TRIGGERS,
  HOOK_TRIGGER_DISPLAY_LABELS,
  isHookTriggerName,
} from '@canopy/protocol/hook-triggers';
import {
  CORE_HOOK_RUN_GRANTS,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_OUTPUT_LINE_MAX_LENGTH,
  CORE_HOOK_RUN_OUTPUT_MAX_LINES,
  CORE_HOOK_RUN_QUERY_DEFINITIONS,
  CORE_HOOK_RUN_SCHEMA_REVISIONS,
  CORE_HOOK_RUN_STREAM_DEFINITIONS,
  CoreScriptCommandShellSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CoreHookAction,
  type CoreHookChatPluginDependencyItem,
  type CoreHookChatPluginDependencyUsage,
  type CoreHookDescriptor,
  type CoreHookQueueHostAnswer,
  type CoreHookInstalledCatalogSummary,
  type CoreHookInspectChatPluginDependenciesParams,
  type CoreHookInspectChatPluginDependenciesResult,
  type CoreHookRunEvent,
  type CoreHookRunEventsParams,
  type CoreHookRunHistoryParams,
  type CoreHookRunHistoryResult,
  type CoreHookRunListParams,
  type CoreHookRunListResult,
  type CoreHookRunRecord,
  type CoreHookRunResult,
  type CoreHookRunSnapshot,
  type CoreHookRunStartParams,
  type CoreHookRunStartResult,
  type CoreHookRunStopParams,
  type CoreHookRunStopResult,
  type CoreHookRunTarget,
  type CoreHookSourceTarget,
  type InitiatedWorkGateOutcome,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
} from '../../runtime/types';
import { IdentifierValidationError, validateId } from '../identifiers';
import { githubPrStateSnapshotPaths } from '../github/pr-state-store';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import {
  runScriptProcess,
  ScriptRunRegistry,
  type ScriptCommandShell,
  type ScriptProcessHost,
} from '../script/execution';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  worktreeCheckoutName,
  worktreeStorageKey,
} from '../w5/worktree-storage-keys';
import type { ReferenceRepoRoot } from '../workspace/repo-shadow-baseline';
import type { WorkspaceConfigNormalizer } from '../workspace/workspace-config-normalizer';
import type {
  HookAction,
  WorkspaceConfigFile,
} from '../workspace/workspace-config-types';
import { worktreeCheckoutRootOfManifest } from '../workspace/worktree-checkout-location';
import {
  createDaemonHookSourceHost,
  DaemonHookSourceConfigurationError,
  DaemonHookSourceRepoNotFoundError,
} from './daemon-hook-sources';
import {
  parseGitHubRepoFromUrl,
  readDaemonHookDiskCatalogSummary,
} from './daemon-hook-catalog';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../ledger/host-ports';
import type {
  DaemonHookActionRequest,
  DaemonHookHostActions,
  DaemonHookManualRun,
} from './daemon-hook-queue';
import { planHookAction, type PlannedHookAction } from './hook-action-plan';
import { HookInvocationStore } from './hook-invocation-store';
import {
  collectHookSourceLayers,
  resolveLayeredHookSources,
  type HookSourceLayer,
} from './hook-sources';

/*
 * CAN-3166: Daemon-hosted hook runner (`core.initiatedWork.hookRun.*`).
 *
 * Runs manual hook command actions, and automatic firings Electron main
 * already admitted (CAN-9909 H1), as child processes in `core-daemon`, except
 * interactive ones. A firing's chat, workflow and interactive terminal actions
 * are launched by main when the daemon asks with a `hookAction` step on the
 * hook queue (CAN-9913 H1, H2b), carrying the planned action (H3a),
 * persists run logs to `worktree-data/<key>/hook-invocations/<runId>/` via
 * `HookInvocationStore`, streams live `started`, `output` and `complete`
 * events over `core.initiatedWork.hookRun.events`, stops active runs cleanly
 * via process-group teardown, lists latest worktree hook runs, and inspects
 * missing chat plugin dependencies from source-authored hook layers.
 */

/** Grants required for daemon hook run operations (proven desktop peer only). */
export const CORE_HOOK_RUN_CALLER_GRANTS = [
  CORE_HOOK_RUN_GRANTS.read,
  CORE_HOOK_RUN_GRANTS.execute,
] as const;

/** Every operation served by the daemon hook runs module (all lease-bound). */
export const CORE_HOOK_RUN_OPERATIONS: readonly string[] = Object.freeze([
  ...Object.keys(CORE_HOOK_RUN_QUERY_DEFINITIONS),
  ...Object.keys(CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_HOOK_RUN_STREAM_DEFINITIONS),
]);

const PROJECT_REPO_STORAGE_KEY = 'project-root';
const DEFAULT_HOOK_TIMEOUT_SECONDS = 300;
const HOOK_EVENTS_BACKLOG = 64;
const MAX_REPLAY_RUNS = 64;
const MAX_IDEMPOTENCY_ENTRIES = 256;
const MAX_COMPLETE_FAILURE_OUTPUT_LINES = 8;
const MAX_COMPLETE_FAILURE_OUTPUT_CHARS = 1_200;
const MAX_QUEUE_ENTRY_ID_LENGTH = 128;
const QUEUE_REMOVAL_REASON_PATTERN = /^[a-z0-9_-]{1,64}$/;

const CANCELLED_ACTION = {
  success: false,
  stopped: true,
  exitCode: null,
  output: 'Hook run cancelled.',
} as const;

const NOOP_SUCCESS: CoreHookRunResult = {
  success: true,
  stopped: false,
  exitCode: 0,
  output: '',
  timedOut: false,
  durationMs: 0,
};

export interface DaemonHookRunsOptions {
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly processHost: ScriptProcessHost;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly repoRoot?: ReferenceRepoRoot;
  readonly envPrefixes?: readonly string[];
  readonly defaultTimeoutSeconds?: number | null;
  readonly onProcessShutdown?: () => Promise<void>;
  /** The owner's chat and workflow launches (CAN-9913 H1). */
  readonly hostActions?: DaemonHookHostActions;
}

interface PersistedPrSnapshotSummary {
  readonly branch: {
    readonly headRefName: string;
    readonly baseRefName: string;
  };
  readonly repository: {
    readonly name: string;
    readonly owner: string;
  };
  readonly pr: {
    readonly number: number;
    readonly htmlUrl: string;
  };
  readonly mergeQueue?: {
    readonly lastEntered?: { readonly entryId?: unknown };
    readonly lastRemoved?: {
      readonly entryId?: unknown;
      readonly reason?: unknown;
    };
  };
}

interface ActiveDaemonHookRun {
  readonly runId: string;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
  readonly hookKey: string;
  readonly controller: AbortController;
  readonly waitForExit: Promise<CoreHookRunResult>;
}

interface RunEventBuffer {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly events: CoreHookRunEvent[];
  finished: boolean;
}

interface EventSubscriber {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly runId?: string;
  readonly onEvent: (event: CoreHookRunEvent) => void;
  readonly onRunComplete: (runId: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringEntries(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (typeof value === 'string') entries[key] = value;
  }
  return entries;
}

async function writeFileAtomically(path: string, text: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function triggerDisplayName(triggerName: string): string {
  return isHookTriggerName(triggerName)
    ? HOOK_TRIGGER_DISPLAY_LABELS[triggerName]
    : triggerName;
}

function createHookKey(
  target: CoreHookRunTarget['kind'],
  triggerName: string,
  repoId?: string,
): string {
  if (target === 'workspace-repo' && repoId) {
    return `${target}:${repoId}:${triggerName}`;
  }
  return `${target}:${triggerName}`;
}

function createHookDescriptor(
  target: CoreHookRunTarget,
  triggerName: string,
  actions: CoreHookAction[],
  repoName?: string,
): CoreHookDescriptor {
  const displayName = triggerDisplayName(triggerName);
  if (target.kind === 'project') {
    return {
      hookKey: createHookKey('project', triggerName),
      triggerName,
      label: displayName,
      actions,
      target: 'project',
    };
  }
  if (target.kind === 'workspace-root') {
    return {
      hookKey: createHookKey('workspace-root', triggerName),
      triggerName,
      label: `${WORKSPACE_ROOT_REPO_NAME} — ${displayName}`,
      actions,
      target: 'workspace-root',
    };
  }
  return {
    hookKey: createHookKey('workspace-repo', triggerName, target.repoId),
    triggerName,
    label: `${repoName ?? target.repoId} — ${displayName}`,
    actions,
    target: 'workspace-repo',
    repoId: target.repoId,
    ...(repoName !== undefined ? { repoName } : {}),
  };
}

function lightDescriptor(hook: CoreHookDescriptor): CoreHookDescriptor {
  return {
    hookKey: hook.hookKey,
    triggerName: hook.triggerName,
    label: hook.label,
    actions: [],
    target: hook.target,
    ...(hook.repoId !== undefined ? { repoId: hook.repoId } : {}),
    ...(hook.repoName !== undefined ? { repoName: hook.repoName } : {}),
  };
}

function commandActionLogLabel(command: string): string {
  const firstLine = command.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return firstLine.length > 0 ? firstLine : command;
}

/** Main's run log label for a chat or workflow action. */
function hostActionLogLabel(action: CoreHookAction): string {
  const text = (key: string): string | undefined =>
    typeof action[key] === 'string' ? action[key] : undefined;
  if (action.type === 'pipeline')
    return `Workflow action (${text('source')}/${text('id')})`;
  const model = text('model');
  const label = model ? `Chat action (${model})` : 'Chat action';
  return text('if-command') ? `${label} [if-command]` : label;
}

function summarizeFailureOutput(output: string): string {
  const trimmed = output.trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const limited = lines.slice(0, MAX_COMPLETE_FAILURE_OUTPUT_LINES);
  const omitted = lines.length > limited.length;
  const joined = limited.join('\n');
  if (joined.length > MAX_COMPLETE_FAILURE_OUTPUT_CHARS) {
    return `${joined.slice(0, MAX_COMPLETE_FAILURE_OUTPUT_CHARS).trimEnd()}\n[output truncated]`;
  }
  return omitted ? `${joined}\n[output truncated]` : joined;
}

function toCompleteEventResult(result: CoreHookRunResult): CoreHookRunResult {
  return {
    success: result.success,
    stopped: result.stopped,
    exitCode: result.exitCode,
    output: result.success ? '' : summarizeFailureOutput(result.output),
    timedOut: result.timedOut,
    durationMs: result.durationMs,
  };
}

function validShell(value: unknown): ScriptCommandShell | undefined {
  const parsed = CoreScriptCommandShellSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function setPrefixedEnv(
  env: Record<string, string>,
  prefixes: readonly string[],
  suffix: string,
  value: string,
): void {
  const normalized = suffix.replace(/^_+/, '').toUpperCase();
  prefixes.forEach((prefix, index) => {
    const key = `${prefix}_${normalized}`;
    if (index === 0 || !env[key] || env[key].trim().length === 0) {
      env[key] = value;
    }
  });
}

function boundedQueueEntryId(value: unknown): string {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, MAX_QUEUE_ENTRY_ID_LENGTH)
    : '';
}

function parsePrSnapshot(value: unknown): PersistedPrSnapshotSummary | null {
  if (!isRecord(value)) return null;
  const { branch, repository, pr, mergeQueue } = value;
  if (!isRecord(branch) || !isRecord(repository) || !isRecord(pr)) return null;
  if (
    typeof branch.headRefName !== 'string' ||
    typeof branch.baseRefName !== 'string' ||
    typeof repository.name !== 'string' ||
    typeof repository.owner !== 'string' ||
    typeof pr.number !== 'number' ||
    typeof pr.htmlUrl !== 'string'
  ) {
    return null;
  }
  const parsedQueue = isRecord(mergeQueue)
    ? {
        ...(isRecord(mergeQueue.lastEntered)
          ? { lastEntered: { entryId: mergeQueue.lastEntered.entryId } }
          : {}),
        ...(isRecord(mergeQueue.lastRemoved)
          ? {
              lastRemoved: {
                entryId: mergeQueue.lastRemoved.entryId,
                reason: mergeQueue.lastRemoved.reason,
              },
            }
          : {}),
      }
    : undefined;
  return {
    branch: {
      headRefName: branch.headRefName,
      baseRefName: branch.baseRefName,
    },
    repository: {
      name: repository.name,
      owner: repository.owner,
    },
    pr: {
      number: pr.number,
      htmlUrl: pr.htmlUrl,
    },
    ...(parsedQueue ? { mergeQueue: parsedQueue } : {}),
  };
}

function isCommandHookAction(
  action: CoreHookAction,
): action is CoreHookAction & {
  readonly type: 'command';
  readonly command: string;
  readonly shell?: string;
  readonly interactive?: boolean;
} {
  return (
    action.type === 'command' &&
    typeof action.command === 'string' &&
    action.interactive !== true
  );
}

/**
 * What main launches on the daemon's ask: a chat or workflow (CAN-9913 H1)
 * or an interactive terminal (H2b); the daemon runs anything else.
 */
function hostLaunchKind(
  action: CoreHookAction,
): DaemonHookActionRequest['kind'] | undefined {
  if (action.type === 'chat' || action.type === 'pipeline') return action.type;
  return action.type === 'command' &&
    typeof action.command === 'string' &&
    action.interactive === true
    ? 'terminal'
    : undefined;
}

/** As main's run of an action that threw: failed with exit code 1. */
function hookRunFailure(output: string): CoreHookRunResult {
  return {
    success: false,
    stopped: false,
    exitCode: 1,
    output,
    timedOut: false,
    durationMs: 0,
  };
}

/** As main plans it (H3a); an action with no valid type keeps its type. */
function toPlannedHookAction(action: HookAction): PlannedHookAction {
  try {
    return planHookAction(action);
  } catch {
    return { action: { type: action.type } };
  }
}

function buildHookEnv(args: {
  baseEnv: Record<string, string>;
  prefixes: readonly string[];
  workspaceId: string;
  worktreeId: string;
  worktreeDataDir: string;
  hook: CoreHookDescriptor;
  /** Absent for a firing that carries no PR (CAN-9909 H1). */
  pullRequest?: {
    snapshot: PersistedPrSnapshotSummary;
    currentSnapshotPath: string;
    previousSnapshotPath?: string;
  };
}): Record<string, string> {
  const env: Record<string, string> = {
    ...args.baseEnv,
    CONDUCTOR_WORKSPACE_NAME: args.worktreeId,
  };
  setPrefixedEnv(env, args.prefixes, 'WORKSPACE_ID', args.workspaceId);
  setPrefixedEnv(env, args.prefixes, 'WORKTREE_NAME', args.worktreeId);
  setPrefixedEnv(env, args.prefixes, 'WORKTREE_DATA_DIR', args.worktreeDataDir);
  if (args.hook.target === 'workspace-repo' && args.hook.repoId) {
    setPrefixedEnv(
      env,
      args.prefixes,
      'WORKSPACE_CHILD_REPO_ID',
      args.hook.repoId,
    );
  }
  const pullRequest = args.pullRequest;
  if (!pullRequest) return env;
  const { snapshot } = pullRequest;
  if (pullRequest.previousSnapshotPath) {
    setPrefixedEnv(
      env,
      args.prefixes,
      'PR_PREV_FILE',
      pullRequest.previousSnapshotPath,
    );
  }
  setPrefixedEnv(
    env,
    args.prefixes,
    'PR_CURRENT_FILE',
    pullRequest.currentSnapshotPath,
  );
  setPrefixedEnv(env, args.prefixes, 'PR_BRANCH', snapshot.branch.headRefName);
  setPrefixedEnv(
    env,
    args.prefixes,
    'PR_BASE_BRANCH',
    snapshot.branch.baseRefName,
  );
  setPrefixedEnv(env, args.prefixes, 'PR_REPO_NAME', snapshot.repository.name);
  setPrefixedEnv(
    env,
    args.prefixes,
    'PR_REPO_OWNER',
    snapshot.repository.owner,
  );
  setPrefixedEnv(env, args.prefixes, 'PR_NUMBER', String(snapshot.pr.number));
  setPrefixedEnv(env, args.prefixes, 'PR_ID', String(snapshot.pr.number));
  setPrefixedEnv(env, args.prefixes, 'PR_URL', snapshot.pr.htmlUrl);
  if (args.hook.triggerName === 'pr:queue:entered') {
    setPrefixedEnv(
      env,
      args.prefixes,
      'PR_QUEUE_ENTRY_ID',
      boundedQueueEntryId(snapshot.mergeQueue?.lastEntered?.entryId),
    );
    setPrefixedEnv(env, args.prefixes, 'PR_QUEUE_REMOVAL_REASON', '');
  } else if (args.hook.triggerName === 'pr:queue:removed') {
    const removed = snapshot.mergeQueue?.lastRemoved;
    setPrefixedEnv(
      env,
      args.prefixes,
      'PR_QUEUE_ENTRY_ID',
      boundedQueueEntryId(removed?.entryId),
    );
    const reason = removed?.reason;
    setPrefixedEnv(
      env,
      args.prefixes,
      'PR_QUEUE_REMOVAL_REASON',
      typeof reason === 'string' && QUEUE_REMOVAL_REASON_PATTERN.test(reason)
        ? reason
        : '',
    );
  }
  return env;
}

function shareableSourceDisplay(ref: ShareablePluginRef): {
  title: string;
  subtitle: string;
} {
  if (ref.type === 'skill') {
    return {
      title: ref.skill_name,
      subtitle: ref.source.type === 'builtin' ? 'Built-in' : ref.source.repo,
    };
  }
  if (ref.type === 'codex_plugin') {
    return {
      title: ref.plugin_name,
      subtitle: ref.marketplace.id,
    };
  }
  return {
    title: ref.plugin_name,
    subtitle:
      ref.marketplace.type === 'builtin' ? 'Built-in' : ref.marketplace.repo,
  };
}

function sourcesEqual(
  left: ShareablePluginSource | undefined,
  right: ShareablePluginSource,
): boolean {
  if (!left) return false;
  try {
    return (
      JSON.stringify(normalizeShareableSource(left)) ===
      JSON.stringify(normalizeShareableSource(right))
    );
  } catch {
    return false;
  }
}

function isRefMatchedInCatalog(
  ref: ShareablePluginRef,
  catalog: CoreHookInstalledCatalogSummary,
): boolean {
  if (ref.type === 'skill') {
    const normalizedName = ref.skill_name.trim().toLowerCase();
    return catalog.skills.some(
      (skill) =>
        skill.name.trim().toLowerCase() === normalizedName &&
        sourcesEqual(skill.shareableSource, ref.source),
    );
  }
  if (ref.type === 'codex_plugin') {
    const marketplaceId = ref.marketplace.id.trim().toLowerCase();
    const pluginName = ref.plugin_name.trim().toLowerCase();
    return catalog.marketplaces.some(
      (marketplace) =>
        marketplace.id.trim().toLowerCase() === marketplaceId &&
        marketplace.plugins.some(
          (plugin) => plugin.name.trim().toLowerCase() === pluginName,
        ),
    );
  }
  // 'plugin' or 'claude_plugin'
  const pluginName = ref.plugin_name.trim().toLowerCase();
  if (ref.marketplace.type === 'builtin') {
    return catalog.marketplaces.some(
      (marketplace) =>
        (marketplace.id === BUILTIN_PLUGIN_MARKETPLACE_ID ||
          marketplace.builtIn === true) &&
        marketplace.plugins.some(
          (plugin) => plugin.name.trim().toLowerCase() === pluginName,
        ),
    );
  }
  let repo: string;
  try {
    repo = normalizeGitHubRepoRef(ref.marketplace.repo);
  } catch {
    return false;
  }
  for (const marketplace of catalog.marketplaces) {
    if (parseGitHubRepoFromUrl(marketplace.sourceUrl) !== repo) continue;
    const plugin = marketplace.plugins.find(
      (entry) => entry.name.trim().toLowerCase() === pluginName,
    );
    if (!plugin) continue;
    if (
      plugin.externalSource === true &&
      plugin.cacheExists !== true &&
      plugin.hasNativeCodexFacet !== true
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function collectChatPluginsFromLayer(
  layer: HookSourceLayer<HookAction>,
): ShareablePluginRef[] {
  if (
    layer.status !== 'active' ||
    layer.sourceKey === 'local-override' ||
    !Array.isArray(layer.actions)
  ) {
    return [];
  }
  const refs: ShareablePluginRef[] = [];
  for (const action of layer.actions) {
    if (action.type !== 'chat' || !Array.isArray(action.plugins)) continue;
    for (const candidate of action.plugins) {
      try {
        refs.push(normalizeShareablePluginRef(candidate));
      } catch {
        // Skip invalid plugin refs, matching desktop behavior.
      }
    }
  }
  return refs;
}

function upsertMissingDependency(
  items: Map<string, CoreHookChatPluginDependencyItem>,
  ref: ShareablePluginRef,
  usage: CoreHookChatPluginDependencyUsage,
): void {
  const key = getShareablePluginRefKey(ref);
  const existing = items.get(key);
  if (existing) {
    existing.usedBy.push(usage);
    return;
  }
  const display = shareableSourceDisplay(ref);
  const installSpec =
    ref.type === 'skill' && ref.source.type === 'github'
      ? {
          kind: 'skill' as const,
          repo: ref.source.repo,
          skillName: ref.skill_name,
        }
      : (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
          ref.marketplace.type === 'github'
        ? {
            kind: 'plugin' as const,
            repo: ref.marketplace.repo,
            pluginName: ref.plugin_name,
          }
        : undefined;
  items.set(key, {
    key,
    kind: ref.type === 'skill' ? 'skill' : 'plugin',
    displayName: display.title,
    displayDescription: display.title,
    displaySource: display.subtitle,
    installState: installSpec ? 'installable' : 'unavailable',
    ...(installSpec ? { installSpec } : {}),
    usedBy: [usage],
  });
}

function invalidTargetError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.initiatedWork.hookRun.invalidTarget',
    message,
    retry: { kind: 'never' },
  });
}

function readOnlyScopeError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: 'core.initiatedWork.hookRun.readOnlyScope',
    message: 'This scope is read-only.',
    retry: { kind: 'never' },
  });
}

function mapValidationError(error: unknown): never {
  if (error instanceof IdentifierValidationError) {
    throw invalidTargetError(error.message);
  }
  throw error;
}

export interface DaemonHookRunsService {
  start(
    params: CoreHookRunStartParams,
    context: CanopyHandlerContext,
  ): Promise<CoreHookRunStartResult>;
  stop(
    params: CoreHookRunStopParams,
    context?: CanopyHandlerContext,
  ): Promise<CoreHookRunStopResult>;
  list(params: CoreHookRunListParams): Promise<CoreHookRunListResult>;
  /** Kept run records with their ids (CAN-9909: main's only read of the store). */
  history(params: CoreHookRunHistoryParams): Promise<CoreHookRunHistoryResult>;
  inspectChatPluginDependencies(
    params: CoreHookInspectChatPluginDependenciesParams,
  ): Promise<CoreHookInspectChatPluginDependenciesResult>;
  subscribeEvents(
    params: CoreHookRunEventsParams,
    sink: CanopyStreamSink<CoreHookRunEvent>,
  ): Promise<() => void>;
  shutdown(): Promise<void>;
}

export function createDaemonHookRunsService(
  options: DaemonHookRunsOptions,
): DaemonHookRunsService {
  const { dataRoot, canopyJson, normalizer, processHost } = options;
  const envPrefixes = options.envPrefixes ?? ['CANOPY'];
  const defaultTimeoutSeconds =
    options.defaultTimeoutSeconds === undefined
      ? DEFAULT_HOOK_TIMEOUT_SECONDS
      : options.defaultTimeoutSeconds;

  const sourceHost = createDaemonHookSourceHost({
    dataRoot,
    canopyJson,
    normalizer,
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
  });
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();

  function worktreeDataDir(workspaceId: string, worktreeId: string): string {
    validateId(workspaceId, 'projectId');
    validateId(worktreeId, 'worktreeId');
    return join(
      dataRoot,
      'workspaces',
      workspaceId,
      'worktree-data',
      worktreeStorageKey(workspaceId, worktreeId),
    );
  }

  function hookInvocationsDir(workspaceId: string, worktreeId: string): string {
    return join(worktreeDataDir(workspaceId, worktreeId), 'hook-invocations');
  }

  function worktreeCheckoutDir(
    config: WorkspaceConfigFile,
    workspaceId: string,
    worktreeId: string,
  ): string {
    return join(
      dataRoot,
      'workspaces',
      workspaceId,
      worktreeCheckoutRootOfManifest(config),
      worktreeCheckoutName(workspaceId, worktreeId),
    );
  }

  const invocationStore = new HookInvocationStore<CoreHookDescriptor>({
    invocationsDir: hookInvocationsDir,
    files: { writeFileAtomically },
  });
  const scriptRegistry = new ScriptRunRegistry();

  // Per-target FIFO serialization queues.
  const targetQueues = new Map<string, Promise<void>>();
  // Active (queued or running) hook runs keyed by `${workspaceId}\0${worktreeId}\0${hookKey}`.
  const activeRuns = new Map<string, ActiveDaemonHookRun[]>();
  // Bounded replay buffer per runId so events emitted before stream open aren't missed.
  const runBuffers = new Map<string, RunEventBuffer>();
  const subscribers = new Set<EventSubscriber>();
  // Bounded keyed idempotency cache for start/stop instructions.
  const startIdempotency = new Map<string, Promise<CoreHookRunStartResult>>();
  const stopIdempotency = new Map<string, Promise<CoreHookRunStopResult>>();

  function rememberBounded<T>(
    map: Map<string, T>,
    key: string,
    value: T,
    maxSize: number,
  ): void {
    if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function emitEvent(event: CoreHookRunEvent): void {
    let buffer = runBuffers.get(event.runId);
    if (!buffer) {
      buffer = {
        workspaceId: event.projectId,
        worktreeId: event.worktreeId,
        events: [],
        finished: false,
      };
      rememberBounded(runBuffers, event.runId, buffer, MAX_REPLAY_RUNS);
    }
    if (buffer.events.length < HOOK_EVENTS_BACKLOG) {
      buffer.events.push(event);
    } else if (event.kind === 'complete') {
      buffer.events[buffer.events.length - 1] = event;
    }
    if (event.kind === 'complete') {
      buffer.finished = true;
    }
    for (const subscriber of Array.from(subscribers)) {
      if (
        subscriber.workspaceId !== event.projectId ||
        subscriber.worktreeId !== event.worktreeId
      ) {
        continue;
      }
      if (subscriber.runId !== undefined && subscriber.runId !== event.runId) {
        continue;
      }
      subscriber.onEvent(event);
      if (event.kind === 'complete') {
        subscriber.onRunComplete(event.runId);
      }
    }
  }

  function emitLines(args: {
    runId: string;
    workspaceId: string;
    worktreeId: string;
    hook: CoreHookDescriptor;
    lines: string[];
    activeActionIndex?: number;
  }): void {
    if (args.lines.length === 0) return;
    const light = lightDescriptor(args.hook);
    for (
      let index = 0;
      index < args.lines.length;
      index += CORE_HOOK_RUN_OUTPUT_MAX_LINES
    ) {
      const slice = args.lines
        .slice(index, index + CORE_HOOK_RUN_OUTPUT_MAX_LINES)
        .map((line) =>
          line.length <= CORE_HOOK_RUN_OUTPUT_LINE_MAX_LENGTH
            ? line
            : line.slice(0, CORE_HOOK_RUN_OUTPUT_LINE_MAX_LENGTH),
        );
      emitEvent({
        kind: 'output',
        runId: args.runId,
        projectId: args.workspaceId,
        worktreeId: args.worktreeId,
        hook: light,
        lines: slice,
        ...(args.activeActionIndex !== undefined
          ? { activeActionIndex: args.activeActionIndex }
          : {}),
      });
    }
  }

  async function readPrSnapshot(
    workspaceId: string,
    worktreeId: string,
    repoStorageKey: string,
  ): Promise<{
    snapshot: PersistedPrSnapshotSummary | null;
    currentSnapshotPath: string;
    previousSnapshotPath: string;
  }> {
    const { currentSnapshotPath, previousSnapshotPath } =
      githubPrStateSnapshotPaths(
        worktreeDataDir(workspaceId, worktreeId),
        repoStorageKey,
      );
    try {
      const raw = await readFile(currentSnapshotPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      return {
        snapshot: parsePrSnapshot(parsed),
        currentSnapshotPath,
        previousSnapshotPath,
      };
    } catch {
      return {
        snapshot: null,
        currentSnapshotPath,
        previousSnapshotPath,
      };
    }
  }

  async function copyInvocationSnapshots(args: {
    workspaceId: string;
    worktreeId: string;
    runId: string;
    snapshot: PersistedPrSnapshotSummary;
    currentSnapshotPath: string;
    previousSnapshotPath: string;
  }): Promise<{ currentSnapshotPath: string; previousSnapshotPath?: string }> {
    const snapshotsDir = join(
      hookInvocationsDir(args.workspaceId, args.worktreeId),
      args.runId,
      'snapshots',
    );
    await mkdir(snapshotsDir, { recursive: true });
    const copiedCurrent = join(snapshotsDir, 'current.json');
    try {
      await copyFile(args.currentSnapshotPath, copiedCurrent);
    } catch {
      await writeFileAtomically(
        copiedCurrent,
        JSON.stringify(args.snapshot, null, 2),
      );
    }
    let copiedPrevious: string | undefined;
    try {
      const target = join(snapshotsDir, 'previous.json');
      await copyFile(args.previousSnapshotPath, target);
      copiedPrevious = target;
    } catch {
      copiedPrevious = undefined;
    }
    return {
      currentSnapshotPath: copiedCurrent,
      ...(copiedPrevious ? { previousSnapshotPath: copiedPrevious } : {}),
    };
  }

  async function resolveRunPlan(
    target: CoreHookRunTarget,
    triggerName: string,
  ): Promise<{
    hook: CoreHookDescriptor | null;
    cwd: string;
    repoStorageKey: string;
    digests?: ReadonlyArray<string | undefined>;
    /** Each chat's full if-command; the wire plan may drop an oversized one. */
    ifCommands?: ReadonlyArray<string | undefined>;
  }> {
    let config: WorkspaceConfigFile;
    try {
      config = normalizer.normalizeWorkspaceConfig(
        await manifests.read(target.workspaceId),
      ).config;
    } catch {
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.initiatedWork.hookRun.notFound',
        message: 'Workspace not found.',
        retry: { kind: 'never' },
      });
    }

    const sourceTarget: CoreHookSourceTarget =
      target.kind === 'workspace-repo'
        ? {
            kind: 'workspace-repo',
            workspaceId: target.workspaceId,
            repoId: target.repoId,
            worktreeId: target.worktreeId,
          }
        : {
            kind: target.kind,
            workspaceId: target.workspaceId,
            worktreeId: target.worktreeId,
          };

    let repoName: string | undefined;
    let cwd: string;
    let repoStorageKey: string;
    if (target.kind === 'project') {
      cwd = worktreeCheckoutDir(config, target.workspaceId, target.worktreeId);
      repoStorageKey = PROJECT_REPO_STORAGE_KEY;
    } else if (target.kind === 'workspace-root') {
      cwd = worktreeCheckoutDir(config, target.workspaceId, target.worktreeId);
      repoStorageKey = WORKSPACE_ROOT_REPO_ID;
    } else {
      const repo = config.repos.find(
        (candidate) => candidate.id === target.repoId,
      );
      if (!repo) {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.initiatedWork.hookRun.notFound',
          message: 'Repo not found.',
          retry: { kind: 'never' },
        });
      }
      repoName = repo.name;
      cwd = join(
        worktreeCheckoutDir(config, target.workspaceId, target.worktreeId),
        'repos',
        target.repoId,
      );
      repoStorageKey = target.repoId;
    }

    let layerRead: Awaited<ReturnType<typeof sourceHost.readLayers>>;
    try {
      layerRead = await sourceHost.readLayers(sourceTarget);
    } catch (error) {
      if (error instanceof DaemonHookSourceRepoNotFoundError) {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.initiatedWork.hookRun.notFound',
          message: 'Repo not found.',
          retry: { kind: 'never' },
        });
      }
      if (error instanceof DaemonHookSourceConfigurationError) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.initiatedWork.hookRun.unavailable',
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      mapValidationError(error);
    }

    // Resolved as main resolves it, local overlays applied, so the action
    // planned at each index is the one main holds there (H3a).
    const effective = (
      await resolveLayeredHookSources(
        layerRead.layers,
        layerRead.bindLocalHooks,
      )
    )[triggerName]?.actions;
    if (!effective || effective.length === 0) {
      return { hook: null, cwd, repoStorageKey };
    }
    const planned = effective.map(toPlannedHookAction);
    const actions = planned.map(({ action }) => action);
    return {
      digests: planned.map(({ actionDigest }) => actionDigest),
      ifCommands: effective.map((action) =>
        action.type === 'chat' && typeof action['if-command'] === 'string'
          ? action['if-command']
          : undefined,
      ),
      hook: createHookDescriptor(target, triggerName, actions, repoName),
      cwd,
      repoStorageKey,
    };
  }

  function registerActiveRun(run: ActiveDaemonHookRun): () => void {
    const key = `${run.workspaceId}\0${run.worktreeId}\0${run.hookKey}`;
    const list = activeRuns.get(key) ?? [];
    list.push(run);
    activeRuns.set(key, list);
    return (): void => {
      const current = activeRuns.get(key);
      if (!current) return;
      const index = current.indexOf(run);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) activeRuns.delete(key);
    };
  }

  function activeRunIds(): Set<string> {
    const ids = new Set<string>();
    for (const runs of activeRuns.values()) {
      for (const run of runs) ids.add(run.runId);
    }
    return ids;
  }

  async function executeStart(
    params: CoreHookRunStartParams,
    context: CanopyHandlerContext,
  ): Promise<CoreHookRunStartResult> {
    const { target, triggerName, firing } = params;
    // A firing without a PR (a pre-commit failure) neither reads nor needs one.
    const needsPullRequest =
      firing?.invocation !== 'automatic' || firing.pullRequest;
    let manualRun: DaemonHookManualRun | undefined;
    // Its command gates, in order; the last one ends the run unless passed.
    const gates: InitiatedWorkGateOutcome[] = [];
    try {
      validateId(target.workspaceId, 'projectId');
      validateId(target.worktreeId, 'worktreeId');
      if (target.kind === 'workspace-repo') {
        validateId(target.repoId, 'repoId');
      }
      if (params.runId !== undefined) {
        validateId(params.runId, 'runId');
      }
    } catch (error) {
      mapValidationError(error);
    }
    if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(target.workspaceId)) {
      throw readOnlyScopeError();
    }

    const runId = params.runId ?? randomUUID();
    if (activeRunIds().has(runId)) {
      throw invalidTargetError('A hook run with this runId is already active.');
    }

    const pendingHookKey = createHookKey(
      target.kind,
      triggerName,
      target.kind === 'workspace-repo' ? target.repoId : undefined,
    );
    const runController = new AbortController();
    let resolveExit!: (result: CoreHookRunResult) => void;
    let settled = false;
    const waitForExit = new Promise<CoreHookRunResult>((resolve) => {
      resolveExit = (result): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
    });
    const activeRun: ActiveDaemonHookRun = {
      runId,
      workspaceId: target.workspaceId,
      worktreeId: target.worktreeId,
      ...(target.kind === 'workspace-repo' ? { repoId: target.repoId } : {}),
      hookKey: pendingHookKey,
      controller: runController,
      waitForExit,
    };
    // Register BEFORE any async preparation so a Stop arriving while config or
    // PR snapshots are being read cancels this firing before any log or spawn.
    const unregister = registerActiveRun(activeRun);

    const cancelledBeforeStart: CoreHookRunResult = {
      success: false,
      stopped: true,
      exitCode: null,
      output: 'Hook run cancelled before start.',
      timedOut: false,
      durationMs: 0,
    };

    let plan: Awaited<ReturnType<typeof resolveRunPlan>>;
    let snapshotRef: Awaited<ReturnType<typeof readPrSnapshot>> | null = null;
    try {
      plan = await resolveRunPlan(target, triggerName);
      if (runController.signal.aborted) {
        resolveExit(cancelledBeforeStart);
        unregister();
        return { runId: null, result: cancelledBeforeStart };
      }
      if (!plan.hook) {
        resolveExit(NOOP_SUCCESS);
        unregister();
        return { runId: null, result: NOOP_SUCCESS };
      }

      // Refuse before creating any log or spawning any process if any action
      // needs Electron main's host and main cannot launch it here: a chat,
      // workflow or interactive terminal outside a firing (an automatic one
      // main holds the run of, or a manual one this daemon records, CAN-9913
      // H1b), or with no owner that launches them (terminals: revision 3).
      const hostLaunch =
        firing !== undefined &&
        options.hostActions?.available() === true &&
        (firing.invocation === 'automatic' ||
          options.hostActions.openRun !== undefined);
      if (
        !plan.hook.actions.every(
          (action) =>
            isCommandHookAction(action) ||
            (hostLaunch === true &&
              hostLaunchKind(action) !== undefined &&
              options.hostActions?.available(hostLaunchKind(action)) === true),
        )
      ) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.initiatedWork.hookRun.hostActionRequired',
          message:
            'This hook contains actions that require the desktop host (chat, workflow, or interactive terminal).',
          retry: { kind: 'never' },
        });
      }

      snapshotRef = needsPullRequest
        ? await readPrSnapshot(
            target.workspaceId,
            target.worktreeId,
            plan.repoStorageKey,
          )
        : null;
      if (runController.signal.aborted) {
        resolveExit(cancelledBeforeStart);
        unregister();
        return { runId: null, result: cancelledBeforeStart };
      }
      if (needsPullRequest && !snapshotRef?.snapshot) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.initiatedWork.hookRun.noActivePr',
          message:
            target.kind === 'project'
              ? 'No current PR snapshot exists for this worktree.'
              : 'No current PR snapshot exists for this repo target.',
          retry: { kind: 'never' },
        });
      }
      // The run main launches a manual run's chats, workflows and terminals under.
      if (
        firing?.invocation === 'manual' &&
        plan.hook.actions.some((action) => hostLaunchKind(action))
      ) {
        const { projectOwner } = firing;
        manualRun = await options.hostActions?.openRun?.({
          origin: {
            kind: 'hook',
            sourceId: plan.hook.hookKey,
            context: {
              triggerName,
              target: target.kind,
              ...(target.kind === 'workspace-repo' && {
                repoId: target.repoId,
              }),
              invocation: 'manual',
              pause: 'bypass',
              projectOwner,
            },
          },
          owner:
            projectOwner.kind === 'organization'
              ? { kind: 'organization', id: projectOwner.organizationId }
              : { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
          scope: {
            workspaceId: target.workspaceId,
            worktreeId: target.worktreeId,
          },
        });
      }
    } catch (error) {
      resolveExit(cancelledBeforeStart);
      unregister();
      throw error;
    }

    const hook = plan.hook;
    const prSnapshot =
      snapshotRef?.snapshot != null
        ? { ...snapshotRef, snapshot: snapshotRef.snapshot }
        : null;

    const targetQueueKey = `${target.workspaceId}\0${target.worktreeId}\0${target.kind}\0${target.kind === 'workspace-repo' ? target.repoId : ''}`;
    const previous = targetQueues.get(targetQueueKey) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const nextTail = previous.then(() => gate);
    targetQueues.set(targetQueueKey, nextTail);

    const timeoutSeconds =
      params.timeoutSeconds === undefined
        ? defaultTimeoutSeconds
        : params.timeoutSeconds;
    const timeoutMs =
      timeoutSeconds === null ? null : Math.max(1, timeoutSeconds) * 1_000;

    const runOperationId =
      firing?.invocation === 'automatic'
        ? firing.operationId
        : manualRun?.operationId;
    let finalOutcome: CoreHookRunResult = cancelledBeforeStart;
    let stoppedBy: 'commandGate' | undefined;
    const runPromise = (async (): Promise<CoreHookRunResult> => {
      try {
        await Promise.race([
          previous,
          new Promise<void>((resolve) => {
            if (runController.signal.aborted) {
              resolve();
              return;
            }
            runController.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (runController.signal.aborted) {
          finalOutcome = cancelledBeforeStart;
          return finalOutcome;
        }

        const logRef = await invocationStore.start({
          projectId: target.workspaceId,
          worktreeId: target.worktreeId,
          hook,
          invocation: firing?.invocation ?? 'manual',
          ...(runOperationId !== undefined && { operationId: runOperationId }),
          runId,
        });

        let finalResult: CoreHookRunResult = { ...NOOP_SUCCESS };
        try {
          const copiedSnapshots = prSnapshot
            ? await copyInvocationSnapshots({
                workspaceId: target.workspaceId,
                worktreeId: target.worktreeId,
                runId,
                snapshot: prSnapshot.snapshot,
                currentSnapshotPath: prSnapshot.currentSnapshotPath,
                previousSnapshotPath: prSnapshot.previousSnapshotPath,
              })
            : null;

          emitEvent({
            kind: 'started',
            runId,
            projectId: target.workspaceId,
            worktreeId: target.worktreeId,
            hook,
          });

          const baseEnv = context.execution?.childEnvironment
            ? { ...context.execution.childEnvironment }
            : stringEntries(options.environment);
          const env = buildHookEnv({
            baseEnv,
            prefixes: envPrefixes,
            workspaceId: target.workspaceId,
            worktreeId: target.worktreeId,
            worktreeDataDir: worktreeDataDir(
              target.workspaceId,
              target.worktreeId,
            ),
            hook,
            ...(prSnapshot && copiedSnapshots
              ? {
                  pullRequest: {
                    snapshot: prSnapshot.snapshot,
                    ...copiedSnapshots,
                  },
                }
              : {}),
          });

          if (runController.signal.aborted) {
            finalResult = {
              success: false,
              stopped: true,
              exitCode: null,
              output: 'Hook run cancelled.',
              timedOut: false,
              durationMs: 0,
            };
            finalOutcome = finalResult;
            return finalResult;
          }

          const totalActions = hook.actions.length;
          // A terminal's lines (`strict`) fail its ask if they can't be written.
          const log = async (
            lines: string[],
            index: number,
            strict = false,
          ): Promise<void> => {
            const write = invocationStore.appendLines({
              ref: logRef,
              lines,
              activeActionIndex: index,
            });
            await (strict ? write : write.catch(() => undefined));
            emitLines({
              runId,
              workspaceId: target.workspaceId,
              worktreeId: target.worktreeId,
              hook,
              lines,
              activeActionIndex: index,
            });
          };
          // Main's chat gate: exit 0 runs the chat, exit 2 stops the hook.
          const runChatGate = async (
            script: string,
            index: number,
          ): Promise<CoreHookRunResult | null> => {
            await log(['Running chat if-command gate.'], index);
            const record = (
              decision: 'passed' | 'skipped' | 'failed' | 'cancelled',
              message = '',
            ): number =>
              gates.push({
                gate: 'commandGate',
                decision,
                decidedAt: new Date().toISOString(),
                actionIndex: index,
                ...(message && { message: message.slice(0, 4_096) }),
              });
            const gate = await runScriptProcess(processHost, scriptRegistry, {
              script,
              cwd: plan.cwd,
              shellStartup: 'login',
              timeoutMs,
              signal: runController.signal,
              env,
              onChunk: (lines): void => void log(lines, index),
              tracking: {
                projectId: target.workspaceId,
                worktreeId: target.worktreeId,
                scriptKey: hook.hookKey,
                kind: 'hook',
              },
            });
            if (gate.success) {
              record('passed');
              return null;
            }
            const stop = !gate.timedOut && gate.exitCode === 2;
            const output = gate.output.trim()
              ? gate.output
              : stop
                ? 'Chat if-command exited with code 2 and intentionally stopped the hook.'
                : gate.timedOut
                  ? 'Chat if-command timed out.'
                  : gate.exitCode === null
                    ? 'Chat if-command failed without an exit code.'
                    : `Chat if-command failed with exit code ${gate.exitCode}.`;
            if (output !== gate.output) await log([output], index);
            record(
              stop
                ? 'skipped'
                : runController.signal.aborted
                  ? 'cancelled'
                  : 'failed',
              output.trim(),
            );
            return {
              success: false,
              stopped: stop || runController.signal.aborted,
              exitCode: stop ? 2 : gate.exitCode,
              output,
              timedOut: gate.timedOut,
              durationMs: gate.durationMs,
            };
          };
          // Main launches the chat, workflow or terminal under the run it
          // holds; a missing or departed owner fails it typed, never in process.
          const launchOnHost = async (
            host: DaemonHookHostActions,
            runOperationId: string,
            kind: DaemonHookActionRequest['kind'],
            index: number,
          ): Promise<CoreHookRunResult> => {
            if (runController.signal.aborted)
              return { ...NOOP_SUCCESS, ...CANCELLED_ACTION };
            let answer: CoreHookQueueHostAnswer;
            try {
              answer = await host.ask(
                {
                  kind,
                  runOperationId,
                  actionIndex: index,
                  runId,
                  hookKey: hook.hookKey,
                  scope: {
                    workspaceId: target.workspaceId,
                    worktreeId: target.worktreeId,
                  },
                  // Main launches only this action (H3a).
                  action: hook.actions[index],
                  actionDigest: plan.digests?.[index],
                },
                runController.signal,
                // A terminal's lines go to the log in order, before its exit.
                (lines) => log([...lines], index, true),
              );
            } catch (error) {
              if (runController.signal.aborted)
                return { ...NOOP_SUCCESS, ...CANCELLED_ACTION };
              const message =
                error instanceof Error ? error.message : String(error);
              await log([message], index);
              return hookRunFailure(message);
            }
            // A Stop that won is a cancel, whatever main answered.
            if (answer.status !== 'finished' && runController.signal.aborted)
              return { ...NOOP_SUCCESS, ...CANCELLED_ACTION };
            if (answer.status !== 'finished') {
              const message =
                answer.status === 'invalidated'
                  ? answer.message
                  : 'The desktop could not launch this hook action.';
              await log([message], index);
              return hookRunFailure(message);
            }
            if (answer.lines.length > 0) await log(answer.lines, index);
            if (kind !== 'terminal')
              return { ...answer.result, stopped: false, output: '' };
            // A Stop wins over an exit it raced with; a close is cancelled.
            const { success, exitCode, timedOut, output = '' } = answer.result;
            const stopped =
              runController.signal.aborted || (exitCode === null && !timedOut);
            return {
              ...answer.result,
              success: success && !stopped,
              stopped,
              output,
            };
          };
          for (let index = 0; index < totalActions; index++) {
            const action = hook.actions[index];
            const kind = hostLaunchKind(action);
            if (kind && runOperationId !== undefined && options.hostActions) {
              const label =
                kind === 'terminal'
                  ? commandActionLogLabel(action.command as string)
                  : hostActionLogLabel(action);
              await log([`$ [${index + 1}/${totalActions}] ${label}`], index);
              // The full gate, never the wire copy: dropped, it would not run.
              const ifCommand = plan.ifCommands?.[index];
              const gate =
                action.type === 'chat' && ifCommand !== undefined
                  ? await runChatGate(ifCommand, index)
                  : null;
              if (gate) {
                finalResult = gate;
                if (gate.stopped && gate.exitCode === 2)
                  stoppedBy = 'commandGate';
                break;
              }
              finalResult = await launchOnHost(
                options.hostActions,
                runOperationId,
                kind,
                index,
              );
              if (!finalResult.success) break;
              continue;
            }
            if (!isCommandHookAction(action)) continue;
            const boundary = `$ [${index + 1}/${totalActions}] ${commandActionLogLabel(action.command)}`;
            await invocationStore
              .appendLines({
                ref: logRef,
                lines: [boundary],
                activeActionIndex: index,
              })
              .catch(() => undefined);
            emitLines({
              runId,
              workspaceId: target.workspaceId,
              worktreeId: target.worktreeId,
              hook,
              lines: [boundary],
              activeActionIndex: index,
            });

            const outcome = await runScriptProcess(
              processHost,
              scriptRegistry,
              {
                script: action.command,
                cwd: plan.cwd,
                shell: validShell(action.shell),
                shellStartup: 'login',
                timeoutMs,
                signal: runController.signal,
                env,
                onChunk: (lines): void => {
                  void invocationStore
                    .appendLines({
                      ref: logRef,
                      lines,
                      activeActionIndex: index,
                    })
                    .catch(() => undefined);
                  emitLines({
                    runId,
                    workspaceId: target.workspaceId,
                    worktreeId: target.worktreeId,
                    hook,
                    lines,
                    activeActionIndex: index,
                  });
                },
                tracking: {
                  projectId: target.workspaceId,
                  worktreeId: target.worktreeId,
                  scriptKey: hook.hookKey,
                  kind: 'hook',
                },
              },
            );

            const stopped =
              runController.signal.aborted ||
              (outcome.exitCode === null && !outcome.timedOut);
            finalResult = {
              success: outcome.success,
              stopped,
              exitCode: outcome.exitCode,
              output: outcome.output,
              timedOut: outcome.timedOut,
              durationMs: outcome.durationMs,
            };
            if (!finalResult.success) break;
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          finalResult = {
            success: false,
            stopped: false,
            exitCode: 1,
            output: message,
            timedOut: false,
            durationMs: 0,
          };
          await invocationStore
            .appendLines({ ref: logRef, lines: [message] })
            .catch(() => undefined);
          emitLines({
            runId,
            workspaceId: target.workspaceId,
            worktreeId: target.worktreeId,
            hook,
            lines: [message],
          });
        } finally {
          await invocationStore
            .complete({
              ref: logRef,
              response: finalResult,
              ...(stoppedBy && finalResult.stopped && { stoppedBy }),
            })
            .catch(() => undefined);
          emitEvent({
            kind: 'complete',
            runId,
            projectId: target.workspaceId,
            worktreeId: target.worktreeId,
            hook,
            result: toCompleteEventResult(finalResult),
          });
        }
        finalOutcome = finalResult;
        return finalResult;
      } finally {
        const result = finalOutcome;
        await manualRun
          ?.finish(
            result.stopped && !stoppedBy
              ? null
              : {
                  disposition: stoppedBy ? 'skipped' : 'ran',
                  gates,
                  artifacts: [{ kind: 'runLog', id: runId }],
                  result: {
                    status: result.success
                      ? 'succeeded'
                      : result.timedOut
                        ? 'timedOut'
                        : stoppedBy
                          ? 'stopped'
                          : 'failed',
                    exitCode: result.exitCode,
                    durationMs: Math.round(result.durationMs),
                  },
                },
          )
          .catch(() => undefined);
        resolveExit(finalOutcome);
        unregister();
        releaseQueue();
        if (targetQueues.get(targetQueueKey) === nextTail) {
          targetQueues.delete(targetQueueKey);
        }
      }
    })();

    const result = await runPromise;
    const ended = gates[gates.length - 1];
    return {
      runId,
      result,
      // Asked for only by a caller that reads it (revision 4, H3a).
      ...(params.gateOutcome &&
        ended &&
        ended.decision !== 'passed' && {
          gate: {
            actionIndex: ended.actionIndex ?? 0,
            decision: ended.decision as 'skipped' | 'failed' | 'cancelled',
            ...(ended.message && { message: ended.message }),
          },
        }),
    };
  }

  function scopedIdempotencyKey(
    idempotencyKey: string,
    context?: CanopyHandlerContext,
  ): string {
    const caller = context?.caller;
    return caller
      ? `${caller.principalId}\0${caller.clientInstanceId}\0${idempotencyKey}`
      : idempotencyKey;
  }

  return {
    start(params, context) {
      const key = scopedIdempotencyKey(params._meta.idempotencyKey, context);
      const existing = startIdempotency.get(key);
      if (existing) return existing;
      const pending = executeStart(params, context);
      // Do not pin pre-start validation/precondition refusals in idempotency memory.
      const guarded = pending.catch((error) => {
        if (startIdempotency.get(key) === guarded) {
          startIdempotency.delete(key);
        }
        throw error;
      });
      rememberBounded(startIdempotency, key, guarded, MAX_IDEMPOTENCY_ENTRIES);
      return guarded;
    },

    async stop(params, context) {
      try {
        validateId(params.workspaceId, 'projectId');
        validateId(params.worktreeId, 'worktreeId');
        if (params.repoId !== undefined) {
          validateId(params.repoId, 'repoId');
        }
      } catch (error) {
        mapValidationError(error);
      }
      if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(params.workspaceId)) {
        throw readOnlyScopeError();
      }
      const key = scopedIdempotencyKey(params._meta.idempotencyKey, context);
      const existing = stopIdempotency.get(key);
      if (existing) return existing;
      const pending = (async (): Promise<CoreHookRunStopResult> => {
        let runs: ActiveDaemonHookRun[];
        if (params.hookKey !== undefined) {
          const activeKey = `${params.workspaceId}\0${params.worktreeId}\0${params.hookKey}`;
          runs = Array.from(activeRuns.get(activeKey) ?? []);
        } else {
          runs = Array.from(activeRuns.values())
            .flat()
            .filter(
              (run) =>
                run.workspaceId === params.workspaceId &&
                run.worktreeId === params.worktreeId &&
                (params.repoId === undefined || run.repoId === params.repoId),
            );
        }
        if (runs.length === 0) return { result: null };
        for (const run of runs) {
          run.controller.abort();
        }
        const settled = await Promise.all(
          runs.map((run) =>
            run.waitForExit.catch(
              (): CoreHookRunResult => ({
                success: false,
                stopped: true,
                exitCode: null,
                output: 'Hook run cancelled.',
                timedOut: false,
                durationMs: 0,
              }),
            ),
          ),
        );
        return { result: settled[settled.length - 1] ?? null };
      })();
      rememberBounded(stopIdempotency, key, pending, MAX_IDEMPOTENCY_ENTRIES);
      return pending;
    },

    async list(params) {
      try {
        validateId(params.workspaceId, 'projectId');
        validateId(params.worktreeId, 'worktreeId');
      } catch (error) {
        mapValidationError(error);
      }
      const entries = await invocationStore.listLatestTails({
        projectId: params.workspaceId,
        worktreeId: params.worktreeId,
        maxLines: params.maxLines ?? 1_000,
        ...(params.liveRunIds !== undefined
          ? { externallyLiveRunIds: new Set(params.liveRunIds) }
          : {}),
      });
      const latestByHookKey = new Map<string, CoreHookRunSnapshot>();
      for (const { meta, lines } of entries) {
        const snapshot: CoreHookRunSnapshot = {
          projectId: params.workspaceId,
          worktreeId: params.worktreeId,
          hook: meta.hook,
          status: meta.status,
          outputLines: lines,
          exitCode: meta.exitCode,
          timedOut: meta.timedOut,
          durationMs: meta.durationMs,
          startedAt: meta.startedAt,
          ...(meta.activeActionIndex !== undefined
            ? { activeActionIndex: meta.activeActionIndex }
            : {}),
          ...(meta.completedAt !== undefined
            ? { completedAt: meta.completedAt }
            : {}),
        };
        const existing = latestByHookKey.get(meta.hook.hookKey);
        if (!existing || snapshot.startedAt > existing.startedAt) {
          latestByHookKey.set(meta.hook.hookKey, snapshot);
        }
      }
      return {
        runs: Array.from(latestByHookKey.values()).sort((left, right) =>
          left.startedAt.localeCompare(right.startedAt),
        ),
      };
    },

    async history(params) {
      try {
        validateId(params.workspaceId, 'projectId');
        validateId(params.worktreeId, 'worktreeId');
        if (params.runId !== undefined) validateId(params.runId, 'runId');
      } catch (error) {
        mapValidationError(error);
      }
      const scope = {
        projectId: params.workspaceId,
        worktreeId: params.worktreeId,
        maxLines: params.maxLines ?? 1_000,
      };
      let entries: Awaited<ReturnType<typeof invocationStore.listTails>>;
      if (params.runId !== undefined) {
        const one = await invocationStore.readTail({
          ...scope,
          runId: params.runId,
        });
        entries = one.meta ? [{ meta: one.meta, lines: one.lines }] : [];
      } else if (params.operationId !== undefined) {
        // Restart recovery's lookup (CAN-9909): the status as persisted, so a
        // run a crash left `running` stays `running` (lost, interrupted) and
        // is never reported as a user's cancellation.
        const meta = await invocationStore.findByOperation({
          projectId: params.workspaceId,
          worktreeId: params.worktreeId,
          operationId: params.operationId,
        });
        entries = meta
          ? [
              {
                meta,
                lines:
                  scope.maxLines > 0
                    ? (
                        await invocationStore.readTail({
                          ...scope,
                          runId: meta.runId,
                        })
                      ).lines
                    : [],
              },
            ]
          : [];
      } else {
        entries = await invocationStore.listTails(scope);
      }
      const runs = entries
        .filter(
          ({ meta }) =>
            params.operationId === undefined ||
            meta.operationId === params.operationId,
        )
        .map(
          ({ meta, lines }): CoreHookRunRecord => ({
            runId: meta.runId,
            invocation: meta.invocation,
            ...(meta.operationId !== undefined
              ? { operationId: meta.operationId }
              : {}),
            ...(meta.stoppedBy !== undefined
              ? { stoppedBy: meta.stoppedBy }
              : {}),
            projectId: params.workspaceId,
            worktreeId: params.worktreeId,
            hook: meta.hook,
            status: meta.status,
            outputLines: lines,
            exitCode: meta.exitCode,
            timedOut: meta.timedOut,
            durationMs: meta.durationMs,
            startedAt: meta.startedAt,
            ...(meta.activeActionIndex !== undefined
              ? { activeActionIndex: meta.activeActionIndex }
              : {}),
            ...(meta.completedAt !== undefined
              ? { completedAt: meta.completedAt }
              : {}),
          }),
        )
        .sort(
          (left, right) =>
            left.startedAt.localeCompare(right.startedAt) ||
            left.runId.localeCompare(right.runId),
        );
      return { runs };
    },

    async inspectChatPluginDependencies(params) {
      try {
        validateId(params.workspaceId, 'projectId');
        validateId(params.worktreeId, 'worktreeId');
      } catch (error) {
        mapValidationError(error);
      }
      let config: WorkspaceConfigFile;
      try {
        config = normalizer.normalizeWorkspaceConfig(
          await manifests.read(params.workspaceId),
        ).config;
      } catch {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.initiatedWork.hookRun.notFound',
          message: 'Workspace not found.',
          retry: { kind: 'never' },
        });
      }
      const catalog =
        params.installedCatalog ??
        (await readDaemonHookDiskCatalogSummary(dataRoot));
      const items = new Map<string, CoreHookChatPluginDependencyItem>();

      const inspectTarget = async (
        target: CoreHookSourceTarget,
        scope: CoreHookChatPluginDependencyUsage['scope'],
        repo?: { id: string; name: string },
      ): Promise<void> => {
        const read = await sourceHost.readLayers(target);
        for (const triggerName of HOOK_TRIGGERS) {
          const layers = collectHookSourceLayers(read.layers, triggerName);
          const usage: CoreHookChatPluginDependencyUsage = {
            triggerName,
            scope,
            ...(repo ? { repoId: repo.id, repoName: repo.name } : {}),
          };
          for (const layer of layers) {
            for (const ref of collectChatPluginsFromLayer(layer)) {
              if (!isRefMatchedInCatalog(ref, catalog)) {
                upsertMissingDependency(items, ref, usage);
              }
            }
          }
        }
      };

      try {
        if (config.type === 'single-repo') {
          await inspectTarget(
            {
              kind: 'project',
              workspaceId: params.workspaceId,
              worktreeId: params.worktreeId,
            },
            'project',
          );
        } else {
          await inspectTarget(
            {
              kind: 'workspace-root',
              workspaceId: params.workspaceId,
              worktreeId: params.worktreeId,
            },
            'workspace-root',
          );
          for (const repo of config.repos) {
            await inspectTarget(
              {
                kind: 'workspace-repo',
                workspaceId: params.workspaceId,
                repoId: repo.id,
                worktreeId: params.worktreeId,
              },
              'workspace-repo',
              { id: repo.id, name: repo.name },
            );
          }
        }
      } catch (error) {
        if (error instanceof DaemonHookSourceConfigurationError) {
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.initiatedWork.hookRun.unavailable',
            message: error.message,
            retry: { kind: 'never' },
          });
        }
        mapValidationError(error);
      }

      return {
        items: Array.from(items.values()).sort((left, right) =>
          left.displayName.localeCompare(right.displayName),
        ),
      };
    },

    subscribeEvents(params, sink) {
      try {
        validateId(params.workspaceId, 'projectId');
        validateId(params.worktreeId, 'worktreeId');
        if (params.runId !== undefined) {
          validateId(params.runId, 'runId');
        }
      } catch (error) {
        return Promise.reject(
          error instanceof IdentifierValidationError
            ? invalidTargetError(error.message)
            : error instanceof Error
              ? error
              : new Error(String(error)),
        );
      }

      let ended = false;
      const cleanup = (): void => {
        if (ended) return;
        ended = true;
        subscribers.delete(subscriber);
      };
      const end = (): void => {
        if (ended) return;
        ended = true;
        subscribers.delete(subscriber);
        sink.end('completed');
      };
      const deliver = (event: CoreHookRunEvent): void => {
        if (ended) return;
        if (
          event.kind === 'output' &&
          (sink.buffered?.() ?? 0) >= HOOK_EVENTS_BACKLOG
        ) {
          // Drop excess live output under backpressure; never drop started/complete.
          return;
        }
        if (sink.emit(event) === null) {
          cleanup();
        }
      };

      const subscriber: EventSubscriber = {
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
        ...(params.runId !== undefined ? { runId: params.runId } : {}),
        onEvent: deliver,
        onRunComplete: (completedRunId) => {
          if (params.runId !== undefined && completedRunId === params.runId) {
            end();
          }
        },
      };
      subscribers.add(subscriber);

      // Replay buffered events if the run already started before openStream landed.
      if (params.runId !== undefined) {
        const buffer = runBuffers.get(params.runId);
        if (
          buffer &&
          buffer.workspaceId === params.workspaceId &&
          buffer.worktreeId === params.worktreeId
        ) {
          for (const event of buffer.events) {
            deliver(event);
          }
          if (buffer.finished) {
            end();
          }
        }
      }

      return Promise.resolve(cleanup);
    },

    async shutdown() {
      const runs = Array.from(activeRuns.values()).flat();
      for (const run of runs) {
        run.controller.abort();
      }
      await Promise.allSettled(runs.map((run) => run.waitForExit));
      await options.onProcessShutdown?.();
    },
  };
}

/** `core.initiatedWork.hookRun.*` module for `core-daemon`. */
export function createCoreInitiatedWorkHookRunModule(
  options: DaemonHookRunsOptions,
): RuntimeModule {
  const service = createDaemonHookRunsService(options);
  return defineRuntimeModule({
    name: 'core.initiatedWork.hookRuns',
    plane: 'core',
    services: [
      {
        name: 'core.initiatedWork.hookRuns.runner',
        plane: 'core',
        start: (): Promise<void> => Promise.resolve(),
        stop: {
          5: async (): Promise<void> => {
            await service.shutdown();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_HOOK_RUN_QUERY_DEFINITIONS,
      instructions: CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
      streams: CORE_HOOK_RUN_STREAM_DEFINITIONS,
    },
    // CAN-9909 H1: `hookRun.start` accepts an admitted automatic `firing`.
    schemaRevisions: CORE_HOOK_RUN_SCHEMA_REVISIONS,
    handlers: {
      queries: {
        'core.initiatedWork.hookRun.list': (params) => service.list(params),
        'core.initiatedWork.hookRun.history': (params) =>
          service.history(params),
        'core.initiatedWork.hookRun.inspectChatPluginDependencies': (params) =>
          service.inspectChatPluginDependencies(params),
      },
      instructions: {
        'core.initiatedWork.hookRun.start': (params, context) =>
          service.start(params, context),
        'core.initiatedWork.hookRun.stop': (params, context) =>
          service.stop(params, context),
      },
      streams: {
        'core.initiatedWork.hookRun.events': (params, _context, sink) =>
          service.subscribeEvents(params, sink),
      },
    },
  });
}
