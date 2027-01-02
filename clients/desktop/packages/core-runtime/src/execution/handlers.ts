import {
  CORE_EXECUTION_LIMITS,
  CoreExecutionItemSchema,
  type CANOPY_STREAM_DEFINITIONS,
  type CanopyQueryHandlerMap,
  type CoreExecutionFamilyStatus,
  type CoreExecutionItem,
  type CoreExecutionChatTurns,
  type CoreExecutionStatus,
  type CoreExecutionStatusGetResult,
} from '@canopy/protocol/canopy-core';

import type {
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
} from '../runtime/types';
import type { ExecutionAccounting } from './accounting';
import type {
  ExecutionAccountingSnapshot,
  ExecutionFamily,
  ExecutionFamilyStatus,
  ExecutionResourceItem,
} from './types';

type ExecutionQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  'core.execution.status.get'
>;
type ExecutionStreamHandlers = Pick<
  CanopyDispatcherStreamHandlerMap<typeof CANOPY_STREAM_DEFINITIONS>,
  'core.execution.status.events'
>;

export interface CoreExecutionHandlers {
  queries: ExecutionQueryHandlers;
  streams: ExecutionStreamHandlers;
}

export interface ExecutionStatusView<TMetadata extends { type: string }> {
  project(
    snapshot: ExecutionAccountingSnapshot<TMetadata>,
  ): ExecutionAccountingSnapshot<TMetadata>;
  subscribe(onChange: () => void): () => void;
}

export interface ExecutionChatTurnCount {
  current(): CoreExecutionChatTurns | undefined;
  subscribe(listener: () => void): () => void;
}

export interface CoreExecutionHandlerOptions<
  TMetadata extends { type: string },
> {
  readonly observeRead?: (
    snapshot: ExecutionAccountingSnapshot<TMetadata>,
  ) => void;
  readonly view?: ExecutionStatusView<TMetadata>;
  readonly chatTurns?: ExecutionChatTurnCount;
}

function bounded(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value;
}

function fingerprint(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x811c9dc5) >>> 0;
  }
  return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
}

function boundedId(value: string): string {
  if (value.length <= CORE_EXECUTION_LIMITS.id) return value;
  const suffix = `~${fingerprint(value)}`;
  return `${value.slice(0, CORE_EXECUTION_LIMITS.id - suffix.length)}${suffix}`;
}

