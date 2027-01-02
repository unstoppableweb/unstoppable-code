import { runAgentHostRead, runAgentHostWrite } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_CHAT_INGEST_GRANT,
  type CanopySchemaOutput,
  type CoreChatTerminalInputGetResultSchema,
} from '@canopy/protocol/canopy-core';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { chatKey } from '../terminal/claude-terminal-keys';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_CHAT_TURN_ORIGIN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export interface ChatTurnOriginTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type RetainedTerminalPromptInput = NonNullable<
  CanopySchemaOutput<typeof CoreChatTerminalInputGetResultSchema>['input']
>;

const daemonRouted = (): boolean =>
  resolveDaemonChatRoute(DAEMON_CHAT_TURN_ORIGIN_PLATFORMS)() === 'daemon';

const session = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-turn-origin', [
    CORE_CHAT_INGEST_GRANT,
  ]);

async function daemonScopeOf({
  projectId,
  worktreeId,
  chatId,
}: ChatTurnOriginTarget): Promise<{ projectId: string; worktreeId: string }> {
  if (projectId !== STANDALONE_CHAT_PROJECT_ID)
    return { projectId, worktreeId };
  const home = canonicalDaemonRoutedChatScope({
    workspaceId: projectId,
    worktreeId,
  });
  const { resolveWorkEntryForChat } =
    await import('../lib/cowork-work-entries');
  const owner = await resolveWorkEntryForChat(home.workspaceId, chatId);
  return {
    projectId: home.workspaceId,
    worktreeId: owner.entryId ?? owner.archivedInEntryId ?? home.worktreeId,
  };
}

function withinBudget<T>(work: Promise<T>, budget: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const miss = (): void =>
      reject(new Error('core-daemon did not answer in time.'));
    if (budget.aborted) miss();
    else budget.addEventListener('abort', miss, { once: true });
    void work
      .then(resolve, reject)
      .finally(() => budget.removeEventListener('abort', miss));
  });
}

const TURN_ORIGIN_READ_BUDGET_MS = 5_000;

export async function readChatTurnRemote(
  target: ChatTurnOriginTarget,
  inProcess: () => Promise<boolean>,
  signal?: AbortSignal,
  localTurnRuns: () => boolean = () => false,
): Promise<boolean> {
  if (!daemonRouted()) return inProcess();
  signal?.throwIfAborted();
  const budget = new AbortController();
  const stop = (): void => budget.abort();
  const timer = setTimeout(stop, TURN_ORIGIN_READ_BUDGET_MS);
  signal?.addEventListener('abort', stop, { once: true });
  const read = async (): Promise<boolean> => {
    const scope = await daemonScopeOf(target);
    const { remote, waitingOnly } = await runAgentHostRead({
      operation: 'core.chat.turnOrigin.get',
      daemon: async (attempt) => {
        const client = await session();
        attempt.markReached();
        return client.query(
          'core.chat.turnOrigin.get',
          { scope, chatId: target.chatId },
          { signal: budget.signal },
        );
      },
    });
    return remote === true && waitingOnly === true ? !localTurnRuns() : remote;
  };
  try {
    return await withinBudget(read(), budget.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

export const TERMINAL_PROMPT_DAEMON_BUDGET_MS = 2_000;

const TERMINAL_PROMPT_SETTLE_MS = 30_000;

const committing = new Map<string, Promise<void>>();

const resolving = new Map<string, Promise<void>>();

function inOrder<T>(
  queue: Map<string, Promise<void>>,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const work = (queue.get(key) ?? Promise.resolve()).then(run);
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  queue.set(key, settled);
  void settled.then(() => {
    if (queue.get(key) === settled) queue.delete(key);
  });
  return work;
}

export async function readRetainedTerminalPromptInput(
  target: ChatTurnOriginTarget,
  inputId: string,
  budget: AbortSignal,
): Promise<RetainedTerminalPromptInput | undefined> {
  const read = async (): Promise<RetainedTerminalPromptInput | undefined> => {
    const scope = await daemonScopeOf(target);
    const { input } = await runAgentHostRead({
      operation: 'core.chat.terminalInput.get',
      daemon: async (attempt) => {
        const client = await session();
        attempt.markReached();
        return client.query(
          'core.chat.terminalInput.get',
          { scope, chatId: target.chatId, inputId },
          { signal: budget },
        );
      },
    });
    return input ?? undefined;
  };
  return withinBudget(read(), budget);
}

export async function commitTerminalPromptOrigin(
  target: ChatTurnOriginTarget,
  prompt: {
    readonly promptId: string;
    readonly remote: boolean;
    readonly startsTurn: boolean;
  },
  budget: AbortSignal,
  inProcess: () => Promise<void>,
): Promise<void> {
  if (!daemonRouted()) return inProcess();
  const { chatId } = target;
  const { workspaceId } = canonicalDaemonRoutedChatScope({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
  });
  const lookup = inOrder(
    resolving,
    JSON.stringify([workspaceId, chatId]),
    () => {
      budget.throwIfAborted();
      return withinBudget(daemonScopeOf(target), budget);
    },
  );
  const work = lookup.then((scope) => {
    const stored = { ...scope, chatId };
    return inOrder(committing, chatKey(stored), async () => {
      budget.throwIfAborted();
      await sendTerminalPromptOrigin(stored, prompt, budget);
    });
  });
  return withinBudget(work, budget);
}

async function sendTerminalPromptOrigin(
  target: ChatTurnOriginTarget,
  prompt: {
    readonly promptId: string;
    readonly remote: boolean;
    readonly startsTurn: boolean;
  },
  budget: AbortSignal,
): Promise<void> {
  const { chatId, ...scope } = target;
  await runAgentHostWrite({
    operation: 'core.chat.terminalPrompt.observe',
    daemon: async (attempt) => {
      const client = await withinBudget(session(), budget);
      budget.throwIfAborted();
      attempt.markReached();
      attempt.markDispatched();
      return client.instruction(
        'core.chat.terminalPrompt.observe',
        {
          scope,
          chatId,
          promptId: prompt.promptId,
          remote: prompt.remote,
          startsTurn: prompt.startsTurn,
          _meta: {
            idempotencyKey: `terminal-prompt:${chatId}:${prompt.promptId}`,
          },
        },
        { signal: AbortSignal.timeout(TERMINAL_PROMPT_SETTLE_MS) },
      );
    },
  });
}
