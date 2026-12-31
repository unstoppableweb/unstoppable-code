import type {
  CostChatRequest,
  CostChatView,
  CostPipelineRunRequest,
  CostRefreshReceipt,
  CostRefreshRequest,
  CostScopeRef,
  CostScopeRequest,
  CostScopeView,
  PipelineRunCostView,
} from '@canopy/protocol/cost-view';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  chatViewNamesProxyAccounts,
  labelChatView,
  labelPipelineRunView,
  labelScopeView,
  pipelineRunViewNamesProxyAccounts,
  scopeViewNamesProxyAccounts,
} from '@canopy/desktop-shared/lib/cost-read/proxy-account-labels';
import {
  createDaemonCostService,
  type CostReadRouteHost,
} from '../lib/daemon-cost-read-route';

export { CostServiceError } from './errors';
export type { CostServiceErrorReason } from './errors';

/**
 * The cost views main serves (CAN-9905). The cost index runs on core-daemon,
 * its only writer; this is main's client of it. `caller` is the dispatcher's
 * caller.
 */
export interface CostService {
  getScope(
    request: CostScopeRequest,
    caller?: CanopyCallerDescriptor,
  ): Promise<CostScopeView>;
  getChat(
    request: CostChatRequest,
    caller?: CanopyCallerDescriptor,
  ): Promise<CostChatView>;
  getPipelineRun(
    request: CostPipelineRunRequest,
    caller?: CanopyCallerDescriptor,
  ): Promise<PipelineRunCostView>;
  refresh(request: CostRefreshRequest): Promise<CostRefreshReceipt>;
}

const RUNTIME_RUNNING = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

async function proxyAccountLabels(): Promise<ReadonlyMap<string, string>> {
  try {
    const { getAccountProxyAccountLabels } =
      await import('../account-proxy/service');
    return getAccountProxyAccountLabels();
  } catch {
    // Labels never block a view: one that cannot be read leaves them empty.
    return new Map();
  }
}

/** Electron main's facts for the daemon's cost views, from main's own state. */
export function createDesktopCostReadRouteHost(): CostReadRouteHost {
  return {
    // Only a chat main's runtime runs now is added: the daemon already marks
    // one whose persisted turn is running.
    runningByChatId: async (
      scope: CostScopeRef,
    ): Promise<ReadonlyMap<string, boolean>> => {
      if (scope.kind !== 'entry') return new Map();
      const { getChatStateService } =
        await import('../services/chat-state-service');
      const snapshot = await getChatStateService().getState({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      return new Map(
        Object.entries(snapshot.runtimeByChatId).flatMap(([chatId, runtime]) =>
          RUNTIME_RUNNING.has(runtime?.status ?? 'idle')
            ? [[chatId, true] as const]
            : [],
        ),
      );
    },
    labelScope: async (view: CostScopeView): Promise<CostScopeView> =>
      scopeViewNamesProxyAccounts(view)
        ? labelScopeView(view, await proxyAccountLabels())
        : view,
    labelChat: async (view: CostChatView): Promise<CostChatView> =>
      chatViewNamesProxyAccounts(view)
        ? labelChatView(view, await proxyAccountLabels())
        : view,
    labelPipelineRun: async (
      view: PipelineRunCostView,
    ): Promise<PipelineRunCostView> =>
      pipelineRunViewNamesProxyAccounts(view)
        ? labelPipelineRunView(view, await proxyAccountLabels())
        : view,
    flush: async (): Promise<void> => {
      const { getObservabilityService } = await import('../observability');
      await getObservabilityService().flush();
    },
  };
}

let desktopService: CostService | null = null;

export function getDesktopCostService(): CostService {
  desktopService ??= createDaemonCostService(createDesktopCostReadRouteHost);
  return desktopService;
}
