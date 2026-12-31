import { realpath } from 'node:fs/promises';
import type { AgentActionToolResult } from '@canopy/agent-actions';
import type { AppAdvisorWatcherDestination } from '@canopy/desktop-shared/types';
import type {
  WatcherBotTurn,
  WatcherCreateRequest,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { holdStatedDaemonTurn } from '../approvals/stated-daemon-turns';
import { invalidWatchGitHubItems } from '../canopy-tools/definitions';
import { resolveGitHubRepositoryCandidates } from '../lib/github-repository-context';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import {
  searchAdvisorWatchers,
  setupAdvisorWatchers,
} from './advisor-watcher-tools';
import { searchWatchersSchema, watchGitHubItemsSchema } from './definitions';
import { getAppAdvisorWatcherService } from './watchers';

export const BOT_WATCH_FOLDER_CHANGED =
  "The worktree's folder isn't the one that was approved, so the command isn't watched. Call WatchCommand again to ask about it as it is now.";

const CHAT_TURN = { chatTurn: true } as const;

type LocalWatcherService = ReturnType<typeof getAppAdvisorWatcherService>;

interface BotTurnWatcherCall {
  readonly createdBy?: string;
  readonly signal: AbortSignal;
  readonly botTurn: WatcherBotTurn;
}

function requireBotChat(destination: AppAdvisorWatcherDestination): void {
  if (
    !isBotProjectId(destination.projectId) ||
    destination.delegationId !== undefined
  )
    throw new Error("Only a Bot's own chat names a Bot turn.");
}

function invalid(name: string): AgentActionToolResult {
  return { text: `Invalid arguments for ${name}.`, isError: true };
}

export async function searchBotTurnWatchers(
  search: Record<string, unknown>,
  destination: AppAdvisorWatcherDestination,
): Promise<AgentActionToolResult> {
  requireBotChat(destination);
  const parsed = searchWatchersSchema.safeParse(search);
  if (!parsed.success) return invalid('SearchWatchers');
  const result = await searchAdvisorWatchers(parsed.data, destination);
  return 'ok' in result && !result.ok
    ? {
        text: `Invalid arguments for SearchWatchers.\n${result.error}`,
        isError: true,
      }
    : { text: JSON.stringify(result, null, 2) };
}

async function samePlace(left: string, right: string): Promise<boolean> {
  const [first, second] = await Promise.all([realpath(left), realpath(right)]);
  return first === second;
}

async function createLocal(
  service: LocalWatcherService,
  request: Extract<WatcherCreateRequest, { kind: 'command' | 'wakeup' }>,
  destination: AppAdvisorWatcherDestination,
  { createdBy, signal, botTurn }: BotTurnWatcherCall,
): Promise<AgentActionToolResult> {
  if (!createdBy)
    throw new Error('A local watcher names the call that made it.');
  if (request.kind === 'wakeup') {
    const watcher = await service.createLocalWatcher(
      {
        kind: 'scheduled_wakeup',
        delaySeconds: request.delaySeconds,
        scheduledFor: '',
      },
      destination,
      createdBy,
      CHAT_TURN,
      request.followUpInstruction,
      undefined,
      { signal },
    );
    return { text: JSON.stringify({ ok: true, watcher }) };
  }
  const { target } = botTurn;
  if (target?.cwd === undefined || isBotProjectId(target.projectId))
    throw new Error('A watched command names the worktree it was approved in.');
  const { projectId, worktreeId } = target;
  const cwd = resolveWorktreeCwd(projectId, worktreeId);
  const scope = await service.captureLocalExecutionScope({
    projectId,
    worktreeId,
  });
  if (!(await samePlace(cwd, target.cwd)))
    return { text: BOT_WATCH_FOLDER_CHANGED, isError: true };
  const watcher = await service.createLocalWatcher(
    {
      kind: 'command_watch',
      command: request.command,
      intervalSeconds: request.intervalSeconds,
      maxAttempts: request.maxAttempts,
      cwd,
    },
    destination,
    createdBy,
    CHAT_TURN,
    request.followUpInstruction,
    scope,
    { signal },
  );
  return { text: JSON.stringify({ ok: true, watcher }) };
}

function create(
  request: WatcherCreateRequest,
  destination: AppAdvisorWatcherDestination,
  call: BotTurnWatcherCall,
): Promise<AgentActionToolResult> {
  const service = getAppAdvisorWatcherService();
  switch (request.kind) {
    case 'setup':
      return setupAdvisorWatchers(
        request.input,
        {
          watcherDestination: destination,
          setupWatchers: (input, context) =>
            service.setup(input, destination, {
              ...context,
              armedByAgentTurn: CHAT_TURN,
              signal: call.signal,
            }),
          setupCanonicalChatWatchers: ({ watchers }, context) =>
            service.setupCanonicalChatWatchers({
              watchers,
              destination,
              recipient: { kind: 'root' },
              ...(context?.toolUseId && {
                createdByToolUseId: context.toolUseId,
              }),
              ...CHAT_TURN,
            }),
        },
        call.createdBy,
      );
    case 'github':
      return watchGitHub(service, request.input, destination, call);
    case 'command':
    case 'wakeup':
      return createLocal(service, request, destination, call);
  }
}

async function watchGitHub(
  service: LocalWatcherService,
  rawInput: unknown,
  destination: AppAdvisorWatcherDestination,
  { createdBy, signal, botTurn }: BotTurnWatcherCall,
): Promise<AgentActionToolResult> {
  const parsed = watchGitHubItemsSchema.safeParse(rawInput);
  if (!parsed.success) return invalidWatchGitHubItems(parsed.error.issues);
  const { target } = botTurn;
  const repositoryCandidates =
    target && !isBotProjectId(target.projectId)
      ? await resolveGitHubRepositoryCandidates({
          projectId: target.projectId,
          worktreeId: target.worktreeId,
        })
      : [];
  const response = await service.watchGitHubItems(parsed.data, destination, {
    ...(createdBy !== undefined && { toolUseId: createdBy }),
    ...CHAT_TURN,
    signal,
    repositoryCandidates,
  });
  return { text: JSON.stringify(response), isError: response.ok !== true };
}

export async function createBotTurnWatcher(
  request: WatcherCreateRequest,
  destination: AppAdvisorWatcherDestination,
  call: BotTurnWatcherCall,
): Promise<AgentActionToolResult> {
  requireBotChat(destination);
  const release = holdStatedDaemonTurn(
    destination,
    'ask',
    call.botTurn.origins,
  );
  try {
    return await create(request, destination, call);
  } finally {
    release();
  }
}
