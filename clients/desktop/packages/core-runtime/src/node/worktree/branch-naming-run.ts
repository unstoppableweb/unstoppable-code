import { randomUUID } from 'node:crypto';
import {
  CORE_WORKTREE_BRANCH_NAMING_INSTRUCTION_DEFINITIONS,
  type CoreWorktreeBranchNamingRunParams,
  type CoreWorktreeBranchNamingRunResult,
  type CoreWorktreeBranchPrefixMode,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  DEFAULT_BRANCH_NAMING_SYSTEM_PROMPT,
  isDefaultWorktreeBranchName,
  sanitizeBranchName,
} from '@canopy/protocol/worktree-branch-names';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isValidId } from '../identifiers';
import { W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID } from '../w5/workspace-metadata/daemon-binding';
import type { StructuredHelperService } from '../agent/helpers';

/*
 * `core.worktree.branchNaming.run` (CAN-9912 L6): runs automatic task branch
 * naming (`worktree:schedule-task-branch-naming`) on core-daemon.
 *
 * Restricted to the launching desktop's proven peer. Deduplicates concurrent
 * runs per `(workspaceId, worktreeId)`, checks whether target checkouts still
 * carry the default worktree branch, reuses a sibling branch in multi-repo
 * worktrees when unambiguous, otherwise generates a branch name via the daemon
 * structured helper host (`branch_naming`), resolves local/remote collisions
 * with numeric and UUID suffixes, renames the checkout(s), and records the
 * updated branch name in W5.
 */

export const CORE_WORKTREE_BRANCH_NAMING_OPERATIONS: readonly string[] = [
  'core.worktree.branchNaming.run',
];

const NO_TOOL_BRANCH_NAMING_INSTRUCTION =
  'Do not explore the repo, use tools, or connect to MCP servers.';
const BRANCH_NAME_COUNTER_RETRY_LIMIT = 5;
const BRANCH_NAME_UUID_RETRY_LIMIT = 5;
const BRANCH_NAME_UUID_SUFFIX_LENGTH = 8;
export const BRANCH_NAMING_TIMEOUT_MS = 30_000;

const BRANCH_NAME_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    branchName: { type: 'string' },
  },
  required: ['branchName'],
};

const POLICY_REFUSED_MESSAGE =
  'Branch naming was skipped: this model is blocked by your organization policy.';

export interface BranchNamingRepoCheckout {
  /** Repository identifier (`undefined` for single-repo worktrees). */
  readonly repoId?: string;
  readonly repoPath: string;
}

export interface BranchNamingWorktreeContext {
  readonly worktreeName: string;
  readonly multiRepo: boolean;
  readonly checkouts: readonly BranchNamingRepoCheckout[];
}

export interface BranchNamingPreferencesSnapshot {
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly instructions?: string;
  readonly branchNamePrefixMode?: CoreWorktreeBranchPrefixMode;
  readonly branchNameCustomPrefix?: string;
  readonly localMemoryEnabled?: boolean;
}

export interface BranchNamingRenameRequest {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly repoId: string | undefined;
  readonly repoPath: string;
  readonly expectedBranch: string;
  readonly branchName: string;
  readonly context: CanopyHandlerContext;
  readonly signal: AbortSignal;
}

export type BranchNamingRenameOutcome = 'renamed' | 'head_changed';

