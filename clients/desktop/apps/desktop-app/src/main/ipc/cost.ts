import { randomUUID } from 'node:crypto';
import {
  BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  COST_GRANTS,
  CostChatGetResultSchema,
  CostChatRequestSchema,
  CostIndexRefreshParamsSchema,
  CostIndexRefreshResultSchema,
  CostPipelineRunGetResultSchema,
  CostPipelineRunRequestSchema,
  CostOperationErrorDetailsSchema,
  CostScopeGetResultSchema,
  CostScopeRefSchema,
  CostScopeRequestSchema,
  CostUpdatedEventSchema,
  CostRefreshRequestSchema,
  type CanopyCallerDescriptor,
  type CanopyQueryParams,
} from '@canopy/protocol/canopy-core';
import {
  type CostChatView,
  type CostRefreshReceipt,
  type CostScopeRef,
  type CostScopeView,
  type CostViewResult,
  type CostUpdatedEvent,
  type PipelineRunCostView,
  costScopeKey,
} from '@canopy/protocol/cost-view';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { validateId } from '../lib/validation';
import { sendToWebContents } from '../lib/web-contents-send';
import {
  dropCostScopeWatches,
  isCostScopeWatched,
  onCostUpdated,
  unwatchCostScope,
  watchCostScope,
} from '../cost-index/events';
import type { DesktopIpcCallerResolver } from './file-tree';
import { onIpcMessage, registerIpcHandler } from './register';

type CostDispatcher = Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;

function invalidInput(message: string): CostViewResult<never> {
  return { status: 'error', reason: 'INVALID_INPUT', message };
}

function costViewError(
  error: unknown,
  fallbackMessage: string,
): CostViewResult<never> {
  if (error instanceof CanopyOperationError) {
    const details = CostOperationErrorDetailsSchema.safeParse(
      error.payload.details,
    );
    if (details.success) {
      const { reason } = details.data;
      return reason === 'no_scope' || reason === 'runtime_unavailable'
        ? { status: 'unavailable', reason }
        : { status: 'error', reason, message: error.payload.message };
    }
  }
  return { status: 'error', reason: 'UNKNOWN', message: fallbackMessage };
}

async function runCostView<Value>(
  run: () => Promise<unknown>,
  schema: { parse(value: unknown): Value },
  fallbackMessage: string,
): Promise<CostViewResult<Value>> {
  try {
    return { status: 'ok', value: schema.parse(await run()) };
  } catch (error) {
    return costViewError(error, fallbackMessage);
  }
}

function idsAreValid(
  scope: CostScopeRef,
  ids: readonly string[] = [],
): boolean {
  try {
    validateId(scope.projectId, 'project ID');
    if (scope.kind === 'entry') validateId(scope.worktreeId, 'worktree ID');
    else validateId(scope.containerId, 'container ID');
    for (const id of ids) validateId(id, 'cost ID');
    return true;
  } catch {
    return false;
  }
}

/**
 * The opaque-id shape the cost index (core-daemon cost-index/classifier.ts)
 * keeps for subagents and delegations; IPC accepts the same.
 */
function safeOpaqueId(value: string): string | undefined {
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > 240 ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.includes('/') ||
    normalized.includes('\\') ||
    Array.from(normalized).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    })
  )
    return undefined;
  return normalized;
}

// Provider subagent ids are not repository ids (Claude keeps its native
// `toolu_…` id), so they follow the store's own opaque-id rule.
function subagentIdIsValid(subagentId: string | undefined): boolean {
  return subagentId === undefined || safeOpaqueId(subagentId) === subagentId;
}

function runCostQuery<
  Op extends
    | 'core.cost.scope.get'
    | 'core.cost.chat.get'
    | 'core.cost.pipelineRun.get',
  Value,
>(
  dispatcher: Pick<CostDispatcher, 'query'>,
  caller: CanopyCallerDescriptor,
  operation: Op,
  params: CanopyQueryParams<Op>,
  schema: { parse(value: unknown): Value },
  fallbackMessage: string,
): Promise<CostViewResult<Value>> {
  return runCostView(
    () =>
      dispatcher.query(operation, params, {
        caller: { ...caller, grants: [COST_GRANTS.read] },
      }),
    schema,
    fallbackMessage,
  );
}

export async function getCostScopeForView(
  dispatcher: Pick<CostDispatcher, 'query'>,
  caller: CanopyCallerDescriptor,
  request: unknown,
): Promise<CostViewResult<CostScopeView>> {
  const params = CostScopeRequestSchema.safeParse(request);
  if (!params.success || !idsAreValid(params.data.scope)) {
    return invalidInput('Invalid cost scope.');
  }
  return runCostQuery(
    dispatcher,
    caller,
    'core.cost.scope.get',
    params.data,
    CostScopeGetResultSchema,
    'The cost scope could not be read.',
  );
}