function metric(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function count(value: number): number {
  return Math.round(metric(value));
}

function isWireTimestamp(value: string): boolean {
  return CoreExecutionItemSchema.shape.startedAt.safeParse(value).success;
}

function flattenItems<TMetadata extends { type: string }>(
  items: readonly ExecutionResourceItem<TMetadata>[],
  parentId: string | undefined,
  into: CoreExecutionItem[],
): CoreExecutionItem[] {
  for (const item of items) {
    into.push({
      id: boundedId(item.id),
      ...(parentId !== undefined ? { parentId: boundedId(parentId) } : {}),
      kind: item.kind,
      groupId: item.groupId,
      label: bounded(item.label, CORE_EXECUTION_LIMITS.label),
      ...(item.pid !== undefined ? { pid: item.pid } : {}),
      ...(item.ppid !== undefined ? { ppid: item.ppid } : {}),
      ...(item.processGroupId !== undefined
        ? { processGroupId: item.processGroupId }
        : {}),
      cpuPercent: metric(item.cpuPercent),
      memoryRssBytes: metric(item.memoryRssBytes),
      processCount: count(item.processCount),
      ...(item.startedAt !== undefined && isWireTimestamp(item.startedAt)
        ? { startedAt: item.startedAt }
        : {}),
      status: item.status,
      ...(item.metadata?.type
        ? {
            metadataType: bounded(
              item.metadata.type,
              CORE_EXECUTION_LIMITS.metadataType,
            ),
          }
        : {}),
    });
    flattenItems(item.children ?? [], item.id, into);
  }
  return into;
}

function familyStatusOf(
  status: ExecutionFamilyStatus,
): CoreExecutionFamilyStatus {
  return {
    active: count(status.active),
    pending: count(status.pending),
    maxActive: status.maxActive === null ? null : count(status.maxActive),
    blocked: status.blocked,
  };
}

export function coreExecutionStatus<TMetadata extends { type: string }>(
  snapshot: ExecutionAccountingSnapshot<TMetadata>,
  families: Readonly<Record<ExecutionFamily, ExecutionFamilyStatus>>,
  memoryGuardBlocked: boolean,
): CoreExecutionStatus {
  return {
    sampledAt: snapshot.sampledAt,
    cpuPercent: metric(snapshot.cpuPercent),
    memoryRssBytes: metric(snapshot.memoryRssBytes),
    processCount: count(snapshot.processCount),
    pressure: {
      level: snapshot.pressure.level,
      reasons: snapshot.pressure.reasons.map((reason) =>
        bounded(reason, CORE_EXECUTION_LIMITS.reason),
      ),
      warningMemoryBytes: metric(snapshot.pressure.warningMemoryBytes),
      criticalMemoryBytes: metric(snapshot.pressure.criticalMemoryBytes),
    },
    groups: snapshot.groups.map((group) => ({
      id: group.id,
      label: bounded(group.label, CORE_EXECUTION_LIMITS.label),
      cpuPercent: metric(group.cpuPercent),
      memoryRssBytes: metric(group.memoryRssBytes),
      processCount: count(group.processCount),
      items: flattenItems(group.items, undefined, []),
    })),
    families: {
      pipeline: familyStatusOf(families.pipeline),
      script: familyStatusOf(families.script),
      terminal: familyStatusOf(families.terminal),
    },
    memoryGuardBlocked,
    ...(snapshot.error !== undefined
      ? { error: bounded(snapshot.error, CORE_EXECUTION_LIMITS.error) }
      : {}),
  };
}

export function createCoreExecutionHandlers<TMetadata extends { type: string }>(
  accounting: ExecutionAccounting<TMetadata>,
  options: CoreExecutionHandlerOptions<TMetadata> = {},
): CoreExecutionHandlers {
  const view = (
    snapshot: ExecutionAccountingSnapshot<TMetadata>,
  ): ExecutionAccountingSnapshot<TMetadata> =>
    options.view ? options.view.project(snapshot) : snapshot;
  const withChatTurns = (
    status: CoreExecutionStatus,
    asked: true | undefined,
  ): CoreExecutionStatus => {
    const chatTurns = asked && options.chatTurns?.current();
    return chatTurns ? { ...status, chatTurns } : status;
  };
  return {
    queries: {
      'core.execution.status.get': async (
        params,
      ): Promise<CoreExecutionStatusGetResult> => {
        const snapshot = await accounting.currentSnapshot();
        options.observeRead?.(snapshot);
        return {
          status: withChatTurns(
            coreExecutionStatus(
              view(snapshot),
              accounting.familyStatus(),
              accounting.isMemoryGuardBlocked(),
            ),
            params.chatTurns,
          ),
        };
      },
    },
    streams: {
      'core.execution.status.events': (
        params,
        _context,
        sink,
      ): Promise<(() => void) | void> => {
        const opened = sink.emit({
          status: withChatTurns(
            coreExecutionStatus(
              view(accounting.getSnapshot()),
              accounting.familyStatus(),
              accounting.isMemoryGuardBlocked(),
            ),
            params.chatTurns,
          ),
        });
        if (opened === null) return Promise.resolve();
        let unsubscribeSamples = (): void => undefined;
        let unsubscribeView = (): void => undefined;
        let unsubscribeChatTurns = (): void => undefined;
        const unsubscribe = (): void => {
          unsubscribeSamples();
          unsubscribeView();
          unsubscribeChatTurns();
        };
        const send = (
          snapshot: ExecutionAccountingSnapshot<TMetadata>,
          live = false,
        ): void => {
          const status = coreExecutionStatus(
            view(snapshot),
            live ? accounting.familyStatus() : snapshot.families,
            live
              ? accounting.isMemoryGuardBlocked()
              : snapshot.memoryGuardBlocked,
          );
          if (
            sink.emit({ status: withChatTurns(status, params.chatTurns) }) ===
            null
          )
            unsubscribe();
        };
        unsubscribeSamples = accounting.subscribe(send);
        if (options.view)
          unsubscribeView = options.view.subscribe((): void =>
            send(accounting.getSnapshot(), true),
          );
        if (params.chatTurns && options.chatTurns)
          unsubscribeChatTurns = options.chatTurns.subscribe((): void =>
            send(accounting.getSnapshot(), true),
          );
        return Promise.resolve(unsubscribe);
      },
    },
  };
}
