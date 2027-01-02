import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  invalidAgentActionArguments,
  type AgentActionToolResult,
} from '@canopy/agent-actions';
import {
  WatcherJsonObjectSchema,
  type WatcherAgentOwnerOutcome,
  type WatcherBotTurn,
  type WatcherCreateRequest,
  type WatcherRecipient,
  type WatcherReport,
} from '@canopy/protocol/canopy-core';
import {
  parseBotModeOrigins,
  type BotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { AppAdvisorWatcherDestination } from '@canopy/desktop-shared/types';
import type { DesktopDomainAdapter } from './desktop-runtime';
import {
  createWatcherInDaemon,
  deleteWatchersInDaemon,
  listWatchersInDaemon,
} from '../lib/daemon-watcher-store-route';
import { withBackgroundRefusalAsToolError } from '../services/background-execution-refusal';
import { guardBotEntry } from '../bots/bot-entry-guard';

type ToolReport = AgentActionToolResult & {
  failure?: { code: string; message: string };
};

export interface CoreWatcherHost {
  list(
    search: Record<string, unknown>,
    destination: AppAdvisorWatcherDestination,
    botTurn?: true,
  ): Promise<ToolReport>;
  create(
    request: WatcherCreateRequest,
    destination: AppAdvisorWatcherDestination,
    call: {
      createdBy?: string;
      signal: AbortSignal;
      chatTurn: boolean;
      botTurn?: WatcherBotTurn;
    },
  ): Promise<ToolReport>;
  delete(
    watcherIds: string[],
    destination: AppAdvisorWatcherDestination,
    signal?: AbortSignal,
  ): Promise<ToolReport>;
}

export interface CoreWatcherDirectories {
  chat(
    workspaceId: string,
    worktreeId: string,
    repoId: string | undefined,
  ): Promise<string>;
  delegate(
    scope: { projectId: string; worktreeId: string; chatId: string },
    delegationId: string,
  ): Promise<string | undefined>;
}

const desktopWatcherDirectories: CoreWatcherDirectories = {
  chat: async (workspaceId, worktreeId, repoId) =>
    (await import('../lib/resolve-worktree')).resolveWorktreeCwd(
      workspaceId,
      worktreeId,
      repoId,
    ),
  delegate: async (scope, delegationId) =>
    (
      await import('../agents/delegation/service')
    ).managedDelegationWorkingDirectory(scope, delegationId),
};

export async function resolveWatcherDirectory(
  destination: AppAdvisorWatcherDestination,
  repoId: string | undefined,
  directories: CoreWatcherDirectories = desktopWatcherDirectories,
): Promise<string> {
  const directory = await resolveUnguardedWatcherDirectory(
    destination,
    repoId,
    directories,
  );
  await guardBotEntry(destination.projectId, [directory]);
  return directory;
}

async function resolveUnguardedWatcherDirectory(
  destination: AppAdvisorWatcherDestination,
  repoId: string | undefined,
  directories: CoreWatcherDirectories,
): Promise<string> {
  if (destination.delegationId === undefined)
    return directories.chat(
      destination.projectId,
      destination.worktreeId,
      repoId,
    );
  const directory = await directories.delegate(
    {
      projectId: destination.projectId,
      worktreeId: destination.worktreeId,
      chatId: destination.chatId,
    },
    destination.delegationId,
  );
  if (directory === undefined)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.initiatedWork.watcher.unavailable',
      message: 'This delegated task has no live run on this host.',
      retry: { kind: 'never' },
    });
  return directory;
}

