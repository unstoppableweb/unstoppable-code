import { randomUUID } from 'node:crypto';
import { invalidAgentActionArguments } from '@canopy/agent-actions/tools/definition';
import {
  WatcherCreateRequestSchema,
  WatcherDeleteParamsSchema,
  WatcherJsonObjectSchema,
  type CanopyJsonValue,
  type WatcherCreateRequest,
  type WatcherReport,
} from '@canopy/protocol/canopy-core';
import type { CanopyInjectedToolKey } from '../../lib/canopy-injected-tools';
import type {
  CanopyToolExecutorContext,
  CanopyToolTextResult,
} from './executor-ports';
import { watchCommandSchema } from './input-schemas';

const CANOPY_TOOL_WATCHER_KEYS = [
  'watch_command',
  'schedule_wakeup',
  'watch_github_items',
  'setup_watchers',
  'search_watchers',
  'delete_watchers',
] as const satisfies readonly CanopyInjectedToolKey[];

type CanopyToolWatcherKey = (typeof CANOPY_TOOL_WATCHER_KEYS)[number];

export function canopyToolWatcherKey(
  key: CanopyInjectedToolKey,
): CanopyToolWatcherKey | undefined {
  return CANOPY_TOOL_WATCHER_KEYS.find((candidate) => candidate === key);
}

export interface CanopyToolWatcherCall {
  toolUseId?: string;
  invocationId?: string;
  signal?: AbortSignal;
}

export interface CanopyToolWatcherPort {
  readonly repoId?: string;
  list(search: object, signal?: AbortSignal): Promise<WatcherReport>;
  create(
    request: WatcherCreateRequest,
    call: CanopyToolWatcherCall,
  ): Promise<WatcherReport>;
  delete(
    watcherIds: readonly string[],
    call: CanopyToolWatcherCall,
  ): Promise<WatcherReport>;
}

export function watcherRequestJson(
  value: object,
): Record<string, CanopyJsonValue> {
  return WatcherJsonObjectSchema.parse(JSON.parse(JSON.stringify(value)));
}

export function watcherToolResult(report: WatcherReport): CanopyToolTextResult {
  return report.accepted
    ? { text: report.report }
    : { text: report.report, isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Issue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

function invalidLocalWatcher(
  key: 'watch_command' | 'schedule_wakeup',
  issues: readonly Issue[],
): CanopyToolTextResult {
  return invalidAgentActionArguments(
    key,
    issues.map(
      ({ path, message }) => `${path.map(String).join('.')}: ${message}`,
    ),
  );
}

function localRequest(
  key: 'watch_command' | 'schedule_wakeup',
  rawArgs: unknown,
  repoId: string | undefined,
): WatcherCreateRequest | CanopyToolTextResult {
  if (key === 'watch_command') {
    const parsed = watchCommandSchema.safeParse(rawArgs);
    return parsed.success
      ? {
          kind: 'command',
          ...parsed.data,
          ...(repoId !== undefined && { repoId }),
        }
      : invalidLocalWatcher(key, parsed.error.issues);
  }
  if (!isRecord(rawArgs) || 'kind' in rawArgs)
    return invalidAgentActionArguments(key);
  const parsed = WatcherCreateRequestSchema.safeParse({
    ...rawArgs,
    kind: 'wakeup',
  });
  return parsed.success
    ? parsed.data
    : invalidLocalWatcher(key, parsed.error.issues);
}

async function createLocalWatcher(
  key: 'watch_command' | 'schedule_wakeup',
  rawArgs: unknown,
  port: CanopyToolWatcherPort,
  call: CanopyToolWatcherCall,
): Promise<CanopyToolTextResult> {
  const request = localRequest(key, rawArgs, port.repoId);
  if ('text' in request) return request;
  try {
    return watcherToolResult(
      await port.create(request, {
        ...call,
        toolUseId: call.toolUseId ?? randomUUID(),
      }),
    );
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

export async function executeCanopyToolWatcher(
  key: CanopyToolWatcherKey,
  rawArgs: unknown,
  port: CanopyToolWatcherPort,
  context?: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  const call: CanopyToolWatcherCall = {
    ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
    ...(context?.invocationId ? { invocationId: context.invocationId } : {}),
    ...(context?.signal ? { signal: context.signal } : {}),
  };
  if (key === 'watch_command' || key === 'schedule_wakeup')
    return createLocalWatcher(key, rawArgs, port, call);
  const input = isRecord(rawArgs) ? rawArgs : undefined;
  switch (key) {
    case 'watch_github_items':
      if (!input) return invalidAgentActionArguments('WatchGitHubItems');
      return watcherToolResult(
        await port.create(
          {
            kind: 'github',
            input: watcherRequestJson(input),
            ...(port.repoId !== undefined && { repoId: port.repoId }),
          },
          call,
        ),
      );
    case 'setup_watchers':
      if (!input) return invalidAgentActionArguments('SetupWatchers');
      return watcherToolResult(
        await port.create(
          { kind: 'setup', input: watcherRequestJson(input) },
          call,
        ),
      );
    case 'search_watchers':
      if (!input) return invalidAgentActionArguments('SearchWatchers');
      return watcherToolResult(await port.list(input, call.signal));
    case 'delete_watchers': {
      if (!input) return invalidAgentActionArguments('DeleteWatchers');
      const { watcherIds, ...others } = input;
      const ids =
        WatcherDeleteParamsSchema.shape.watcherIds.safeParse(watcherIds);
      return ids.success && Object.keys(others).length === 0
        ? watcherToolResult(await port.delete(ids.data, call))
        : invalidAgentActionArguments('DeleteWatchers');
    }
  }
}
