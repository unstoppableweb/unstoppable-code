import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { TerminalShellProfileId } from '@canopy/desktop-shared/types';
import type { BrowserProfileSelection } from '@canopy/protocol/browser-profiles';
import {
  beginTerminalPlacement,
  requireTerminalClient,
} from '@canopy/app-state/terminal';
import { isWebCoreScope } from '@/lib/chat-authority';
import { cloudTerminalsEnabled } from '@/lib/web-core-scope-capabilities';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useBrowserStore } from '@/stores/browserStore';
import {
  failureDetails,
  raiseActionFailure,
  worktreeFailurePlace,
} from '@/stores/actionFailureStore';
import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  ensureTerminalWorktreeHydrated,
  useTerminalStore,
} from '@/stores/terminalStore';
import { useTerminalActivityStore } from '@/stores/terminalActivityStore';
import { registerPendingBrowserActivation } from './browser-panel-activation';
import { browserPanelIdFor } from './browser-panel-identity';
import { discardOpenedBrowser } from './browser-panel-sync';
import { terminalPanelIdFor } from './terminal-panel-identity';
import {
  clearTerminalFocusRequest,
  requestTerminalFocus,
} from '@/lib/terminal-focus-intent';

const splitKey = (key: string): { projectId: string; worktreeId: string } => {
  const separator = key.indexOf('/');
  return {
    projectId: key.slice(0, separator),
    worktreeId: key.slice(separator + 1),
  };
};

export async function createBrowserPanel(
  worktreeKey: string,
  requestedGroupId: string,
  selection?: BrowserProfileSelection,
): Promise<boolean> {
  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const { projectId, worktreeId } = splitKey(ownerKey);
  const opened = useBrowserStore
    .getState()
    .openBrowser(projectId, worktreeId, selection ? { selection } : undefined);
  if (opened === null) {
    return false;
  }
  const { browserId } = opened;
  const release = registerPendingBrowserActivation(browserId);
  let added: string | null = null;
  try {
    const store = usePanelLayoutStore.getState();
    added =
      store.addTab(worktreeKey, requestedGroupId, 'browser', {
        panelId: browserPanelIdFor(browserId),
        instance: { browserId },
      }) ??
      store.addTab(worktreeKey, requestedGroupId, 'browser', {
        instance: { browserId },
      });
  } finally {
    release();
  }
  if (added === null) {
    await discardOpenedBrowser(projectId, worktreeId, browserId);
    raiseActionFailure(worktreeFailurePlace({ projectId, worktreeId }), {
      source: 'browser-panel-open',
      message: "Couldn't open the browser.",
      retry: () => createBrowserPanel(worktreeKey, requestedGroupId, selection),
    });
    return false;
  }
  void useBrowserStore
    .getState()
    .setActiveBrowser(projectId, worktreeId, browserId);
  return true;
}

export async function createTerminalPanel(
  worktreeKey: string,
  requestedGroupId: string,
  terminalProfileId: TerminalShellProfileId = 'default',
  title = 'Terminal',
  initialCommand?: string,
  ownerDocument: Document = document,
  onSpawned?: (terminalId: string) => void,
  isCurrent: () => boolean = (): boolean => true,
): Promise<boolean> {
  if (!isCurrent()) return false;
  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const { projectId, worktreeId } = splitKey(ownerKey);
  const cloud = isWebCoreScope(worktreeId);
  let terminalId: string | null = null;
  let client: ReturnType<typeof requireTerminalClient> | null = null;
  let endPlacement: (() => void) | undefined;
  try {
    if (
      cloud &&
      !cloudTerminalsEnabled(useFeatureFlagsStore.getState().isEnabled)
    )
      throw new Error('Terminals are not available for this cloud task.');
    client = requireTerminalClient();
    if (!cloud)
      await ensureTerminalWorktreeHydrated(projectId, worktreeId).catch(
        () => undefined,
      );
    if (!isCurrent()) return false;
    endPlacement = beginTerminalPlacement(projectId, worktreeId);
    const session = await client.command('terminal.spawn', {
      projectId,
      worktreeId,
      terminalProfileId,
      ...(initialCommand && !cloud ? { initialCommand } : {}),
      cols: 80,
      rows: 24,
    });
    terminalId = session.id;
    if (!isCurrent()) throw new Error('Terminal opening superseded');
    onSpawned?.(terminalId);
    useTerminalStore.getState().addGroupWithTerminal(session);
    requestTerminalFocus(terminalId, ownerDocument, isCurrent);
    const store = usePanelLayoutStore.getState();
    const added =
      store.addTab(worktreeKey, requestedGroupId, 'terminal', {
        panelId: terminalPanelIdFor(terminalId),
        title,
        instance: { terminalId },
      }) ??
      store.addTab(worktreeKey, requestedGroupId, 'terminal', {
        title,
        instance: { terminalId },
      });
    if (added === null) throw new Error('Terminal bind failed');
    return true;
  } catch (error: unknown) {
    const spawned = terminalId !== null;
    if (terminalId !== null) {
      clearTerminalFocusRequest(terminalId);
      useTerminalActivityStore.getState().markUserInitiatedClose(terminalId);
      await client
        ?.command('terminal.kill', { terminalId })
        .catch(() => undefined);
      useTerminalStore
        .getState()
        .removeTerminal(projectId, worktreeId, terminalId);
    }
    if (!isCurrent()) return false;
    if (onSpawned !== undefined)
      reportClientAppError(error, { source: 'terminal-panel-open' });
    else
      raiseActionFailure(worktreeFailurePlace({ projectId, worktreeId }), {
        source: 'terminal-panel-open',
        message: "Couldn't open the terminal.",
        ...(spawned ? { caught: error } : failureDetails(error)),
        retry: () =>
          createTerminalPanel(
            worktreeKey,
            requestedGroupId,
            terminalProfileId,
            title,
            initialCommand,
            ownerDocument,
          ),
      });
    return false;
  } finally {
    endPlacement?.();
  }
}
