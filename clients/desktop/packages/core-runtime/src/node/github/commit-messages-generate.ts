import {
  CORE_PULL_REQUEST_COMMIT_MESSAGES_INSTRUCTION_DEFINITIONS,
  type CoreCommitMessageInstructionMode,
  type CorePullRequestCommitMessageFailedRepo,
  type CorePullRequestCommitMessageRepoResult,
  type CorePullRequestCommitMessageSkippedRepo,
  type CorePullRequestCommitMessagesGenerateParams,
  type CorePullRequestCommitMessagesGenerateResult,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import { formatBranchAsTitle } from '@canopy/protocol/pull-requests';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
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
import { isValidId } from '../identifiers';
import { W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID } from '../w5/workspace-metadata/daemon-binding';
import type { StructuredHelperService } from '../agent/helpers';

/*
 * `core.pullRequest.commitMessages.generate` (CAN-9912 L6): generates commit
 * messages for uncommitted repositories in a worktree
 * (`github:generate-commit-messages`) on core-daemon.
 *
 * Restricted to the launching desktop's proven peer. The daemon resolves the
 * worktree's repository checkouts, inspects Git remote/tracking/status/diff
 * state, and walks the ordered candidate models through the daemon's
 * structured helper service (`commit_message_generation`), falling back to a
 * branch-derived title when every candidate fails or is policy-blocked.
 *
 * A candidate only the desktop owner can route (account proxy, model gateway,
 * AI Credits) runs on the owner's ticket from `proxyTickets`, as the in-process
 * path ran it. When no candidate can be routed at all, the repository fails
 * with `core.pullRequest.commitMessages.routeUnavailable` instead of returning
 * the branch title as if a model had written it.
 */

export const CORE_PULL_REQUEST_COMMIT_MESSAGES_OPERATIONS: readonly string[] = [
  'core.pullRequest.commitMessages.generate',
];

/** Default instructions matching `@canopy/desktop-shared/lib/commit-message-generator`. */
export const DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS =
  'Write a concise conventional-commit style commit message. ' +
  'Subject line under 72 characters. ' +
  'Include a body only when the changes are complex enough to warrant explanation.';

/** Per-attempt timeout when fallback candidates remain (matches Electron main). */
export const COMMIT_MESSAGE_ATTEMPT_TIMEOUT_MS = 30_000;

/** Maximum diff characters included in the helper prompt. */
export const MAX_UNCOMMITTED_DIFF_CHARS = 120_000;

const COMMIT_MESSAGE_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string' },
  },
  required: ['message'],
};

/** Shown in `failedRepos` when no candidate could be routed on this device. */
export const COMMIT_MESSAGE_ROUTE_UNAVAILABLE_MESSAGE =
  "Couldn't generate a commit message: none of the selected models can run right now.";

function commitMessageRouteUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.pullRequest.commitMessages.routeUnavailable',
    message: COMMIT_MESSAGE_ROUTE_UNAVAILABLE_MESSAGE,
    retry: { kind: 'never' },
  });
}

/** Refused after a model ran: the run's quota wait outlived its route. */
const ROUTE_RELEASED_MESSAGE = 'The helper route was released.';

/**
 * Errors that mean the candidate never reached a model on this device: no
 * route, no helper worker, or no desktop owner answering the route lookup. On
 * a ticketed attempt the owner answers a refused ticket (revoked, mismatched
 * or not leasable) with a plain refusal, which also means no model ran.
 */
function isRouteRefusal(error: Error, ticketed: boolean): boolean {
  return (
    error.name === 'HelperWorkerUnavailableError' ||
    error.name === 'AgentHostRouteUnavailableError' ||
    (error instanceof CanopyOperationError &&
      error.payload.kind === 'capability_unavailable') ||
    (ticketed &&
      error.name === 'AgentHostRequestRefusedError' &&
      error.message !== ROUTE_RELEASED_MESSAGE)
  );
}

