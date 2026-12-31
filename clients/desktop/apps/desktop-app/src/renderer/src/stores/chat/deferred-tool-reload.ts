import type {
  AgentProviderType,
  ChatInterfaceMode,
  ChatTabPluginSelections,
  DeferredToolsReloadAck,
  DeferredToolsReloadAdditions,
  DeferredToolsReloadCancelRequest,
  DeferredToolsReloadEvent,
  DeferredToolsReloadLifecycle,
  DeferredToolsReloadScopeKey,
} from '@canopy/desktop-shared/types';
import {
  DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE,
  DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
  isTerminalDeferredToolsReloadLifecycle,
} from '@canopy/desktop-shared/types';
import { isUserCancellationTerminal } from './turn-events';
import type { ChatTab } from './types';

export {
  DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE,
  DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
} from '@canopy/desktop-shared/types';

export function isInternalDeferredToolsReloadInterruption(
  tab: ChatTab,
  data: Record<string, unknown>,
): boolean {
  if (tab.deferredToolsReload === undefined) return false;
  if (tab.cancelRequestedByUser === true) return false;
  return isUserCancellationTerminal(data);
}

export interface DeferredToolsReloadChatApi {
  cancelDeferredToolsReload(
    req: DeferredToolsReloadCancelRequest,
  ): Promise<DeferredToolsReloadAck>;
}

export interface DeferredToolsReloadTabPreparation {
  baseSelections: ChatTabPluginSelections;
  sdkSessionId?: string;
  providerType?: AgentProviderType;
  interfaceMode?: ChatInterfaceMode;
  userMessageId?: string;
}

export interface DeferredToolsReloadStoreSurface {
  api: DeferredToolsReloadChatApi;
  beginReloadOnTab(
    event: DeferredToolsReloadEvent,
  ): DeferredToolsReloadTabPreparation | null;
  mergeSelectionsOnTab(
    scope: DeferredToolsReloadScopeKey,
    additions: DeferredToolsReloadAdditions,
  ): ChatTabPluginSelections | null;
  applyCommittedSessionId(
    scope: DeferredToolsReloadScopeKey,
    sdkSessionId: string,
  ): void;
  refreshDiscovery(
    scope: DeferredToolsReloadScopeKey,
    selections: ChatTabPluginSelections,
    providerType?: AgentProviderType,
  ): void;
  updateReloadLifecycle(
    scope: DeferredToolsReloadScopeKey,
    requestId: string,
    lifecycle: DeferredToolsReloadLifecycle,
  ): void;
  isRevisionedScope(scope: DeferredToolsReloadScopeKey): boolean;
  clearReloadOnTab(scope: DeferredToolsReloadScopeKey, requestId: string): void;
  failReloadOnTab(
    scope: DeferredToolsReloadScopeKey,
    requestId: string,
    message: string,
  ): void;
}

interface ReloadRegistryEntry {
  settled: boolean;
  providerType?: AgentProviderType;
}

export interface DeferredToolsReloadController {
  handleEvent(event: DeferredToolsReloadEvent): void;
  cancel(
    scope: DeferredToolsReloadScopeKey,
    marker: { requestId: string; toolCallId: string },
    reason?: string,
  ): void;
  __isTracking(requestId: string): boolean;
}

export function createDeferredToolsReloadController(
  surface: DeferredToolsReloadStoreSurface,
): DeferredToolsReloadController {
  const registry = new Map<string, ReloadRegistryEntry>();

  function safeCancelCoordinator(
    scope: DeferredToolsReloadScopeKey,
    requestId: string,
    toolCallId: string,
    reason: string,
  ): void {
    void surface.api
      .cancelDeferredToolsReload({ scope, requestId, toolCallId, reason })
      .catch(() => {});
  }

  function handleTerminal(event: DeferredToolsReloadEvent): void {
    const { scope, requestId, lifecycle } = event;
    if (
      lifecycle.kind === 'outcome' &&
      (lifecycle.outcome === 'enable_failed' ||
        lifecycle.outcome === 'resume_failed')
    ) {
      if (surface.isRevisionedScope(scope))
        surface.clearReloadOnTab(scope, requestId);
      else
        surface.failReloadOnTab(
          scope,
          requestId,
          lifecycle.outcome === 'enable_failed'
            ? DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE
            : DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
        );
    } else {
      surface.clearReloadOnTab(scope, requestId);
    }
    const entry = registry.get(requestId);
    if (entry) entry.settled = true;
    registry.delete(requestId);
  }

  return {
    handleEvent(event: DeferredToolsReloadEvent): void {
      if (isTerminalDeferredToolsReloadLifecycle(event.lifecycle)) {
        handleTerminal(event);
        return;
      }

      let entry = registry.get(event.requestId);
      if (entry) {
        surface.updateReloadLifecycle(
          event.scope,
          event.requestId,
          event.lifecycle,
        );
      } else {
        if (event.additions === undefined) return;
        const prep = surface.beginReloadOnTab(event);
        if (!prep) return;
        entry = { settled: false, providerType: prep.providerType };
        registry.set(event.requestId, entry);
      }

      if (
        event.lifecycle.kind === 'state' &&
        event.lifecycle.state === 'resuming'
      ) {
        const merged = event.additions
          ? surface.mergeSelectionsOnTab(event.scope, event.additions)
          : null;
        if (event.sdkSessionId)
          surface.applyCommittedSessionId(event.scope, event.sdkSessionId);
        if (merged)
          surface.refreshDiscovery(event.scope, merged, entry.providerType);
      }
    },

    cancel(scope, marker, reason): void {
      const entry = registry.get(marker.requestId);
      if (entry) {
        entry.settled = true;
        registry.delete(marker.requestId);
      }
      surface.clearReloadOnTab(scope, marker.requestId);
      safeCancelCoordinator(
        scope,
        marker.requestId,
        marker.toolCallId,
        reason ?? 'user_stop',
      );
    },

    __isTracking(requestId: string): boolean {
      return registry.has(requestId);
    },
  };
}
