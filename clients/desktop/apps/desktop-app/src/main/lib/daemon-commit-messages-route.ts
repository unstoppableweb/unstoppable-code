import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { HelperRouteRequest } from '@canopy/core-runtime/node/agent/helpers';
import type {
  GenerateCommitMessagesRequest,
  GenerateCommitMessagesResponse,
} from '@canopy/desktop-shared/types/github';
import type {
  CoreCommitMessageInstructionMode,
  CorePullRequestCommitMessageProxyTicket,
  CorePullRequestCommitMessagesGenerateParams,
} from '@canopy/protocol/canopy-core';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { generateCommitMessagesInDaemon } from '../canopy-runtime/electron-daemon-commit-messages-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { helperRouteInvocationOptions } from '../helper-runs/structured-helper-ports';
import {
  resolveHelperInvocation,
  type HelperInvocation,
} from '../ollama/helper-invocation';
import { withHelperProxyTicket } from './helper-proxy-ticket';

/*
 * `github:generate-commit-messages` desktop route to core-daemon (CAN-9912 L6).
 *
 * Routes commit message generation through `core.pullRequest.commitMessages.generate`
 * on macOS, Linux, and Windows (`win32: true`) with no in-process fallback when
 * the daemon is unavailable.
 *
 * A candidate whose route only main can serve (account proxy, model gateway,
 * AI Credits) is resolved here first and handed to the daemon as a reusable
 * proxy ticket, held until the daemon call settles. Main refuses those routes
 * to a daemon helper without a ticket, so without one every such candidate
 * would be refused.
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_COMMIT_MESSAGES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonCommitMessages(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_COMMIT_MESSAGES_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

export interface RouteCommitMessagesOptions {
  readonly request: GenerateCommitMessagesRequest;
  readonly model: string;
  readonly fallbackModels?: readonly string[];
  readonly thinkingLevel?: StandardThinkingLevel;
  readonly instructions?: string;
  readonly instructionMode?: CoreCommitMessageInstructionMode;
  readonly localMemoryEnabled?: boolean;
  readonly workOwner?: WorkOwner | null;
  /** Owner route tickets minted by {@link withCommitMessageProxyTickets}. */
  readonly proxyTickets?: readonly CorePullRequestCommitMessageProxyTicket[];
  readonly signal?: AbortSignal;
}

function ownerOnlyRoute(invocation: HelperInvocation): boolean {
  return (
    invocation.accountProxyRouted === true ||
    invocation.modelGatewayRouted === true ||
    invocation.aiCreditsRouted
  );
}

/**
 * Resolves each candidate's route in main and mints a reusable proxy ticket
 * for every one only main can serve, then calls `send` with those tickets.
 * Every ticket and its route are released when `send` settles. A candidate
 * main cannot resolve gets no ticket: the daemon's own route lookup then
 * serves or refuses it.
 */
export async function withCommitMessageProxyTickets<T>(
  candidates: readonly string[],
  scope: {
    readonly workspaceId: string;
    readonly workOwner?: WorkOwner | null;
  },
  signal: AbortSignal,
  send: (
    tickets: readonly CorePullRequestCommitMessageProxyTicket[],
  ) => Promise<T>,
): Promise<T> {
  const models = [...new Set(candidates)];
  const tickets: CorePullRequestCommitMessageProxyTicket[] = [];
  const mint = async (index: number): Promise<T> => {
    const model = models[index];
    if (model === undefined) return send(tickets);
    signal.throwIfAborted();
    // Exactly the route request the daemon's helper sends for this candidate.
    const request: HelperRouteRequest = {
      model,
      workspaceId: scope.workspaceId,
      ...(scope.workOwner !== undefined && { workOwner: scope.workOwner }),
      routing: { onDeviceOnly: false },
    };
    let invocation: HelperInvocation;
    try {
      invocation = await resolveHelperInvocation(model, undefined, {
        ...helperRouteInvocationOptions(request, signal),
        retainRoutesUntilDisposed: true,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return mint(index + 1);
    }
    if (!ownerOnlyRoute(invocation)) {
      invocation.dispose();
      return mint(index + 1);
    }
    return withHelperProxyTicket(
      request,
      invocation,
      (ticket) => {
        tickets.push({ model, ticket });
        return mint(index + 1);
      },
      signal,
      { reusable: true },
    );
  };
  return mint(0);
}

function isCancelledDaemonError(error: unknown): boolean {
  if (error instanceof CanopyClientError) {
    return error.payload.kind === 'cancelled';
  }
  if (!(error instanceof Error)) return false;
  if (
    error.name !== 'CanopyClientError' &&
    error.name !== 'CanopyOperationError'
  ) {
    return false;
  }
  const payload: unknown = Reflect.get(error, 'payload');
  return (
    typeof payload === 'object' &&
    payload !== null &&
    Reflect.get(payload, 'kind') === 'cancelled'
  );
}

/** Routes `github:generate-commit-messages` to `core.pullRequest.commitMessages.generate`. */
export async function routeCommitMessagesToDaemon(
  options: RouteCommitMessagesOptions,
): Promise<GenerateCommitMessagesResponse> {
  if (!selectDaemonCommitMessages()) {
    throw new Error(
      'Commit message generation is not routed to core-daemon here.',
    );
  }
  if (options.signal?.aborted) {
    return {
      repos: [],
      skippedRepos: [],
      failedRepos: [],
      cancelled: true,
    };
  }
  const params: CorePullRequestCommitMessagesGenerateParams = {
    workspaceId: options.request.projectId,
    worktreeId: options.request.worktreeId,
    ...(options.request.repoIds !== undefined && {
      repoIds: options.request.repoIds,
    }),
    ...(options.request.commitOnly !== undefined && {
      commitOnly: options.request.commitOnly,
    }),
    model: options.model,
    ...(options.fallbackModels !== undefined &&
      options.fallbackModels.length > 0 && {
        fallbackModels: [...options.fallbackModels],
      }),
    ...(options.thinkingLevel !== undefined && {
      thinkingLevel: options.thinkingLevel,
    }),
    ...(options.instructions !== undefined && {
      instructions: options.instructions,
    }),
    ...(options.instructionMode !== undefined && {
      instructionMode: options.instructionMode,
    }),
    ...(options.localMemoryEnabled !== undefined && {
      localMemoryEnabled: options.localMemoryEnabled,
    }),
    ...(options.workOwner !== undefined && {
      workOwner: options.workOwner,
    }),
    ...(options.proxyTickets !== undefined &&
      options.proxyTickets.length > 0 && {
        proxyTickets: options.proxyTickets.map(({ model, ticket }) => ({
          model,
          ticket,
        })),
      }),
  };
  let result;
  try {
    result = await generateCommitMessagesInDaemon(params, options.signal);
  } catch (error) {
    if (options.signal?.aborted || isCancelledDaemonError(error)) {
      return {
        repos: [],
        skippedRepos: [],
        failedRepos: [],
        cancelled: true,
      };
    }
    throw error;
  }
  return {
    repos: result.repos.map((repo) => ({
      ...(repo.repoId !== undefined && { repoId: repo.repoId }),
      repoName: repo.repoName,
      message: repo.message,
    })),
    skippedRepos: result.skippedRepos.map((repo) => ({
      ...(repo.repoId !== undefined && { repoId: repo.repoId }),
      repoName: repo.repoName,
      reason: repo.reason,
    })),
    failedRepos: result.failedRepos.map((repo) => ({
      ...(repo.repoId !== undefined && { repoId: repo.repoId }),
      repoName: repo.repoName,
      error: repo.error,
    })),
    ...(result.cancelled === true && { cancelled: true }),
  };
}
