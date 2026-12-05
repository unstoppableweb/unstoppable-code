import {
  type JSX,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  MemoryPanel,
  MemoryScopePicker,
  MemorySyncSettings,
  chosenMemoryScope,
  memoryScopeChoices,
  useMemoryScopeBots,
  type MemorySyncPanelUiState,
  type MemorySyncSettingsUiState,
} from '@canopy/ui-app/local-memory';
import {
  Button,
  SettingsButtonRow,
  SettingsRowsValue,
  Surface,
} from '@canopy/ui-shared/components';
import {
  USER_MEMORY_SCOPE,
  desktopMemorySyncClient,
  notifyLocalMemory,
} from '@/client/ipc-local-memory-client';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useDesktopLocalMemoryClient } from '@/hooks/useDesktopLocalMemoryClient';
import {
  MEMORY_SYNC_SETTINGS_UI_STATE_KEY,
  MEMORY_SYNC_VIEW_UI_STATE_KEYS,
  memorySyncSettingsSlice,
  memorySyncViewSlice,
} from '@/lib/current-ui-state/memory-sync-ui-state';
import { LocalMemoryRows } from './LocalMemorySettings';
import { OrgMemoryRow } from './OrgMemorySettings';
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from './SettingsLayout';

const PAGE_TITLE = 'Local memory';
const MEMORIES_TITLE = 'Your memories';
// Kept from when Memory was a section of Personalization.
const MEMORIES_ROW_TEST_ID = 'settings-personalization-memories';

/** The nearest scrolling ancestor, which Settings shares between its pages. */
function scrollParent(element: HTMLElement | null): HTMLElement | null {
  let node = element?.parentElement ?? null;
  while (node) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

function memoryCountLabel(count: number): string {
  if (count === 0) return 'None yet';
  return count === 1 ? '1 memory' : `${count} memories`;
}

/** How many memories are saved for every project, kept current. */
function useUserMemoryCount(): number | null {
  const client = useDesktopLocalMemoryClient();
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = (): void => {
      void client
        .list(USER_MEMORY_SCOPE.scope)
        .then((files) => {
          if (!cancelled) setCount(files.length);
        })
        .catch((error: unknown) => {
          // The row opens the list either way; it just shows no count.
          reportClientAppError(error);
          if (!cancelled) setCount(null);
        });
    };
    refresh();
    const stop = client.watch(USER_MEMORY_SCOPE.scope, refresh);
    return (): void => {
      cancelled = true;
      stop();
    };
  }, [client]);
  return count;
}

interface MainPageProps {
  readonly onOpenMemories: () => void;
  readonly onSyncUiChange: (state: MemorySyncSettingsUiState | null) => void;
}

/**
 * Memory: whether agents remember what they learn on this computer, how it
 * syncs, the organization's memory, and the way to the memories themselves.
 */
function MemoryMainPage({
  onOpenMemories,
  onSyncUiChange,
}: MainPageProps): JSX.Element {
  const memoryCount = useUserMemoryCount();
  return (
    <SettingsPage
      title={PAGE_TITLE}
      description="What agents remember on this computer."
      dataTestId="settings-tab-memory"
    >
      <SettingsSection dataTestId="local-memory-settings">
        <SettingsGroup>
          <LocalMemoryRows />
          <MemorySyncSettings
            placement="rows"
            sync={desktopMemorySyncClient}
            notify={notifyLocalMemory}
            onUiStateChange={onSyncUiChange}
          />
          <OrgMemoryRow />
          <SettingsButtonRow
            trailing="open"
            label={MEMORIES_TITLE}
            description="See, edit and delete what the app remembers."
            meta={
              memoryCount === null ? undefined : (
                <SettingsRowsValue
                  numeric
                  dataTestId="settings-personalization-memories-count"
                >
                  {memoryCountLabel(memoryCount)}
                </SettingsRowsValue>
              )
            }
            onClick={onOpenMemories}
            data-testid={MEMORIES_ROW_TEST_ID}
          />
        </SettingsGroup>
      </SettingsSection>
    </SettingsPage>
  );
}

interface MemoriesPageProps {
  readonly onBack: () => void;
  readonly onSyncUiChange: (state: MemorySyncSettingsUiState | null) => void;
  readonly onSyncViewChange: (view: MemorySyncPanelUiState | null) => void;
}

/**
 * "Your memories", one click below Memory: the memories saved for
 * every project, where they live on this computer, and the sync actions
 * that act on them (status, review merge, restore, delete from the cloud).
 */