export interface CoreWorktreeBranchNamingHost {
  /** Reads worktree metadata and checkout paths for the target worktree. */
  resolveWorktree(
    workspaceId: string,
    worktreeId: string,
    signal: AbortSignal,
  ): Promise<BranchNamingWorktreeContext | null>;
  /** Reads branch-naming preference defaults from daemon preferences. */
  readPreferences(
    signal: AbortSignal,
  ): Promise<BranchNamingPreferencesSnapshot>;
  /** Reads the authenticated GitHub CLI username when prefix mode is `'github'`. */
  readGitHubUsername(signal: AbortSignal): Promise<string | null>;
  /** Reads the current branch name of a checkout (`''` if detached/unreadable). */
  readCurrentBranch(repoPath: string, signal: AbortSignal): Promise<string>;
  /** Validates a candidate branch name with `git check-ref-format --branch`. */
  validateBranchName(
    repoPath: string,
    branchName: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Checks whether a branch name is locally available (no exact/namespace conflict). */
  isLocalBranchAvailable(
    repoPath: string,
    branchName: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Checks whether `origin/<branchName>`, a remote namespace, or remote PR history conflicts. */
  hasRemoteConflict(
    repoPath: string,
    branchName: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  /**
   * Renames the checkout's branch under guarded W5 admission and mutation-fence
   * protection, requiring `expectedBranch` right before Git runs and durably
   * recording the updated W5 branch metadata on success. Returns `'head_changed'`
   * when the checkout switched away from `expectedBranch` before mutation.
   */
  renameBranch(
    request: BranchNamingRenameRequest,
  ): Promise<BranchNamingRenameOutcome>;
  /** Optional post-rename hook for isolated tests; production records inside `renameBranch`. */
  recordBranchRename?(args: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly branchName: string;
    readonly renamedRepoIds: readonly string[] | undefined;
    readonly signal: AbortSignal;
  }): Promise<void>;
  /** Returns the daemon's structured helper service, or `undefined` if unavailable. */
  helperService(): StructuredHelperService | undefined;
  /** The daemon's canonical data root used as the isolated helper cwd. */
  readonly dataRoot: string;
  /** Optional timeout override for tests. */
  readonly timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBranchNamePayload(value: unknown): value is { branchName: string } {
  return isRecord(value) && typeof value.branchName === 'string';
}

function sanitizeBranchPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '');
}

function applyBranchPrefix(prefix: string, branchName: string): string {
  return prefix.length > 0 ? `${prefix}${branchName}` : branchName;
}

function appendBranchSuffix(branchName: string, counter: number): string {
  const suffix = `-${counter}`;
  const maxBaseLength = Math.max(1, 100 - suffix.length);
  return `${branchName.slice(0, maxBaseLength)}${suffix}`;
}

function appendPartialUuidSuffix(branchName: string): string {
  const suffix = `-${randomUUID().replace(/-/g, '').slice(0, BRANCH_NAME_UUID_SUFFIX_LENGTH)}`;
  const maxBaseLength = Math.max(1, 100 - suffix.length);
  return `${branchName.slice(0, maxBaseLength)}${suffix}`;
}

function buildBranchNameRetryCandidates(
  branchName: string,
  counterStart = 2,
): string[] {
  const candidates = [branchName];
  for (
    let i = counterStart;
    i < counterStart + BRANCH_NAME_COUNTER_RETRY_LIMIT;
    i += 1
  ) {
    candidates.push(appendBranchSuffix(branchName, i));
  }
  for (let i = 0; i < BRANCH_NAME_UUID_RETRY_LIMIT; i += 1) {
    candidates.push(appendPartialUuidSuffix(branchName));
  }
  return candidates;
}

function buildBranchNamingSystemPrompt(instructions: string): string {
  const basePrompt = `${DEFAULT_BRANCH_NAMING_SYSTEM_PROMPT} ${NO_TOOL_BRANCH_NAMING_INSTRUCTION}`;
  const trimmed = instructions.trim();
  return trimmed.length === 0
    ? basePrompt
    : `${basePrompt}\n\nAdditional instructions:\n${trimmed}`;
}

async function resolveBranchPrefix(
  host: CoreWorktreeBranchNamingHost,
  mode: CoreWorktreeBranchPrefixMode,
  customPrefix: string,
  signal: AbortSignal,
): Promise<string> {
  if (mode === 'github') {
    const username = await host.readGitHubUsername(signal).catch(() => null);
    if (!username) return '';
    const safe = sanitizeBranchPrefix(username);
    return safe.length > 0 ? `${safe}/` : '';
  }
  if (mode === 'custom') {
    const safe = sanitizeBranchPrefix(customPrefix);
    return safe.length > 0 ? `${safe}/` : '';
  }
  return '';
}

function hasUsage(usage: WorkerAgentHelperUsage): boolean {
  return (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.cacheReadInputTokens !== undefined ||
    usage.cacheCreationInputTokens !== undefined ||
    usage.totalCostUsd !== undefined
  );
}

async function resolveAvailableBranchName(
  host: CoreWorktreeBranchNamingHost,
  targetRepoPaths: readonly string[],
  preferredBranchName: string,
  reuseSharedBranch: boolean,
  signal: AbortSignal,
): Promise<string> {
  if (reuseSharedBranch) {
    const checks = await Promise.all(
      targetRepoPaths.map(async (repoPath) => {
        const valid = await host.validateBranchName(
          repoPath,
          preferredBranchName,
          signal,
        );
        if (!valid) return false;
        return host.isLocalBranchAvailable(
          repoPath,
          preferredBranchName,
          signal,
        );
      }),
    );
    if (!checks.every(Boolean)) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.worktree.branchNaming.renameFailed',
        message: 'Unable to reuse existing shared branch name.',
        retry: { kind: 'never' },
      });
    }
    return preferredBranchName;
  }

  for (const candidate of buildBranchNameRetryCandidates(preferredBranchName)) {
    if (signal.aborted) throw canopyCancelledError();
    const localChecks = await Promise.all(
      targetRepoPaths.map(async (repoPath) => {
        const valid = await host.validateBranchName(
          repoPath,
          candidate,
          signal,
        );
        if (!valid) return false;
        return host.isLocalBranchAvailable(repoPath, candidate, signal);
      }),
    );
    if (!localChecks.every(Boolean)) continue;

    const remoteConflicts = await Promise.all(
      targetRepoPaths.map((repoPath) =>
        host.hasRemoteConflict(repoPath, candidate, signal),
      ),
    );
    if (!remoteConflicts.some(Boolean)) {
      return candidate;
    }
  }

  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.worktree.branchNaming.renameFailed',
    message: 'Unable to resolve an available branch name.',
    retry: { kind: 'never' },
  });
}

