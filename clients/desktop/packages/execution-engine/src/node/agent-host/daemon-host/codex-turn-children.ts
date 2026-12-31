import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { projectCodexThreadItem } from '../../codex-runtime/thread-item-projection';
import type { CodexRuntimeEvent } from '../../codex-runtime/thread-handle';
import { withCodexUsageLimitReset } from '../../codex-runtime/usage-limit-reset';

const UNKNOWN_TURNS_MAX = 256;

export interface CodexTurnChildren {
  observe(event: CodexRuntimeEvent): readonly Record<string, unknown>[];
  lateActivity(event: CodexRuntimeEvent): readonly Record<string, unknown>[];
  knows(threadId: unknown): boolean;
  parents(): ReadonlyMap<string, string>;
  runs(threadId: unknown, turnId: unknown): boolean;
}

export interface CodexTurnChildrenOptions {
  readonly rootThreadId: string;
  readonly known?: ReadonlyMap<string, string>;
  readonly mayAdopt?: (threadId: string) => boolean;
  readonly readThread?: (threadId: string) => Promise<unknown>;
  readonly usageLimitResetsAt?: () => number | undefined;
  readonly emit: (payload: Record<string, unknown>) => void;
}

function text(value: unknown, ...keys: readonly string[]): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const found = value[key];
    if (typeof found === 'string' && found.length > 0) return found;
  }
  return undefined;
}

function spawnOf(thread: Record<string, unknown>): {
  readonly subAgent: Record<string, unknown> | undefined;
  readonly spawn: Record<string, unknown> | undefined;
} {
  const source = isRecord(thread.source) ? thread.source : {};
  const named = source.subAgent ?? source.subagent;
  const subAgent = isRecord(named) ? named : undefined;
  const spawned = subAgent?.thread_spawn ?? subAgent?.threadSpawn;
  return { subAgent, spawn: isRecord(spawned) ? spawned : undefined };
}

function parentOf(thread: Record<string, unknown>): string | undefined {
  const keys = ['parentThreadId', 'parent_thread_id'] as const;
  const { subAgent, spawn } = spawnOf(thread);
  return (
    text(subAgent, ...keys) ?? text(spawn, ...keys) ?? text(thread, ...keys)
  );
}

function shownFields(
  thread: Record<string, unknown>,
): Record<string, unknown> | null {
  const { spawn } = spawnOf(thread);
  const nickname =
    text(thread, 'agentNickname', 'agent_nickname') ??
    text(spawn, 'agent_nickname', 'agentNickname');
  const role =
    text(thread, 'agentRole', 'agent_role') ??
    text(spawn, 'agent_role', 'agentRole');
  const model = text(thread, 'model');
  const effort = text(thread, 'reasoningEffort');
  if (!nickname && !role && !model && !effort) return null;
  return {
    ...(nickname && { agent_nickname: nickname }),
    ...(role && { agent_role: role }),
    ...(model && { model }),
    ...(effort && { reasoning_effort: effort }),
    ...(isRecord(thread.source) && { source: thread.source }),
  };
}

const ADDRESSING_TOOLS: ReadonlySet<unknown> = new Set([
  'spawnAgent',
  'sendInput',
  'resumeAgent',
  'sendMessage',
  'followupTask',
]);

function addressedBy(item: unknown): readonly string[] {
  if (!isRecord(item)) return [];
  if (
    item.type === 'subAgentActivity' &&
    (item.kind === 'started' || item.kind === 'interacted')
  ) {
    const threadId = text(item, 'agentThreadId');
    return threadId ? [threadId] : [];
  }
  if (
    item.type === 'collabAgentToolCall' &&
    ADDRESSING_TOOLS.has(item.tool) &&
    Array.isArray(item.receiverThreadIds)
  )
    return item.receiverThreadIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
  return [];
}

const USAGE_FIELDS = [
  ['inputTokens', 'input_tokens'],
  ['cachedInputTokens', 'cached_input_tokens'],
  ['cacheWriteInputTokens', 'cache_write_input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['reasoningOutputTokens', 'reasoning_output_tokens'],
] as const;

function usageOf(value: unknown): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const usage: Record<string, number> = {};
  for (const [from, to] of USAGE_FIELDS) {
    const count = value[from];
    if (typeof count === 'number' && Number.isFinite(count)) usage[to] = count;
  }
  return usage;
}

