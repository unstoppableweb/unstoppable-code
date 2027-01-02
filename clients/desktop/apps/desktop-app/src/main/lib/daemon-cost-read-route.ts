import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  COST_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  CostChatRequest,
  CostChatRow,
  CostChatView,
  CostPipelineRunRequest,
  CostRefreshReceipt,
  CostRefreshRequest,
  CostScopeRef,
  CostScopeRequest,
  CostScopeView,
  CostUpdatedEvent,
  PipelineRunCostView,
} from '@canopy/protocol/cost-view';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { CostServiceError } from '../cost-index/errors';
import type { CostService } from '../cost-index/service';

export const DAEMON_COST_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export type RunningChats = ReadonlyMap<string, boolean> | 'unknown';

export interface CostReadRouteHost {
  runningByChatId(scope: CostScopeRef): Promise<RunningChats>;
  labelScope(view: CostScopeView): Promise<CostScopeView>;
  labelChat(view: CostChatView): Promise<CostChatView>;
  labelPipelineRun(view: PipelineRunCostView): Promise<PipelineRunCostView>;
  flush(): Promise<void>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

const owner = new AbortController();
const CLIENT_INSTANCE_ID = 'electron-main:cost-reads';

async function acquireSession(
  operation: string,
  kind: 'operations' | 'streams' = 'operations',
): Promise<ElectronDaemonClient> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_COST_READ_PLATFORMS[platform])
    throw new CostServiceError();
  getElectronDaemonHealth().setConsumerEnabled('cost_reads', true);
  if (getElectronDaemonHealth().isLatched()) throw new CostServiceError();
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: CLIENT_INSTANCE_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [COST_GRANTS.read, COST_GRANTS.index],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has(kind, operation)) throw new CostServiceError();
  return session;
}

export async function onCostDaemon<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(operation);
  } catch (error) {
    if (error instanceof CostServiceError) throw error;
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('cost_reads', reason);
      throw new CostServiceError();
    }
    throw error;
  }
  try {
    return await call(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('cost_reads', reason);
      throw new CostServiceError();
    }
    throw wrapped instanceof CanopyClientError
      ? new CanopyOperationError(wrapped.payload, wrapped)
      : wrapped;
  }
}

function withRunning(row: CostChatRow, running: RunningChats): CostChatRow {
  const value =
    running === 'unknown'
      ? row.state === 'open' || undefined
      : running.get(row.chatId);
  return value === undefined || value === row.running
    ? row
    : { ...row, running: value };
}

async function runningAmong(
  host: CostReadRouteHost,
  scope: CostScopeRef,
  rows: readonly CostChatRow[],
): Promise<RunningChats> {
  return rows.some(({ state }) => state === 'open')
    ? host.runningByChatId(scope)
    : new Map<string, boolean>();
}

export async function overlayScopeView(
  host: CostReadRouteHost,
  scope: CostScopeRef,
  view: CostScopeView,
): Promise<CostScopeView> {
  const running = await runningAmong(host, scope, view.chats);
  return host.labelScope({
    ...view,
    chats: view.chats.map((row) => withRunning(row, running)),
  });
}

export async function overlayChatView(
  host: CostReadRouteHost,
  scope: CostScopeRef,
  view: CostChatView,
): Promise<CostChatView> {
  const running = await runningAmong(host, scope, [
    view.kind === 'full' ? view.breakdown.chat : view.chat,
  ]);
  switch (view.kind) {
    case 'summary':
    case 'subagent':
      return host.labelChat({ ...view, chat: withRunning(view.chat, running) });
    case 'full':
      return host.labelChat({
        ...view,
        breakdown: {
          ...view.breakdown,
          chat: withRunning(view.breakdown.chat, running),
        },
      });
  }
}

export function createDaemonCostService(
  host: () => CostReadRouteHost,
): CostService {
  return {
    getScope: async (request: CostScopeRequest): Promise<CostScopeView> =>
      overlayScopeView(
        host(),
        request.scope,
        await onCostDaemon('core.cost.scope.get', (session) =>
          session.query('core.cost.scope.get', request),
        ),
      ),
    getChat: async (request: CostChatRequest): Promise<CostChatView> =>
      overlayChatView(
        host(),
        request.scope,
        await onCostDaemon('core.cost.chat.get', (session) =>
          session.query('core.cost.chat.get', request),
        ),
      ),
    getPipelineRun: async (
      request: CostPipelineRunRequest,
    ): Promise<PipelineRunCostView> =>
      host().labelPipelineRun(
        await onCostDaemon('core.cost.pipelineRun.get', (session) =>
          session.query('core.cost.pipelineRun.get', request),
        ),
      ),
    refresh: async (
      request: CostRefreshRequest,
    ): Promise<CostRefreshReceipt> => {
      await flushQuietly(host());
      const idempotencyKey = randomUUID();
      return onCostDaemon('core.cost.index.refresh', (session) =>
        session.instruction(
          'core.cost.index.refresh',
          {
            scope: request.scope,
            trigger: request.trigger,
            _meta: { idempotencyKey },
          },
          { metadata: { idempotencyKey } },
        ),
      );
    },
  };
}

async function flushQuietly(host: CostReadRouteHost): Promise<void> {
  try {
    await host.flush();
  } catch {}
}

const REATTACH_MIN_MS = 500;
const REATTACH_MAX_MS = 30_000;
const UPDATES = 'core.cost.updates' as const;

export function followCostUpdatesOnDaemon(handlers: {
  readonly onItem: (event: CostUpdatedEvent) => void;
  readonly onAttached?: () => void;
}): () => void {
  let closed = false;
  let connecting = false;
  let delayMs = REATTACH_MIN_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { close(): void } | undefined;

  const scheduleReattach = (): void => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      attach();
    }, delayMs);
    timer.unref?.();
    delayMs = Math.min(delayMs * 2, REATTACH_MAX_MS);
  };
  const detach = (): void => {
    const current = active;
    active = undefined;
    current?.close();
  };

  function attach(): void {
    if (closed || connecting || active) return;
    connecting = true;
    void acquireSession(UPDATES, 'streams')
      .then(async (session) => {
        if (closed) return;
        if (session.signal.aborted) {
          scheduleReattach();
          return;
        }
        const handle = await session.openStream(UPDATES, { cursor: null });
        if (closed || session.signal.aborted) {
          handle.close();
          scheduleReattach();
          return;
        }
        let unsubscribe = (): void => undefined;
        const onAbort = (): void => {
          if (active?.close !== close) return;
          detach();
          scheduleReattach();
        };
        const close = (): void => {
          session.signal.removeEventListener('abort', onAbort);
          unsubscribe();
          handle.close();
        };
        active = { close };
        session.signal.addEventListener('abort', onAbort, { once: true });
        unsubscribe = handle.onFrame((frame) => {
          if (active?.close !== close) return;
          if (frame.kind === 'item') {
            handlers.onItem(frame.item);
            return;
          }
          detach();
          scheduleReattach();
        });
        delayMs = REATTACH_MIN_MS;
        handlers.onAttached?.();
      })
      .catch(() => {
        scheduleReattach();
      })
      .finally(() => {
        connecting = false;
      });
  }

  const stopDispose = onElectronDaemonConnectionsDisposed(() => {
    detach();
    scheduleReattach();
  });
  attach();
  return (): void => {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    stopDispose();
    detach();
  };
}