function isAllowedSelectedRepoId(repoId: string): boolean {
  return (
    repoId === WORKSPACE_ROOT_REPO_ID ||
    repoId === SINGLE_REPO_USAGE_REPO_ID ||
    isValidId(repoId)
  );
}

interface MatchingCheckout {
  readonly checkout: BranchNamingRepoCheckout;
  readonly expectedBranch: string;
}

function isNonRetryableRenameError(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  if (error.payload.kind === 'capability_unavailable') return true;
  if (error.payload.kind === 'permission_denied') return true;
  if (error.payload.kind === 'not_found') return true;
  const details = error.payload.details;
  if (
    typeof details === 'object' &&
    details !== null &&
    ('fence' in details || 'activeOperation' in details)
  ) {
    return true;
  }
  return false;
}

async function isCandidateAvailableAcrossRepos(
  host: CoreWorktreeBranchNamingHost,
  repoPaths: readonly string[],
  candidate: string,
  checkRemote: boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const localChecks = await Promise.all(
    repoPaths.map(async (repoPath) => {
      const valid = await host.validateBranchName(repoPath, candidate, signal);
      if (!valid) return false;
      return host.isLocalBranchAvailable(repoPath, candidate, signal);
    }),
  );
  if (!localChecks.every(Boolean)) return false;
  if (!checkRemote) return true;
  const remoteConflicts = await Promise.all(
    repoPaths.map((repoPath) =>
      host.hasRemoteConflict(repoPath, candidate, signal),
    ),
  );
  return !remoteConflicts.some(Boolean);
}

