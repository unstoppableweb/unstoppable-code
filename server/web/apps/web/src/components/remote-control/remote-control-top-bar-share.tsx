'use client';

import { useState, type JSX } from 'react';
import type { RemoteControlCodeViewerSelection } from '@canopy/protocol/remote-control/shell';
import {
  TopRowShareSlot,
  useTopRowShareRegistration,
} from '@canopy/ui-app/panel-contexts';
import {
  selectFocusedShareTab,
  usePanelLayoutStore,
  type FocusedShareTabClassifier,
} from '@canopy/ui-app/panel-layout-store';
import { ShareAsArtifactButton } from '@canopy/ui-app/shared-artifacts';
import { remoteControlFilePanelInstance } from './panels/remote-control-panel-registry';

/** The web grid's file panes, by the selection they are bound to. */
const classifyWebShareTab: FocusedShareTabClassifier<string> = (tab) =>
  tab.kind === 'file-diff' ? (tab.instance?.fileTabId ?? null) : null;

/**
 * The Remote Control top row's Share (CAN-8222), as on desktop: the one
 * labeled Share for the worktree's focused file pane, chosen by the shared
 * {@link selectFocusedShareTab}. The file pane then leaves its in-viewer
 * Share to the top row; while this tier is shed (a narrow bar) the pane
 * keeps its own. `ShareAsArtifactButton` hides itself without a share host
 * and shows disabled with its reason on a view-only host, so creation on
 * the web stays disabled as before.
 *
 * `selection` is the grid file pane's selection, or null where the grid
 * isn't shown (the mobile layout's overlay keeps its in-viewer Share).
 */
export function RemoteControlTopBarShare({
  worktreeKey,
  selection,
}: {
  readonly worktreeKey: string;
  readonly selection: RemoteControlCodeViewerSelection | null;
}): JSX.Element | null {
  const focusedFileTabId = usePanelLayoutStore(
    (state) =>
      selectFocusedShareTab(state.layouts[worktreeKey], classifyWebShareTab)
        ?.target ?? null,
  );
  const [shed, setShed] = useState(false);
  const fileSelection =
    selection?.kind === 'file' &&
    focusedFileTabId === remoteControlFilePanelInstance(selection).fileTabId
      ? selection
      : null;
  // Hosts the layout only while it renders the Share, so a pane this row
  // doesn't share keeps its in-viewer one.
  useTopRowShareRegistration(worktreeKey, fileSelection !== null && !shed);
  if (fileSelection === null) return null;
  return (
    <TopRowShareSlot onShedChange={setShed}>
      <ShareAsArtifactButton file={fileSelection.request} />
    </TopRowShareSlot>
  );
}