function invalidRequest(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function namedBots(
  { origins, target }: WatcherBotTurn,
  { delegationId }: AppAdvisorWatcherDestination,
): BotModeOrigins {
  const named =
    origins.kind === 'set'
      ? parseBotModeOrigins(origins.origins)
      : { kind: 'garbled' as const };
  if (
    named.kind !== 'set' ||
    named.origins.length === 0 ||
    target !== undefined ||
    delegationId !== undefined
  )
    throw invalidRequest('The Bots behind this turn are not known.');
  return named.origins;
}

const desktopWatcherHost: CoreWatcherHost = {
  list: async (search, destination, botTurn) => {
    if (botTurn)
      return (
        await import('../app-advisor/bot-turn-watchers')
      ).searchBotTurnWatchers(search, destination);
    const [{ searchWatchersFor }, { searchWatchersSchema }] = await Promise.all(
      [
        import('../agent-actions/desktop-watcher-port'),
        import('../canopy-tools/definitions'),
      ],
    );
    const input = searchWatchersSchema.safeParse(search);
    return input.success
      ? searchWatchersFor(input.data, destination)
      : invalidAgentActionArguments('SearchWatchers');
  },
  create: async (request, destination, call) => {
    const { botTurn } = call;
    if (botTurn && isBotProjectId(destination.projectId))
      return (
        await import('../app-advisor/bot-turn-watchers')
      ).createBotTurnWatcher(request, destination, { ...call, botTurn });
    const armed = {
      signal: call.signal,
      chatTurn: call.chatTurn,
      ...(botTurn && { startedByBots: namedBots(botTurn, destination) }),
    };
    const port = await import('../agent-actions/desktop-watcher-port');
    switch (request.kind) {
      case 'setup': {
        const { setupWatchersSchema } =
          await import('../canopy-tools/definitions');
        const input = setupWatchersSchema.safeParse(request.input);
        if (!input.success)
          return invalidAgentActionArguments(
            'SetupWatchers',
            input.error.issues
              .filter((issue) => issue.code === 'custom')
              .map((issue) => issue.message),
          );
        return port.setupWatchersFor(input.data, destination, {
          ...(call.createdBy ? { toolUseId: call.createdBy } : {}),
          ...armed,
        });
      }
      case 'github': {
        const { invalidWatchGitHubItems, watchGitHubItemsSchema } =
          await import('../canopy-tools/definitions');
        const input = watchGitHubItemsSchema.safeParse(request.input);
        if (!input.success) return invalidWatchGitHubItems(input.error.issues);
        return port.watchGitHubItemsFor(input.data, destination, {
          ...(call.createdBy ? { toolUseId: call.createdBy } : {}),
          ...armed,
          repositoryCwd: await resolveWatcherDirectory(
            destination,
            request.repoId,
          ),
        });
      }
      case 'command':
      case 'wakeup':
        if (!call.createdBy)
          throw invalidRequest('A local watcher names the call that made it.');
        return port.createLocalWatcherFor(
          request.kind === 'command'
            ? {
                kind: 'command_watch',
                command: request.command,
                intervalSeconds: request.intervalSeconds,
                maxAttempts: request.maxAttempts,
                cwd: await resolveWatcherDirectory(destination, request.repoId),
              }
            : {
                kind: 'scheduled_wakeup',
                delaySeconds: request.delaySeconds,
                scheduledFor: '',
              },
          destination,
          {
            toolUseId: call.createdBy,
            ...(request.followUpInstruction !== undefined
              ? { followUpInstruction: request.followUpInstruction }
              : {}),
            ...armed,
          },
        );
    }
  },
  delete: async (watcherIds, destination, signal) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const { deleteWatchersFor } =
      await import('../agent-actions/desktop-watcher-port');
    const { deleteWatchersInputSchema } =
      await import('@canopy/agent-actions/tools/watchers');
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const input = deleteWatchersInputSchema.safeParse({ watcherIds });
    return input.success
      ? deleteWatchersFor(input.data, destination)
      : invalidAgentActionArguments('DeleteWatchers');
  },
};

function destinationOf(
  recipient: WatcherRecipient,
): AppAdvisorWatcherDestination {
  return {
    projectId: recipient.workspaceId,
    worktreeId: recipient.worktreeId,
    chatId: recipient.chatId,
    ...(recipient.delegation
      ? {
          delegationId: recipient.delegation.delegationId,
          ...(recipient.delegation.description
            ? { delegationDescription: recipient.delegation.description }
            : {}),
          ...(recipient.delegation.depth !== undefined
            ? { delegationDepth: recipient.delegation.depth }
            : {}),
        }
      : {}),
  };
}

function report(result: ToolReport): WatcherReport {
  return {
    accepted: result.isError !== true,
    report: result.text,
    ...(result.failure ? { failure: result.failure } : {}),
  };
}

function toWatcherAgentOwnerOutcome(error: unknown): WatcherAgentOwnerOutcome {
  if (error instanceof CanopyOperationError) {
    const kind =
      error.payload.kind === 'invalid_argument' ||
      error.payload.kind === 'failed_precondition' ||
      error.payload.kind === 'permission_denied' ||
      error.payload.kind === 'unavailable'
        ? error.payload.kind
        : 'internal';
    const code =
      error.payload.code === 'core.initiatedWork.watcher.unavailable'
        ? error.payload.code
        : undefined;
    return {
      status: 'error',
      kind,
      ...(code ? { code } : {}),
      message:
        error.payload.message.slice(0, 4_096) || 'Watcher request failed.',
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    status: 'error',
    kind: 'internal',
    message: message.slice(0, 4_096) || 'Watcher request failed.',
  };
}

function parseJsonRecord(
  json: string,
): Extract<WatcherCreateRequest, { kind: 'setup' }>['input'] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw invalidRequest('The watcher request is not valid for its tool.');
  }
  const result = WatcherJsonObjectSchema.safeParse(value);
  if (!result.success) {
    throw invalidRequest('The watcher request is not valid for its tool.');
  }
  return result.data;
}