function YourMemoriesPage({
  onBack,
  onSyncUiChange,
  onSyncViewChange,
}: MemoriesPageProps): JSX.Element {
  const client = useDesktopLocalMemoryClient();
  // With Bots on in Labs, a picker above the list shows one Bot's memories
  // instead; a Bot that is deleted or turned off falls back to your own.
  // Which Bots comes from main's scope list (core.memory.scopes.list).
  const scopeBots = useMemoryScopeBots(client);
  const choices = memoryScopeChoices(USER_MEMORY_SCOPE, scopeBots);
  const [scopeValue, setScopeValue] = useState(choices.user.value);
  const chosen = chosenMemoryScope(choices, scopeValue);
  // Settings keeps this page alive between visits, so forget a Bot that is
  // gone: turning Bots back on shows your own memories, not that Bot's.
  if (chosen.value !== scopeValue) setScopeValue(chosen.value);
  const openMemoryFolder = useCallback((): void => {
    void window.api.openMemoryDir();
  }, []);
  return (
    <SettingsPage
      title={MEMORIES_TITLE}
      description="Saved on this device and shared across your projects. Project memories are in each project's Memory panel."
      back={{ label: PAGE_TITLE, onClick: onBack }}
      dataTestId="settings-personalization-memories-page"
    >
      <SettingsSection dataTestId="user-memory-settings">
        {/* The search and the list in one box with the settings box's look,
            6px inside it: with the panel's own 10px row inset that puts a
            row's mark on the 16px edge the rows of the box below start on
            (a settings group would inset the rows a second time). The box
            grows with the list and the page scrolls. A memory opens in
            a dialog over the list; the page already has its title and its
            back. */}
        <Surface variant="subtle" padding="none">
          <div className="flex flex-col gap-2 p-1.5">
            <MemoryScopePicker
              choices={choices}
              value={chosen.value}
              onValueChange={setScopeValue}
              userLabel="Your memories"
            />
            {/* A new panel per scope, so an open memory or a pending
                delete never carries over to another scope's list. */}
            <MemoryPanel
              key={chosen.value}
              client={client}
              notify={notifyLocalMemory}
              scopes={[chosen.panelScope]}
              onSyncViewChange={onSyncViewChange}
              detail="dialog"
            />
          </div>
        </Surface>
      </SettingsSection>
      <SettingsSection>
        <SettingsGroup>
          <SettingsRow
            label="Memory folder"
            description="Where your memories are saved on this computer."
            control={
              <Button
                size="compact"
                variant="secondary"
                onClick={openMemoryFolder}
                data-testid="local-memory-open-folder"
              >
                Open folder
              </Button>
            }
          />
        </SettingsGroup>
      </SettingsSection>
      <MemorySyncSettings
        placement="manage"
        sync={desktopMemorySyncClient}
        notify={notifyLocalMemory}
        onUiStateChange={onSyncUiChange}
      />
    </SettingsPage>
  );
}

type MemoryView = 'main' | 'memories';

/**
 * Settings › Memory (section `memory`). "Your memories" opens in place, with
 * a back control to the tab.
 */
export function MemoryTab(): JSX.Element {
  const [view, setView] = useState<MemoryView>('main');
  const [syncUi, setSyncUi] = useState<MemorySyncSettingsUiState | null>(null);
  const [syncView, setSyncView] = useState<MemorySyncPanelUiState | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const previousView = useRef<MemoryView>(view);
  useCurrentUiStateReporter(
    MEMORY_SYNC_SETTINGS_UI_STATE_KEY,
    memorySyncSettingsSlice(syncUi),
  );
  useCurrentUiStateReporter(
    MEMORY_SYNC_VIEW_UI_STATE_KEYS.settings,
    memorySyncViewSlice(syncView),
  );

  // The scroller is shared with the page this one replaces: the memories open
  // at their top, and going back returns to the row that opened them.
  useLayoutEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    if (view === 'memories') {
      const scroller = scrollParent(anchorRef.current);
      if (scroller) scroller.scrollTop = 0;
      return;
    }
    document
      .querySelector(`[data-testid="${MEMORIES_ROW_TEST_ID}"]`)
      ?.scrollIntoView({ block: 'center' });
  }, [view]);

  return (
    <div ref={anchorRef} className="contents">
      {view === 'memories' ? (
        <YourMemoriesPage
          onBack={(): void => setView('main')}
          onSyncUiChange={setSyncUi}
          onSyncViewChange={setSyncView}
        />
      ) : (
        <MemoryMainPage
          onOpenMemories={(): void => setView('memories')}
          onSyncUiChange={setSyncUi}
        />
      )}
    </div>
  );
}