async function renameCheckoutsWithRetry(options: {
  readonly host: CoreWorktreeBranchNamingHost;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly multiRepo: boolean;
  readonly matchingCheckouts: readonly MatchingCheckout[];
  readonly baseBranchName: string;
  readonly reuseSharedBranch: boolean;
  readonly context: CanopyHandlerContext;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly status: 'skipped' }
  | {
      readonly status: 'renamed';
      readonly branchName: string;
      readonly renamedRepoIds: readonly string[] | undefined;
    }
> {
  let pending: MatchingCheckout[] = [...options.matchingCheckouts];
  const succeeded: Array<{
    readonly checkout: BranchNamingRepoCheckout;
    readonly branchName: string;
  }> = [];
  let lastError: unknown;

  const candidates = options.reuseSharedBranch
    ? [options.baseBranchName]
    : buildBranchNameRetryCandidates(options.baseBranchName);

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (candidate === undefined || pending.length === 0) break;
    if (options.signal.aborted) throw canopyCancelledError();

    // Re-check local and remote availability on every suffix retry candidate.
    if (index > 0) {
      const available = await isCandidateAvailableAcrossRepos(
        options.host,
        pending.map((item) => item.checkout.repoPath),
        candidate,
        !options.reuseSharedBranch,
        options.signal,
      );
      if (!available) continue;
    }

    const nextPending: MatchingCheckout[] = [];
    const results = await Promise.allSettled(
      pending.map((item) =>
        options.host.renameBranch({
          workspaceId: options.workspaceId,
          worktreeId: options.worktreeId,
          repoId: options.multiRepo ? item.checkout.repoId : undefined,
          repoPath: item.checkout.repoPath,
          expectedBranch: item.expectedBranch,
          branchName: candidate,
          context: options.context,
          signal: options.signal,
        }),
      ),
    );

    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      const result = results[i];
      if (!item || !result) continue;
      if (result.status === 'rejected') {
        if (options.signal.aborted) throw canopyCancelledError();
        if (isNonRetryableRenameError(result.reason)) {
          throw result.reason;
        }
        lastError = result.reason;
        nextPending.push(item);
        continue;
      }
      if (result.value === 'head_changed') {
        // Checkout switched away from the captured default branch while naming
        // ran; skip it without retrying or mutating the user's selected branch.
        continue;
      }
      // Verify the exact resulting branch matches the requested candidate.
      // Use a fresh bounded signal so a cancellation arriving after Git started
      // still reads the post-rename branch truth instead of triggering retries.
      const actualBranch = await options.host
        .readCurrentBranch(item.checkout.repoPath, AbortSignal.timeout(5_000))
        .catch(() => '');
      if (actualBranch !== candidate) {
        lastError = new Error(
          `Expected branch "${candidate}" after rename, observed "${actualBranch || 'detached'}".`,
        );
        nextPending.push(item);
        continue;
      }
      succeeded.push({ checkout: item.checkout, branchName: candidate });
    }

    pending = nextPending;
    if (pending.length === 0) break;
  }

  if (pending.length === 0) {
    const firstSucceeded = succeeded[0];
    if (!firstSucceeded) {
      return { status: 'skipped' };
    }
    const primaryBranchName = firstSucceeded.branchName;
    const renamedRepoIds = options.multiRepo
      ? succeeded
          .map((entry) => entry.checkout.repoId)
          .filter((id): id is string => id !== undefined)
      : undefined;
    return {
      status: 'renamed',
      branchName: primaryBranchName,
      renamedRepoIds,
    };
  }

  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.worktree.branchNaming.renameFailed',
    message:
      lastError instanceof Error && lastError.message.length > 0
        ? lastError.message
        : 'Failed to rename branch after suffixed retry attempts.',
    retry: { kind: 'never' },
  });
}