const POLICY_REFUSED_MESSAGE =
  'Commit message generation was skipped: this model is blocked by your organization policy.';

export interface CommitMessageRepoEntry {
  readonly repoId?: string;
  readonly repoName: string;
  readonly repoPath: string;
}

export interface CommitMessageWorktreeEntries {
  readonly multiRepo: boolean;
  readonly entries: readonly CommitMessageRepoEntry[];
}

export interface CommitMessageRepoInspection {
  readonly hasOriginRemote: boolean;
  readonly hasRemoteTracking: boolean;
  readonly hasUncommittedChanges: boolean;
}

export interface CorePullRequestCommitMessagesHost {
  isOnDeviceModel(model: string): boolean;
  /** Resolves the target worktree's repository entries (filtered by `repoIds` when provided). */
  resolveRepoEntries(
    workspaceId: string,
    worktreeId: string,
    repoIds: readonly string[] | undefined,
    signal: AbortSignal,
  ): Promise<CommitMessageWorktreeEntries>;
  /** Inspects remote, tracking branch, and dirty state for one checkout. */
  inspectRepo(
    repoPath: string,
    signal: AbortSignal,
  ): Promise<CommitMessageRepoInspection>;
  /** Reads the current branch name (or `'HEAD'` when detached/unborn). */
  readCurrentBranch(repoPath: string, signal: AbortSignal): Promise<string>;
  /** Reads the bounded uncommitted diff for one checkout. */
  readUncommittedDiff(repoPath: string, signal: AbortSignal): Promise<string>;
  /** Returns the daemon's structured helper service, or `undefined` if unavailable. */
  helperService(): StructuredHelperService | undefined;
  /** The daemon's canonical data root used as the isolated helper cwd. */
  readonly dataRoot: string;
  /** Optional per-attempt timeout override for tests. */
  readonly attemptTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCommitMessagePayload(value: unknown): value is { message: string } {
  return (
    isRecord(value) &&
    typeof value.message === 'string' &&
    value.message.trim().length > 0
  );
}

function isAllowedRepoId(repoId: string): boolean {
  return (
    repoId === SINGLE_REPO_USAGE_REPO_ID ||
    repoId === WORKSPACE_ROOT_REPO_ID ||
    isValidId(repoId)
  );
}

/** Formats a Git branch name into a fallback commit subject (reuses shared protocol helper). */
export function formatBranchNameAsCommitTitle(branchName: string): string {
  const title = formatBranchAsTitle(branchName);
  return title.length > 0 ? title : 'Update changes';
}

export function resolveCommitMessageInstructions(
  instructions: string,
  instructionMode: CoreCommitMessageInstructionMode,
): string {
  if (instructionMode === 'replace') return instructions;
  if (instructionMode === 'append' && instructions.length > 0) {
    return `${DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS}\n\nAdditional instructions:\n${instructions}`;
  }
  return DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS;
}

export function buildCommitMessagePrompt(options: {
  readonly branchName: string;
  readonly diff: string;
  readonly instructions: string;
  readonly instructionMode: CoreCommitMessageInstructionMode;
}): {
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly schema: Readonly<Record<string, unknown>>;
} {
  const systemPrompt = [
    'You generate git commit messages from the supplied diff.',
    'Return structured output only.',
    resolveCommitMessageInstructions(
      options.instructions,
      options.instructionMode,
    ),
  ]
    .filter(Boolean)
    .join('\n\n');
  const boundedDiff =
    options.diff.length > MAX_UNCOMMITTED_DIFF_CHARS
      ? options.diff.slice(0, MAX_UNCOMMITTED_DIFF_CHARS)
      : options.diff;
  const userMessage = [
    `Branch: ${options.branchName}`,
    '',
    '## Diff',
    boundedDiff || '(no diff)',
  ].join('\n');
  return { systemPrompt, userMessage, schema: COMMIT_MESSAGE_SCHEMA };
}

function mergeUsage(
  target: WorkerAgentHelperUsage,
  addition: WorkerAgentHelperUsage | undefined,
): WorkerAgentHelperUsage {
  if (!addition) return target;
  const next: WorkerAgentHelperUsage = { ...target };
  const addNum = (
    key:
      | 'inputTokens'
      | 'outputTokens'
      | 'cacheReadInputTokens'
      | 'cacheCreationInputTokens'
      | 'totalCostUsd',
  ): void => {
    const delta = addition[key];
    if (typeof delta === 'number' && Number.isFinite(delta)) {
      next[key] = (next[key] ?? 0) + delta;
    }
  };
  addNum('inputTokens');
  addNum('outputTokens');
  addNum('cacheReadInputTokens');
  addNum('cacheCreationInputTokens');
  addNum('totalCostUsd');
  return next;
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

async function generateOneRepoMessage(options: {
  readonly host: CorePullRequestCommitMessagesHost;
  readonly service: StructuredHelperService;
  readonly workspaceId: string;
  readonly branchName: string;
  readonly diff: string;
  readonly candidates: readonly string[];
  /** Owner route tickets by candidate model. */
  readonly proxyTickets: ReadonlyMap<string, string>;
  readonly thinkingLevel: ThinkingLevel | undefined;
  readonly instructions: string;
  readonly instructionMode: CoreCommitMessageInstructionMode;
  readonly localMemoryEnabled: boolean;
  readonly workOwner: CorePullRequestCommitMessagesGenerateParams['workOwner'];
  readonly signal: AbortSignal;
}): Promise<{
  readonly message: string;
  readonly usage: WorkerAgentHelperUsage;
}> {
  const { systemPrompt, userMessage, schema } = buildCommitMessagePrompt({
    branchName: options.branchName,
    diff: options.diff,
    instructions: options.instructions,
    instructionMode: options.instructionMode,
  });
  const hasFallbacks = options.candidates.length > 1;
  const timeoutMs =
    options.host.attemptTimeoutMs ?? COMMIT_MESSAGE_ATTEMPT_TIMEOUT_MS;
  let totalUsage: WorkerAgentHelperUsage = {};
  // Stays true only while every candidate was refused a route.
  let everyCandidateRouteRefused = true;

  for (const model of options.candidates) {
    if (options.signal.aborted) throw canopyCancelledError();
    const onDeviceOnly = options.host.isOnDeviceModel(model);
    // An on-device candidate never takes an owner route (the wire refuses it).
    const proxyTicket = onDeviceOnly
      ? undefined
      : options.proxyTickets.get(model);
    let routeRefused = false;
    const attemptController = new AbortController();
    const forwardAbort = (): void =>
      attemptController.abort(options.signal.reason);
    options.signal.addEventListener('abort', forwardAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (hasFallbacks) {
      timer = setTimeout(() => {
        attemptController.abort(
          new Error('Commit message generation attempt timed out.'),
        );
      }, timeoutMs);
      timer.unref();
    }
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (options.signal.aborted) throw canopyCancelledError();
        if (attemptController.signal.aborted) break;
        try {
          const outcome = await options.service.run<{ message: string }>({
            kind: 'commit_message_generation',
            runnerKind: 'commit_message_generation',
            label: 'Commit Message',
            model,
            ...(options.thinkingLevel !== undefined && {
              thinkingLevel: options.thinkingLevel,
            }),
            workspaceId: options.workspaceId,
            ...(options.workOwner !== undefined && {
              workOwner: options.workOwner,
            }),
            cwd: options.host.dataRoot,
            systemPrompt,
            userMessage,
            schema,
            maxTurns: 2,
            timeoutMs,
            localMemoryEnabled: options.localMemoryEnabled,
            routing: {
              onDeviceOnly,
              ...(proxyTicket !== undefined && { proxyTicket }),
            },
            policyRefusalMessage: POLICY_REFUSED_MESSAGE,
            signal: attemptController.signal,
            abortController: attemptController,
            isResult: isCommitMessagePayload,
          });
          totalUsage = mergeUsage(totalUsage, outcome.usage);
          everyCandidateRouteRefused = false;
          if (outcome.value) {
            return { message: outcome.value.message.trim(), usage: totalUsage };
          }
        } catch (error) {
          if (options.signal.aborted) throw canopyCancelledError();
          // Policy refusal or helper/route unavailability advances to the next candidate.
          if (
            error instanceof Error &&
            isRouteRefusal(error, proxyTicket !== undefined)
          ) {
            routeRefused = true;
            break;
          }
          if (
            error instanceof Error &&
            (error.message === POLICY_REFUSED_MESSAGE ||
              error.name === 'HelperPolicyBlockedError')
          ) {
            break;
          }
          // Retry once on the same candidate unless the per-attempt deadline fired.
          if (attemptController.signal.aborted) break;
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      options.signal.removeEventListener('abort', forwardAbort);
    }
    if (!routeRefused) everyCandidateRouteRefused = false;
  }

  if (options.signal.aborted) throw canopyCancelledError();
  // No model ran: a branch title here would read as a generated message.
  if (everyCandidateRouteRefused) throw commitMessageRouteUnavailableError();
  return {
    message: formatBranchNameAsCommitTitle(options.branchName),
    usage: totalUsage,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message.slice(0, 4_096);
  }
  return 'Unknown error';
}

/** Core logic for `core.pullRequest.commitMessages.generate`. */
export async function generateWorktreeCommitMessages(
  host: CorePullRequestCommitMessagesHost,
  params: CorePullRequestCommitMessagesGenerateParams,
  signal: AbortSignal,
): Promise<CorePullRequestCommitMessagesGenerateResult> {
  if (!isValidId(params.workspaceId) || !isValidId(params.worktreeId)) {
    throw canopyInvalidArgumentError('Invalid workspaceId or worktreeId.');
  }
  if (params.workspaceId === W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.pullRequest.commitMessages.readOnlyScope',
      message: 'This project is read-only.',
      retry: { kind: 'never' },
    });
  }
  if (params.repoIds) {
    for (const repoId of params.repoIds) {
      if (!isAllowedRepoId(repoId)) {
        throw canopyInvalidArgumentError('Invalid repository identifier.');
      }
    }
  }
  if (signal.aborted) {
    return {
      repos: [],
      skippedRepos: [],
      failedRepos: [],
      cancelled: true,
    };
  }

  const service = host.helperService();
  if (!service) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      code: 'core.pullRequest.commitMessages.unavailable',
      message: 'The background service cannot run commit message generation.',
      retry: { kind: 'never' },
    });
  }

  const resolved = await host.resolveRepoEntries(
    params.workspaceId,
    params.worktreeId,
    params.repoIds,
    signal,
  );
  if (signal.aborted) {
    return {
      repos: [],
      skippedRepos: [],
      failedRepos: [],
      cancelled: true,
    };
  }
  if (
    params.repoIds &&
    params.repoIds.length > 0 &&
    params.repoIds.some(
      (repoId) => !resolved.entries.some((entry) => entry.repoId === repoId),
    )
  ) {
    throw canopyInvalidArgumentError(
      'The repository changed. Start a new action.',
    );
  }

  // A local primary keeps the diff on this device even if a caller sends
  // hosted fallbacks or the owner would normally substitute a gateway.
  const candidates = host.isOnDeviceModel(params.model)
    ? [params.model]
    : [
        params.model,
        ...(params.fallbackModels ?? []).filter((m) => m !== params.model),
      ];
  const proxyTickets = new Map<string, string>();
  for (const { model, ticket } of params.proxyTickets ?? []) {
    if (proxyTickets.has(model)) {
      throw canopyInvalidArgumentError(
        'Each proxy ticket must name a distinct candidate model.',
      );
    }
    // A ticket for a model this request will not run (a local primary drops
    // its fallbacks) is never redeemed.
    if (candidates.includes(model)) proxyTickets.set(model, ticket);
  }
  const instructions = params.instructions ?? '';
  const instructionMode: CoreCommitMessageInstructionMode =
    params.instructionMode ?? 'default';
  const localMemoryEnabled = params.localMemoryEnabled ?? false;

  const repos: CorePullRequestCommitMessageRepoResult[] = [];
  const skippedRepos: CorePullRequestCommitMessageSkippedRepo[] = [];
  const failedRepos: CorePullRequestCommitMessageFailedRepo[] = [];
  let totalUsage: WorkerAgentHelperUsage = {};

  for (const entry of resolved.entries) {
    if (signal.aborted) {
      return {
        repos: [],
        skippedRepos: [],
        failedRepos: [],
        cancelled: true,
      };
    }

    let inspection: CommitMessageRepoInspection;
    try {
      inspection = await host.inspectRepo(entry.repoPath, signal);
    } catch (error) {
      if (signal.aborted) {
        return {
          repos: [],
          skippedRepos: [],
          failedRepos: [],
          cancelled: true,
        };
      }
      failedRepos.push({
        ...(resolved.multiRepo && entry.repoId !== undefined
          ? { repoId: entry.repoId }
          : {}),
        repoName: entry.repoName,
        error: errorMessage(error),
      });
      continue;
    }

    if (
      params.commitOnly !== true &&
      inspection.hasOriginRemote &&
      !inspection.hasRemoteTracking
    ) {
      skippedRepos.push({
        ...(resolved.multiRepo && entry.repoId !== undefined
          ? { repoId: entry.repoId }
          : {}),
        repoName: entry.repoName,
        reason: 'no_remote_tracking',
      });
      continue;
    }

    if (!inspection.hasUncommittedChanges) {
      skippedRepos.push({
        ...(resolved.multiRepo && entry.repoId !== undefined
          ? { repoId: entry.repoId }
          : {}),
        repoName: entry.repoName,
        reason: 'no_uncommitted_changes',
      });
      continue;
    }

    try {
      const [branchName, diff] = await Promise.all([
        host.readCurrentBranch(entry.repoPath, signal),
        host.readUncommittedDiff(entry.repoPath, signal),
      ]);
      const generated = await generateOneRepoMessage({
        host,
        service,
        workspaceId: params.workspaceId,
        branchName,
        diff,
        candidates,
        proxyTickets,
        thinkingLevel: params.thinkingLevel,
        instructions,
        instructionMode,
        localMemoryEnabled,
        workOwner: params.workOwner,
        signal,
      });
      totalUsage = mergeUsage(totalUsage, generated.usage);
      repos.push({
        ...(entry.repoId !== undefined ? { repoId: entry.repoId } : {}),
        repoName: entry.repoName,
        message: generated.message,
      });
    } catch (error) {
      if (signal.aborted) {
        return {
          repos: [],
          skippedRepos: [],
          failedRepos: [],
          cancelled: true,
        };
      }
      failedRepos.push({
        ...(resolved.multiRepo && entry.repoId !== undefined
          ? { repoId: entry.repoId }
          : {}),
        repoName: entry.repoName,
        error: errorMessage(error),
      });
    }
  }

  return {
    repos,
    skippedRepos,
    failedRepos,
    ...(hasUsage(totalUsage) ? { usage: totalUsage } : {}),
  };
}

/** `core.pullRequest.commitMessages.generate` module for the launching desktop's proven peer. */
export function createCorePullRequestCommitMessagesModule(
  host: CorePullRequestCommitMessagesHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.pullRequest.commitMessages',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_PULL_REQUEST_COMMIT_MESSAGES_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.pullRequest.commitMessages.generate': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Commit message generation is restricted to the launching desktop peer.',
            );
          }
          return generateWorktreeCommitMessages(host, params, context.signal);
        },
      },
      streams: {},
    },
  });
}