export async function executeDesktopWatcherAgentList(
  request: {
    readonly recipient: WatcherRecipient;
    readonly searchJson: string;
    readonly botTurn?: true;
  },
  signal: AbortSignal,
  host: CoreWatcherHost = desktopWatcherHost,
): Promise<WatcherAgentOwnerOutcome> {
  try {
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const search = parseJsonRecord(request.searchJson);
    return {
      status: 'ok',
      report: report(
        await host.list(
          search,
          destinationOf(request.recipient),
          request.botTurn,
        ),
      ),
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return toWatcherAgentOwnerOutcome(error);
  }
}

export async function executeDesktopWatcherAgentCreate(
  request: {
    readonly recipient: WatcherRecipient;
    readonly request:
      | { readonly kind: 'setup'; readonly inputJson: string }
      | {
          readonly kind: 'github';
          readonly inputJson: string;
          readonly repoId?: string;
        }
      | Extract<WatcherCreateRequest, { kind: 'command' | 'wakeup' }>;
    readonly createdBy?: string;
    readonly chatTurn: boolean;
    readonly botTurn?: WatcherBotTurn;
  },
  signal: AbortSignal,
  host: CoreWatcherHost = desktopWatcherHost,
): Promise<WatcherAgentOwnerOutcome> {
  try {
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const decoded: WatcherCreateRequest =
      request.request.kind === 'setup'
        ? {
            kind: 'setup',
            input: parseJsonRecord(request.request.inputJson),
          }
        : request.request.kind === 'github'
          ? {
              kind: 'github',
              input: parseJsonRecord(request.request.inputJson),
              ...(request.request.repoId !== undefined
                ? { repoId: request.request.repoId }
                : {}),
            }
          : request.request;
    const result = await withBackgroundRefusalAsToolError(() =>
      host.create(decoded, destinationOf(request.recipient), {
        ...(request.createdBy ? { createdBy: request.createdBy } : {}),
        signal,
        chatTurn: request.chatTurn,
        ...(request.botTurn && { botTurn: request.botTurn }),
      }),
    );
    return { status: 'ok', report: report(result) };
  } catch (error) {
    if (signal.aborted) throw error;
    return toWatcherAgentOwnerOutcome(error);
  }
}

export async function executeDesktopWatcherAgentDelete(
  request: {
    readonly recipient: WatcherRecipient;
    readonly watcherIds: readonly string[];
  },
  signal: AbortSignal,
  host: CoreWatcherHost = desktopWatcherHost,
): Promise<WatcherAgentOwnerOutcome> {
  try {
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError');
    }
    return {
      status: 'ok',
      report: report(
        await host.delete(
          [...request.watcherIds],
          destinationOf(request.recipient),
          signal,
        ),
      ),
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return toWatcherAgentOwnerOutcome(error);
  }
}

export function createCoreWatcherAdapter(
  host?: CoreWatcherHost,
): DesktopDomainAdapter {
  if (host === undefined) {
    return {
      queries: {
        'core.initiatedWork.watcher.list': (params, context) =>
          listWatchersInDaemon(params, context.signal),
      },
      instructions: {
        'core.initiatedWork.watcher.create': (params, context) =>
          createWatcherInDaemon(
            params,
            context.metadata.idempotencyKey ?? params._meta.idempotencyKey,
            context.signal,
            context.markDispatched,
          ),
        'core.initiatedWork.watcher.delete': (params, context) =>
          deleteWatchersInDaemon(
            params,
            context.metadata.idempotencyKey ?? params._meta.idempotencyKey,
            context.signal,
            context.markDispatched,
          ),
      },
    };
  }
  const reusedError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'conflict',
      message: 'This idempotency key was used with other parameters.',
      retry: { kind: 'never' },
    });
  const creates = new KeyedOutcomes<WatcherReport>({ reusedError });
  const deletes = new KeyedOutcomes<WatcherReport>({ reusedError });
  return {
    queries: {
      'core.initiatedWork.watcher.list': async (params) =>
        report(await host.list(params.search, destinationOf(params.recipient))),
    },
    instructions: {
      'core.initiatedWork.watcher.create': (params, context) =>
        creates.run(context, params, async () =>
          report(
            await withBackgroundRefusalAsToolError(() =>
              host.create(params.request, destinationOf(params.recipient), {
                ...(params.createdBy ? { createdBy: params.createdBy } : {}),
                signal: context.signal,
                chatTurn: params.chatTurn === true,
              }),
            ),
          ),
        ),
      'core.initiatedWork.watcher.delete': (params, context) =>
        deletes.run(context, params, async () =>
          report(
            await host.delete(
              params.watcherIds,
              destinationOf(params.recipient),
            ),
          ),
        ),
    },
  };
}
