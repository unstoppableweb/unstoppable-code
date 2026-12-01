'use client';
import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type JSX,
} from 'react';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@canopy/app-core';
import { selectBucket, useTerminalStore } from '@canopy/app-state/terminal';
import {
  TerminalPanelSurface,
  type TerminalPanelHost,
} from '@canopy/ui-app/terminal';
import {
  requestTerminalFocus,
  terminalPanelIdFor,
} from '@canopy/ui-app/terminal-core';
import { usePanelLayoutStore } from '@canopy/ui-app/panel-layout-store';
import type { PanelContentProps } from '@canopy/ui-shared/panels';
import { useBrand } from '@/components/brand-provider';
import { type CloudTerminalSandboxState } from '@/lib/cloud-client/terminal/cloud-terminal-runtime';
import type { RemoteControlPanelRegistryContext } from './remote-control-panel-registry';
import { remoteControlPanelWorktreeKey } from './panel-layout-persistence';
import { findCloudTerminalPanel } from './terminal-panel-activation';
import { RemoteControlTerminalStatus } from './remote-control-terminal-status';
import { useTerminalRecovery } from './use-terminal-recovery';
import { useCloudCreditPurchase } from './use-cloud-credit-purchase';
export interface RemoteControlTerminalPanelProps extends PanelContentProps {
  context: RemoteControlPanelRegistryContext;
}
const READY = { kind: 'ready' } as const;
export function RemoteControlTerminalPanelClient({
  panelId,
  instance,
  isActive,
  isVisible,
  context,
}: RemoteControlTerminalPanelProps): JSX.Element {
  const { displayName: appName } = useBrand();
  const { workspaceLocalId: projectId, worktreeLocalId: worktreeId } =
    context.target;
  const layoutKey = remoteControlPanelWorktreeKey({
    sessionId: context.sessionId,
    workspaceLocalId: projectId,
    worktreeLocalId: worktreeId,
  });
  const bucket = useTerminalStore((state) =>
    selectBucket(state, projectId, worktreeId),
  );
  const requestedId = instance?.terminalId;
  const terminalId =
    requestedId && (!bucket?.hydrated || bucket.sessions[requestedId])
      ? requestedId
      : undefined;
  const session = terminalId ? bucket?.sessions[terminalId] : undefined;
  const control = context.cloudTerminal;
  const subscribe = useCallback(
    (listener: () => void) =>
      control?.subscribeSandboxState(worktreeId, listener, terminalId) ??
      (() => {}),
    [control, worktreeId, terminalId],
  );
  const snapshot = useCallback(
    (): CloudTerminalSandboxState =>
      control?.sandboxState(worktreeId, terminalId) ?? READY,
    [control, worktreeId, terminalId],
  );
  const sandbox = useSyncExternalStore(subscribe, snapshot, () => READY);
  const creditPurchase = useCloudCreditPurchase(
    sandbox.kind === 'insufficient-balance',
    projectId,
  );
  const { canPurchase } = creditPurchase;
  const recovery = useTerminalRecovery({
    projectId,
    worktreeId,
    panelId,
    terminalId,
    session,
    sandbox,
    control,
    appName,
    canPurchase,
  });
  const { hostOptions } = recovery;
  useEffect(() => {
    if (!requestedId || !bucket?.hydrated || bucket.sessions[requestedId])
      return;
    const source = findCloudTerminalPanel(layoutKey, panelId);
    if (source) {
      const tab = { ...source.tab };
      delete tab.instance;
      usePanelLayoutStore
        .getState()
        .replaceTab(layoutKey, source.groupId, panelId, tab);
    }
  }, [requestedId, bucket, layoutKey, panelId]);
  const host = useMemo<TerminalPanelHost>(
    () => ({
      restoreOnReveal: false,
      // The panel shows the one recovery notice; the surface shows output only.
      ownsRecoveryUi: true,
      ...hostOptions,
      getBinding(_worktreeKey, id) {
        const bound = findCloudTerminalPanel(layoutKey, id)?.tab.instance
          ?.terminalId;
        const current = selectBucket(
          useTerminalStore.getState(),
          projectId,
          worktreeId,
        );
        return bound && (!current?.hydrated || current.sessions[bound])
          ? bound
          : undefined;
      },
      bindTerminal(_worktreeKey, id, started) {
        const source = findCloudTerminalPanel(layoutKey, id);
        if (!source) return false;
        const replaced = usePanelLayoutStore
          .getState()
          .replaceTab(layoutKey, source.groupId, id, {
            ...source.tab,
            panelId: terminalPanelIdFor(started.id),
            instance: { terminalId: started.id },
          });
        if (!replaced) return false;
        useTerminalStore.getState().addGroupWithTerminal(started);
        requestTerminalFocus(started.id);
        return true;
      },
    }),
    [hostOptions, layoutKey, projectId, worktreeId],
  );
  const sendToChat = useCallback(
    (text: string): void => {
      if (!context.effectiveWorktreeChatId) return;
      document.dispatchEvent(
        new CustomEvent<InsertChatTextDetail>(INSERT_CHAT_TEXT_EVENT, {
          detail: { text, targetChatId: context.effectiveWorktreeChatId },
        }),
      );
    },
    [context.effectiveWorktreeChatId],
  );
  return (
    <div
      data-testid="panel-content-terminal"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {recovery.view && (
        <div className="p-2">
          <RemoteControlTerminalStatus
            view={recovery.view}
            creditsOwner={creditPurchase.owner}
          />
        </div>
      )}
      <TerminalPanelSurface
        host={host}
        appName={appName}
        projectId={projectId}
        worktreeId={worktreeId}
        panelId={panelId}
        terminalId={terminalId}
        active={isActive && isVisible}
        onSendToChat={sendToChat}
      />
    </div>
  );
}