/** Core logic for `core.worktree.branchNaming.run`. */
export async function runWorktreeBranchNaming(
  host: CoreWorktreeBranchNamingHost,
  inFlight: Set<string>,
  params: CoreWorktreeBranchNamingRunParams,
  context: CanopyHandlerContext,
): Promise<CoreWorktreeBranchNamingRunResult> {
  const { signal } = context;
  if (!isValidId(params.workspaceId) || !isValidId(params.worktreeId)) {
    throw canopyInvalidArgumentError('Invalid workspaceId or worktreeId.');
  }
  if (params.chatId !== undefined && !isValidId(params.chatId)) {
    throw canopyInvalidArgumentError('Invalid chatId.');
  }
  if (
    params.selectedRepoId !== undefined &&
    !isAllowedSelectedRepoId(params.selectedRepoId)
  ) {
    throw canopyInvalidArgumentError('Invalid selectedRepoId.');
  }
  if (params.workspaceId === W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.worktree.branchNaming.readOnlyScope',
      message: 'This project is read-only.',
      retry: { kind: 'never' },
    });
  }
  if (params.text.trim().length === 0) {
    return { status: 'skipped' };
  }
  if (signal.aborted) throw canopyCancelledError();

  const key = `${params.workspaceId}/${params.worktreeId}`;
  if (inFlight.has(key)) {
    return { status: 'in_flight' };
  }
  inFlight.add(key);

  try {
    const worktree = await host.resolveWorktree(
      params.workspaceId,
      params.worktreeId,
      signal,
    );
    if (!worktree || worktree.checkouts.length === 0) {
      return { status: 'skipped' };
    }

    const checkoutBranches = await Promise.all(
      worktree.checkouts.map(async (checkout) => ({
        checkout,
        branch: await host
          .readCurrentBranch(checkout.repoPath, signal)
          .catch(() => ''),
      })),
    );

    const matching: MatchingCheckout[] = checkoutBranches
      .filter(
        ({ branch }) =>
          branch.length > 0 &&
          isDefaultWorktreeBranchName(branch, worktree.worktreeName),
      )
      .map(({ checkout, branch }) => ({
        checkout,
        expectedBranch: branch,
      }));

    if (matching.length === 0) {
      return { status: 'skipped' };
    }

    // In multi-repo worktrees, if non-matching sibling checkouts share a single
    // non-default branch name, reuse it without invoking a helper model.
    let reusableSharedBranch: string | null = null;
    if (worktree.multiRepo) {
      const siblingBranches = new Set<string>();
      for (const { branch } of checkoutBranches) {
        if (
          branch.length > 0 &&
          !isDefaultWorktreeBranchName(branch, worktree.worktreeName)
        ) {
          siblingBranches.add(branch);
        }
      }
      if (siblingBranches.size === 1) {
        reusableSharedBranch = Array.from(siblingBranches)[0] ?? null;
      }
    }

    let preferredBranchName: string;
    let usage: WorkerAgentHelperUsage = {};

    if (reusableSharedBranch !== null) {
      preferredBranchName = reusableSharedBranch;
    } else {
      const service = host.helperService();
      if (!service) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          code: 'core.worktree.branchNaming.unavailable',
          message: 'The background service cannot run branch naming.',
          retry: { kind: 'never' },
        });
      }

      const prefs = await host.readPreferences(signal);
      const model = params.model ?? prefs.model;
      if (!model) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          code: 'core.worktree.branchNaming.unavailable',
          message: 'No branch naming model is configured.',
          retry: { kind: 'never' },
        });
      }
      const thinkingLevel = params.thinkingLevel ?? prefs.thinkingLevel;
      const instructions = params.instructions ?? prefs.instructions ?? '';
      const prefixMode =
        params.branchNamePrefixMode ?? prefs.branchNamePrefixMode ?? 'none';
      const customPrefix =
        params.branchNameCustomPrefix ?? prefs.branchNameCustomPrefix ?? '';
      const localMemoryEnabled =
        params.localMemoryEnabled ?? prefs.localMemoryEnabled ?? false;

      const prefix = await resolveBranchPrefix(
        host,
        prefixMode,
        customPrefix,
        signal,
      );
      const systemPrompt = buildBranchNamingSystemPrompt(instructions);
      const userMessage = `<task_description>${params.text}</task_description>`;
      const timeoutMs = host.timeoutMs ?? BRANCH_NAMING_TIMEOUT_MS;

      let generatedName: string | null = null;
      const attemptController = new AbortController();
      const forwardAbort = (): void => attemptController.abort(signal.reason);
      signal.addEventListener('abort', forwardAbort, { once: true });
      const timer = setTimeout(() => {
        attemptController.abort(new Error('Branch naming timed out.'));
      }, timeoutMs);
      timer.unref();

      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (signal.aborted) throw canopyCancelledError();
          if (attemptController.signal.aborted) break;
          try {
            const outcome = await service.run<{ branchName: string }>({
              kind: 'branch_naming',
              runnerKind: 'branch_naming',
              label: 'Branch Naming',
              model,
              ...(thinkingLevel !== undefined && { thinkingLevel }),
              workspaceId: params.workspaceId,
              ...(params.workOwner !== undefined && {
                workOwner: params.workOwner,
              }),
              cwd: host.dataRoot,
              systemPrompt,
              userMessage,
              schema: BRANCH_NAME_SCHEMA,
              maxTurns: 2,
              timeoutMs,
              localMemoryEnabled,
              routing: { onDeviceOnly: false },
              policyRefusalMessage: POLICY_REFUSED_MESSAGE,
              signal: attemptController.signal,
              abortController: attemptController,
              isResult: isBranchNamePayload,
            });
            usage = { ...outcome.usage };
            if (outcome.value) {
              const sanitized = sanitizeBranchName(outcome.value.branchName);
              if (sanitized) {
                generatedName = sanitized;
                break;
              }
            }
          } catch (error) {
            if (signal.aborted) throw canopyCancelledError();
            if (
              error instanceof Error &&
              (error.message === POLICY_REFUSED_MESSAGE ||
                error.name === 'HelperPolicyBlockedError')
            ) {
              return { status: 'policy_blocked' };
            }
            if (
              error instanceof Error &&
              (error.name === 'HelperWorkerUnavailableError' ||
                error.name === 'AgentHostRouteUnavailableError')
            ) {
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                code: 'core.worktree.branchNaming.unavailable',
                message: 'The background service cannot run branch naming.',
                retry: { kind: 'never' },
              });
            }
            if (attemptController.signal.aborted) break;
          }
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', forwardAbort);
      }

      if (signal.aborted) throw canopyCancelledError();
      if (!generatedName) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.worktree.branchNaming.renameFailed',
          message: 'Failed to generate a valid branch name.',
          retry: { kind: 'never' },
        });
      }

      preferredBranchName = applyBranchPrefix(prefix, generatedName);
    }

    const targetRepoPaths = matching.map((item) => item.checkout.repoPath);
    const finalBranchName = await resolveAvailableBranchName(
      host,
      targetRepoPaths,
      preferredBranchName,
      reusableSharedBranch !== null,
      signal,
    );

    const renamed = await renameCheckoutsWithRetry({
      host,
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
      multiRepo: worktree.multiRepo,
      matchingCheckouts: matching,
      baseBranchName: finalBranchName,
      reuseSharedBranch: reusableSharedBranch !== null,
      context,
      signal,
    });

    if (renamed.status === 'skipped') {
      return { status: 'skipped' };
    }

    if (host.recordBranchRename) {
      await host
        .recordBranchRename({
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
          branchName: renamed.branchName,
          renamedRepoIds: renamed.renamedRepoIds,
          signal,
        })
        .catch(() => undefined);
    }

    return {
      status: 'renamed',
      branchName: renamed.branchName,
      ...(renamed.renamedRepoIds !== undefined && {
        renamedRepoIds: [...renamed.renamedRepoIds],
      }),
      ...(hasUsage(usage) && { usage }),
    };
  } finally {
    inFlight.delete(key);
  }
}

/** `core.worktree.branchNaming.run` module for the launching desktop's proven peer. */
export function createCoreWorktreeBranchNamingModule(
  host: CoreWorktreeBranchNamingHost,
): RuntimeModule {
  const inFlight = new Set<string>();
  return defineRuntimeModule({
    name: 'core.worktree.branchNaming',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_WORKTREE_BRANCH_NAMING_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.worktree.branchNaming.run': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Worktree branch naming is restricted to the launching desktop peer.',
            );
          }
          return runWorktreeBranchNaming(host, inFlight, params, context);
        },
      },
      streams: {},
    },
  });
}
