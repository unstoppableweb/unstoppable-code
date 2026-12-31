import { useMemo, useState, type JSX } from 'react';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { CognitionIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useInActivityCard } from '@canopy/ui-shared/components';
import {
  MemoryPanel,
  useMemoryScopeBotsState,
  type MemoryPanelScope,
  type MemorySyncPanelUiState,
} from '@canopy/ui-app/local-memory';
import {
  USER_MEMORY_SCOPE,
  notifyLocalMemory,
} from '@/client/ipc-local-memory-client';
import {
  PanelSection,
  useActivitySectionChrome,
} from '@/components/shared/panel-section';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useDesktopLocalMemoryClient } from '@/hooks/useDesktopLocalMemoryClient';
import {
  MEMORY_SYNC_VIEW_UI_STATE_KEYS,
  memorySyncViewSlice,
} from '@/lib/current-ui-state/memory-sync-ui-state';
import { useProjectsStore } from '@/stores/projectsStore';
import type { ActivitySectionRenderProps } from './activity-sections';
import {
  memorySectionBotName,
  memorySectionKey,
  memorySectionScopes,
} from './memory-section-scopes';

export function MemorySection({
  projectId,
  onEmptyChange,
}: ActivitySectionRenderProps & {
  onEmptyChange?: (empty: boolean) => void;
}): JSX.Element {
  const chrome = useActivitySectionChrome();
  // The card lists a few rows and grows with Show more; it scrolls as a whole.
  const inCard = useInActivityCard();
  const client = useDesktopLocalMemoryClient();
  const [syncView, setSyncView] = useState<MemorySyncPanelUiState | null>(null);
  useCurrentUiStateReporter(
    MEMORY_SYNC_VIEW_UI_STATE_KEYS['project-panel'],
    memorySyncViewSlice(syncView),
  );
  const project = useProjectsStore((state) =>
    state.projects.find((candidate) => candidate.id === projectId),
  );
  const projectName = project?.name ?? 'This project';
  // Private memory keeps this project's chats away from memories saved for
  // every project, so its panel lists only the project's own.
  const privateMemory = project?.privateMemory === true;
  // A Bot's page lists the Bot's own memory once main lists it (Bots on in
  // Labs, core.memory.scopes.list), or keeps it when that list cannot be
  // read; other pages read no Bot list at all.
  const scopeBots = useMemoryScopeBotsState(
    botIdForProjectId(projectId) === null ? null : client,
  );
  // By name, so a registry read that changes nothing keeps the same list.
  const botName = memorySectionBotName(scopeBots, projectId);
  const scopes = useMemo<MemoryPanelScope[]>(
    () =>
      memorySectionScopes({
        projectId,
        projectName,
        privateMemory,
        userScope: USER_MEMORY_SCOPE,
        botName,
      }),
    [projectId, projectName, privateMemory, botName],
  );
  return (
    <PanelSection icon={<CognitionIcon />} title="Memory" framelessBody="flex">
      <div
        data-testid="workspace-memory-section"
        className={
          inCard
            ? 'flex flex-col'
            : chrome === 'frameless'
              ? 'flex min-h-0 flex-1 flex-col'
              : 'flex max-h-120 flex-col'
        }
      >
        <MemoryPanel
          // A different project or Bot is a different list: start it fresh.
          key={memorySectionKey(scopes)}
          client={client}
          notify={notifyLocalMemory}
          scopes={scopes}
          showSettingsLink
          hideWhenEmpty={onEmptyChange !== undefined}
          onEmptyChange={onEmptyChange}
          onSyncViewChange={setSyncView}
        />
      </div>
    </PanelSection>
  );
}
