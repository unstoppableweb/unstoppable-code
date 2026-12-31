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
  useDocumentVisible,
  usePanelOwnerDocument,
} from '@/lib/panels/panel-owner-document';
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
  ErrorBanner: DesktopErrorBanner,
};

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
  const panelVisible = usePanelVisible();
  const hostState = usePanelHostState();
  const documentVisible = useDocumentVisible(usePanelOwnerDocument());
  const shown = paired && panelVisible && hostState.visible !== false;
  const listShown = shown && documentVisible;
  useEffect(
    () =>
      listShown ? showPairedTaskList({ projectId, worktreeId }) : undefined,
    [projectId, listShown, worktreeId],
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
