import type { JSX } from 'react';
import { findPanelLocation } from '@/lib/panels/panel-reveal';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import { PanelSurfacePicker } from './SidePanelEmptyState';

export interface NewTabPanelProps {
  readonly panelId: string;
  readonly worktreeKey: string;
}

export function NewTabPanel({
  panelId,
  worktreeKey,
}: NewTabPanelProps): JSX.Element {
  const layoutKey = usePanelLayoutStore(
    () => findPanelLocation(worktreeKey, panelId)?.layoutKey ?? null,
  );
  const groupId = usePanelLayoutStore(
    () => findPanelLocation(worktreeKey, panelId)?.groupId ?? null,
  );
  if (layoutKey === null || groupId === null) return <></>;
  return (
    <PanelSurfacePicker
      worktreeKey={worktreeKey}
      groupId={groupId}
      testId="new-tab-picker"
      addTab={(kind, opts): void => {
        usePanelLayoutStore.getState().addTab(layoutKey, groupId, kind, {
          ...(opts?.title !== undefined ? { title: opts.title } : {}),
          ...(opts?.instance !== undefined ? { instance: opts.instance } : {}),
        });
      }}
      onOpened={(): void => {
        usePanelLayoutStore.getState().closeTab(layoutKey, groupId, panelId);
      }}
    />
  );
}