export function createCodexTurnChildren({
  rootThreadId,
  known,
  mayAdopt = (): boolean => true,
  readThread,
  usageLimitResetsAt,
  emit,
}: CodexTurnChildrenOptions): CodexTurnChildren {
  const parents = new Map<string, string>(known);
  const turns = new Map<string, string>();
  const described = new Set<string>();

  const isKnown = (threadId: unknown): threadId is string =>
    typeof threadId === 'string' && parents.has(threadId);

  const started = (
    threadId: string,
    fields: Record<string, unknown> | null,
  ): Record<string, unknown> => ({
    type: 'thread.started',
    thread_id: threadId,
    parent_thread_id: parents.get(threadId),
    ...fields,
  });

  const describe = (threadId: string): void => {
    if (!readThread || described.has(threadId)) return;
    described.add(threadId);
    void readThread(threadId)
      .then((thread) => {
        const fields = isRecord(thread) ? shownFields(thread) : null;
        if (fields) emit(started(threadId, fields));
        else described.delete(threadId);
      })
      .catch(() => described.delete(threadId));
  };

  const adopt = (threadId: string, parentThreadId: string): boolean => {
    if (
      threadId === rootThreadId ||
      parents.has(threadId) ||
      (parentThreadId !== rootThreadId && !parents.has(parentThreadId))
    )
      return false;
    parents.set(threadId, parentThreadId);
    return true;
  };

  const noteTurn = (threadId: string, turnId: string): void => {
    turns.delete(threadId);
    turns.set(threadId, turnId);
    if (turns.size - parents.size <= UNKNOWN_TURNS_MAX) return;
    for (const oldest of turns.keys())
      if (!parents.has(oldest)) {
        turns.delete(oldest);
        break;
      }
  };

  const onThreadStarted = (
    params: Record<string, unknown>,
  ): Record<string, unknown>[] => {
    const { thread } = params;
    const threadId = text(thread, 'id');
    if (!isRecord(thread) || !threadId) return [];
    const parent = parentOf(thread);
    if (parent) adopt(threadId, parent);
    if (!isKnown(threadId)) return [];
    const fields = shownFields(thread);
    if (fields) described.add(threadId);
    return [started(threadId, fields)];
  };

  const itemPayloads = (
    { method, params }: CodexRuntimeEvent,
    threadId: string,
  ): Record<string, unknown>[] => {
    const item = projectCodexThreadItem(params.item);
    return item
      ? [
          {
            type: method === 'item/started' ? 'item.started' : 'item.completed',
            thread_id: threadId,
            ...(typeof params.turnId === 'string' && {
              turn_id: params.turnId,
            }),
            item,
          },
        ]
      : [];
  };

  const onItem = (
    event: CodexRuntimeEvent,
    threadId: string,
  ): Record<string, unknown>[] => {
    const { params } = event;
    const payloads =
      threadId === rootThreadId ? [] : itemPayloads(event, threadId);
    for (const child of addressedBy(params.item)) {
      if (!mayAdopt(child)) continue;
      adopt(child, threadId);
      if (isKnown(child)) describe(child);
    }
    return payloads;
  };

  const onTurnCompleted = (
    turn: Record<string, unknown>,
    threadId: string,
    turnId: string,
  ): Record<string, unknown>[] => {
    if (turns.get(threadId) === turnId) turns.delete(threadId);
    if (!isKnown(threadId)) return [];
    const routing = { thread_id: threadId, turn_id: turnId };
    if (turn.status !== 'failed')
      return [
        {
          type: 'turn.completed',
          status: turn.status === 'interrupted' ? 'interrupted' : 'completed',
          ...routing,
        },
      ];
    const error = isRecord(turn.error) ? turn.error : {};
    return [
      {
        type: 'turn.failed',
        error: withCodexUsageLimitReset(
          {
            message: text(error, 'message') ?? 'Codex turn failed',
            ...(error.codexErrorInfo != null && {
              codexErrorInfo: error.codexErrorInfo,
            }),
          },
          usageLimitResetsAt?.(),
        ),
        ...routing,
      },
    ];
  };

  return {
    knows: isKnown,
    parents: () => parents,
    lateActivity: ({ method, params }) => {
      if (
        (method !== 'item/started' && method !== 'item/completed') ||
        params.threadId !== rootThreadId ||
        !isRecord(params.item) ||
        params.item.type !== 'subAgentActivity' ||
        !isKnown(params.item.agentThreadId)
      )
        return [];
      return itemPayloads({ method, params }, rootThreadId);
    },
    runs: (threadId, turnId) =>
      isKnown(threadId) &&
      typeof turnId === 'string' &&
      turns.get(threadId) === turnId,
    observe: (event) => {
      const { method, params } = event;
      if (method === 'thread/started') return onThreadStarted(params);
      const threadId = text(params, 'threadId');
      if (!threadId) return [];
      const isItem = method === 'item/started' || method === 'item/completed';
      if (isItem && (threadId === rootThreadId || isKnown(threadId)))
        return onItem(event, threadId);
      if (threadId === rootThreadId) return [];
      const turnId = text(params.turn, 'id');
      if (method === 'turn/started' && turnId) {
        noteTurn(threadId, turnId);
        if (!isKnown(threadId)) return [];
        describe(threadId);
        return [{ type: 'turn.started', thread_id: threadId, turn_id: turnId }];
      }
      if (method === 'turn/completed' && turnId && isRecord(params.turn))
        return onTurnCompleted(params.turn, threadId, turnId);
      if (method === 'thread/tokenUsage/updated' && isKnown(threadId)) {
        const { tokenUsage } = params;
        const total = isRecord(tokenUsage) ? usageOf(tokenUsage.total) : null;
        const last = isRecord(tokenUsage) ? usageOf(tokenUsage.last) : null;
        const usedIn = text(params, 'turnId');
        return total && last && usedIn
          ? [
              {
                type: 'thread.subagent_token_usage.updated',
                thread_id: threadId,
                turn_id: usedIn,
                total,
                last,
              },
            ]
          : [];
      }
      return [];
    },
  };
}