export async function getCostChatForView(
  dispatcher: Pick<CostDispatcher, 'query'>,
  caller: CanopyCallerDescriptor,
  request: unknown,
): Promise<CostViewResult<CostChatView>> {
  const params = CostChatRequestSchema.safeParse(request);
  if (
    !params.success ||
    !idsAreValid(params.data.scope, [params.data.chatId]) ||
    !subagentIdIsValid(params.data.subagentId)
  ) {
    return invalidInput('Invalid chat cost request.');
  }
  return runCostQuery(
    dispatcher,
    caller,
    'core.cost.chat.get',
    params.data,
    CostChatGetResultSchema,
    'The chat cost could not be read.',
  );
}

export async function getCostPipelineRunForView(
  dispatcher: Pick<CostDispatcher, 'query'>,
  caller: CanopyCallerDescriptor,
  request: unknown,
): Promise<CostViewResult<PipelineRunCostView>> {
  const params = CostPipelineRunRequestSchema.safeParse(request);
  if (
    !params.success ||
    !idsAreValid(params.data.scope, [params.data.executionId])
  ) {
    return invalidInput('Invalid workflow run cost request.');
  }
  return runCostQuery(
    dispatcher,
    caller,
    'core.cost.pipelineRun.get',
    params.data,
    CostPipelineRunGetResultSchema,
    'The workflow run cost could not be read.',
  );
}

export async function refreshCostForView(
  dispatcher: Pick<CostDispatcher, 'instruction'>,
  caller: CanopyCallerDescriptor,
  request: unknown,
): Promise<CostViewResult<CostRefreshReceipt>> {
  const params = CostRefreshRequestSchema.safeParse(request);
  if (!params.success || !idsAreValid(params.data.scope)) {
    return invalidInput('Invalid cost refresh request.');
  }
  const requestKey = randomUUID();
  const keyedParams = CostIndexRefreshParamsSchema.parse({
    ...params.data,
    _meta: { idempotencyKey: requestKey },
  });
  return runCostView(
    () =>
      dispatcher.instruction('core.cost.index.refresh', keyedParams, {
        caller: { ...caller, grants: [COST_GRANTS.read] },
        metadata: { idempotencyKey: requestKey },
      }),
    CostIndexRefreshResultSchema,
    'The cost index could not be refreshed.',
  );
}

export interface CostScopeWatchTarget {
  readonly id: number;
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
  removeListener(event: 'destroyed', listener: () => void): unknown;
  send(channel: string, ...args: unknown[]): void;
}

export interface CostScopeWatchEvents {
  watchCostScope(windowId: number, scope: CostScopeRef): void;
  unwatchCostScope(windowId: number, scope: CostScopeRef): void;
  dropCostScopeWatches(windowId: number): void;
  isCostScopeWatched(scope: CostScopeRef): boolean;
  onCostUpdated(listener: (event: CostUpdatedEvent) => void): () => void;
}

export interface CostScopeWatchManager {
  watch(target: CostScopeWatchTarget, scope: CostScopeRef): void;
  unwatch(target: CostScopeWatchTarget, scope: CostScopeRef): void;
  dispose(): void;
}

interface CostScopeWatchEntry {
  readonly scopes: Map<string, { scope: CostScopeRef; count: number }>;
  readonly onDestroyed: () => void;
}

const DEFAULT_COST_SCOPE_WATCH_EVENTS: CostScopeWatchEvents = {
  watchCostScope,
  unwatchCostScope,
  dropCostScopeWatches,
  isCostScopeWatched,
  onCostUpdated,
};

function validCostUpdatedEvent(
  value: CostUpdatedEvent,
): CostUpdatedEvent | null {
  const parsed = CostUpdatedEventSchema.safeParse(value);
  if (!parsed.success || !parsed.data.scopes.every((s) => idsAreValid(s))) {
    return null;
  }
  return parsed.data;
}

