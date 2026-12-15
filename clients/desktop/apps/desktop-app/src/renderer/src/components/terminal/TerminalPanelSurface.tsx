import { memo, useEffect, type JSX } from 'react';
import {
  TerminalPanelSurface,
  type TerminalPanelHost,
} from '@canopy/ui-app/terminal';
import {
  usePanelHostState,
  usePanelVisible,
} from '@canopy/ui-app/panel-contexts';
import { selectBucket, useTerminalStore } from '@canopy/app-state/terminal';
import { brandText } from '@/lib/brand';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import {
  ensureTerminalPanelVisible,
  findTerminalPanelSource,
  getTerminalPanelBinding,
} from '@/lib/panels/terminal-panel-activation';
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import {
  showPairedTaskList,
  showPairedTerminal,
} from '@/client/paired-terminal-views';
import { ensureLegacyTerminalPanelsMaterialized } from './terminalPanelMaterialization';
import { useDesktopTerminalHostCallbacks } from './useDesktopTerminalHostCallbacks';
import { usePairedTerminalStatus } from './usePairedTerminalStatus';

export interface TerminalPanelSurfaceProps {
  projectId: string;
  worktreeId: string;
  panelId: string;
  terminalId?: string;
  /** Only the active terminal panel consumes worktree shortcut requests. */
  active?: boolean;
}

const host: TerminalPanelHost = {
  getBinding: getTerminalPanelBinding,
  bindTerminal: (worktreeKey, panelId, session): boolean => {
    const source = findTerminalPanelSource(worktreeKey, panelId);
    return (
      ensureTerminalPanelVisible(worktreeKey, source ?? undefined, {
        terminalId: session.id,
        title: session.title?.trim() || 'Terminal',
        focus: true,
      }) !== null
    );
  },
  prepareWorktree: ensureLegacyTerminalPanelsMaterialized,
  // Restart app beside a terminal the background service refused (CAN-9913).
  ErrorBanner: DesktopErrorBanner,
};

/**
 * A task on another computer (CAN-7779): its shells run there, so nothing
 * here restores, restarts or prepares one; the surface says why a terminal
 * takes no input instead.
 */
const pairedHost: TerminalPanelHost = {
  getBinding: host.getBinding,
  bindTerminal: host.bindTerminal,
  restoreOnReveal: false,
};

const DesktopTerminalPanelSurface = memo(function DesktopTerminalPanelSurface(
  props: TerminalPanelSurfaceProps,
): JSX.Element {
  const { projectId, worktreeId, terminalId } = props;
  const callbacks = useDesktopTerminalHostCallbacks(projectId, worktreeId);
  const paired = isPairedComputerTask(projectId);
  // Shown in the window: a hidden tab or collapsed drawer reads nothing.
  const panelVisible = usePanelVisible();
  const hostState = usePanelHostState();
  const shown = paired && panelVisible && hostState.visible !== false;
  useEffect(
    () => (shown ? showPairedTaskList({ projectId, worktreeId }) : undefined),
    [projectId, shown, worktreeId],
  );
  useEffect(
    () =>
      shown && terminalId !== undefined
        ? showPairedTerminal(terminalId)
        : undefined,
    [shown, terminalId],
  );
  const session = useTerminalStore((state) =>
    terminalId === undefined
      ? undefined
      : selectBucket(state, projectId, worktreeId)?.sessions[terminalId],
  );
  const readOnlyReason = usePairedTerminalStatus(
    projectId,
    session,
    terminalId,
  );
  return (
    <TerminalPanelSurface
      {...props}
      {...callbacks}
      host={paired ? pairedHost : host}
      appName={brandText.appName}
      readOnlyReason={paired ? readOnlyReason : null}
    />
  );
});

export { DesktopTerminalPanelSurface as TerminalPanelSurface };