export function createCostScopeWatchManager(
  events: CostScopeWatchEvents = DEFAULT_COST_SCOPE_WATCH_EVENTS,
  getTargets: () => readonly CostScopeWatchTarget[] = () =>
    BrowserWindow.getAllWindows().map((window) => window.webContents),
): CostScopeWatchManager {
  const watchers = new Map<CostScopeWatchTarget, CostScopeWatchEntry>();

  const removeTarget = (target: CostScopeWatchTarget): void => {
    const entry = watchers.get(target);
    if (entry === undefined) return;
    watchers.delete(target);
    target.removeListener('destroyed', entry.onDestroyed);
    events.dropCostScopeWatches(target.id);
  };

  const broadcast = (rawEvent: CostUpdatedEvent): void => {
    const event = validCostUpdatedEvent(rawEvent);
    if (event === null) return;
    for (const target of watchers.keys()) {
      if (target.isDestroyed()) removeTarget(target);
    }
    for (const target of getTargets()) {
      if (!target.isDestroyed()) {
        sendToWebContents(target, IPC_CHANNELS.costUpdated, event);
      }
    }
  };
  const unsubscribe = events.onCostUpdated(broadcast);

  return {
    watch(target, scope): void {
      if (target.isDestroyed()) return;
      let entry = watchers.get(target);
      if (entry === undefined) {
        const onDestroyed = (): void => removeTarget(target);
        entry = { scopes: new Map(), onDestroyed };
        watchers.set(target, entry);
        target.once('destroyed', onDestroyed);
      }
      const key = costScopeKey(scope);
      const watchedScope = entry.scopes.get(key);
      if (watchedScope !== undefined) {
        watchedScope.count += 1;
        return;
      }
      entry.scopes.set(key, { scope, count: 1 });
      events.watchCostScope(target.id, scope);
    },
    unwatch(target, scope): void {
      const entry = watchers.get(target);
      const key = costScopeKey(scope);
      const watchedScope = entry?.scopes.get(key);
      if (entry === undefined || watchedScope === undefined) return;
      if (--watchedScope.count > 0) return;
      entry.scopes.delete(key);
      events.unwatchCostScope(target.id, watchedScope.scope);
      if (entry.scopes.size === 0) removeTarget(target);
    },
    dispose(): void {
      unsubscribe();
      for (const target of watchers.keys()) removeTarget(target);
    },
  };
}

function validateWatchEvent(
  event: IpcMainEvent,
  resolveCaller: DesktopIpcCallerResolver,
  scopeValue: unknown,
): CostScopeRef | null {
  const scope = CostScopeRefSchema.safeParse(scopeValue);
  if (!scope.success || !idsAreValid(scope.data)) return null;
  try {
    resolveCaller(event);
    return scope.data;
  } catch {
    return null;
  }
}

let disposeActiveCostScopeWatchHandlers: (() => void) | undefined;

export function registerCostHandlers(
  dispatcher: DesktopCanopyDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): () => void {
  disposeActiveCostScopeWatchHandlers?.();

  registerIpcHandler<[unknown], CostViewResult<CostScopeView>>(
    IPC_CHANNELS.costGetScope,
    (event: IpcMainInvokeEvent, request) =>
      getCostScopeForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], CostViewResult<CostChatView>>(
    IPC_CHANNELS.costGetChat,
    (event: IpcMainInvokeEvent, request) =>
      getCostChatForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], CostViewResult<PipelineRunCostView>>(
    IPC_CHANNELS.costGetPipelineRun,
    (event: IpcMainInvokeEvent, request) =>
      getCostPipelineRunForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], CostViewResult<CostRefreshReceipt>>(
    IPC_CHANNELS.costRefresh,
    (event: IpcMainInvokeEvent, request) =>
      refreshCostForView(dispatcher, resolveCaller(event), request),
  );

  const watchManager = createCostScopeWatchManager();
  const onWatch = (event: IpcMainEvent, scopeValue: unknown): void => {
    const scope = validateWatchEvent(event, resolveCaller, scopeValue);
    if (scope !== null) watchManager.watch(event.sender, scope);
  };
  const onUnwatch = (event: IpcMainEvent, scopeValue: unknown): void => {
    const scope = validateWatchEvent(event, resolveCaller, scopeValue);
    if (scope !== null) watchManager.unwatch(event.sender, scope);
  };
  const stopListening: Array<() => void> = [];
  stopListening.push(onIpcMessage(IPC_CHANNELS.costWatchScope, onWatch));
  stopListening.push(onIpcMessage(IPC_CHANNELS.costUnwatchScope, onUnwatch));

  const dispose = (): void => {
    for (const stop of stopListening) stop();
    watchManager.dispose();
    if (disposeActiveCostScopeWatchHandlers === dispose) {
      disposeActiveCostScopeWatchHandlers = undefined;
    }
  };
  disposeActiveCostScopeWatchHandlers = dispose;
  return dispose;
}
