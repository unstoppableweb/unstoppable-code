import {
  type JSX,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type {
  GlobalInstructionsConfig,
  PreferencesData,
} from '@canopy/desktop-shared/types';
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
  ToggleSwitch,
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
import { GlobalInstructionsRows } from './GlobalInstructionsSettings';
import { LocalMemoryRows } from './LocalMemorySettings';
import { OrgMemoryRow } from './OrgMemorySettings';
import { ShowSuggestionsRow } from './SuggestionsSection';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from './SettingsLayout';

const PAGE_TITLE = 'Personalization';
const MEMORIES_TITLE = 'Your memories';
const MEMORIES_ROW_TEST_ID = 'settings-personalization-memories';
const NEXT_PROMPT_SWITCH_ID = 'settings-prompt-suggestions-enabled';
const NEXT_PROMPT_LABEL = 'Next prompt suggestions';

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

interface PersonalizationPreferences {
  readonly globalInstructions: GlobalInstructionsConfig;
  readonly promptSuggestionsEnabled: boolean;
}

function personalizationPreferences(
  preferences: PreferencesData,
): PersonalizationPreferences {
  return {
    globalInstructions: preferences.globalInstructions,
    promptSuggestionsEnabled: preferences.promptSuggestionsEnabled !== false,
  };
}

interface MainPageProps {
  readonly onOpenMemories: () => void;
  readonly onSyncUiChange: (state: MemorySyncSettingsUiState | null) => void;
}

/**
 * Personalization: what agents know about you and your way of working.
 * Instructions every chat and workflow run starts with, what the app
 * remembers, and the suggestions it offers.
 */
function PersonalizationMainPage({
  onOpenMemories,
  onSyncUiChange,
}: MainPageProps): JSX.Element {
  const [prefs, setPrefs] = useState<PersonalizationPreferences | null>(null);
  const memoryCount = useUserMemoryCount();

  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadPreferences()
      .then((preferences: PreferencesData) => {
        if (!cancelled) setPrefs(personalizationPreferences(preferences));
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setPrefs(null);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  function saveInstructions(next: GlobalInstructionsConfig): void {
    // Saved whole on every change, as typed; running sessions keep the
    // instructions they started with.
    setPrefs((current) =>
      current ? { ...current, globalInstructions: next } : current,
    );
    void window.api
      .savePreferences({ globalInstructions: next })
      .catch((error: unknown) => {
        // The text stays on screen; the next change saves it again.
        reportClientAppError(error);
      });
  }

  function saveNextPrompt(next: boolean): void {
    setPrefs((current) =>
      current ? { ...current, promptSuggestionsEnabled: next } : current,
    );
    void window.api
      .savePreferences({ promptSuggestionsEnabled: next })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setPrefs((current) =>
          current ? { ...current, promptSuggestionsEnabled: !next } : current,
        );
      });
  }

  return (
    <SettingsPage title={PAGE_TITLE} dataTestId="settings-tab-instructions">
      <SettingsSection
        title="Instructions"
        dataTestId="settings-global-instructions"
      >
        {prefs ? (
          // Blocked from session replay: the instruction text and scoped
          // rules. The section heading above stays recorded.
          <SettingsGroup blockFromReplay>
            <GlobalInstructionsRows
              config={prefs.globalInstructions}
              onChange={saveInstructions}
            />
          </SettingsGroup>
        ) : (
          <SettingsLoading rows={2} />
        )}
      </SettingsSection>

      <SettingsSection title="Memory" dataTestId="local-memory-settings">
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

      <SettingsSection title="Suggestions">
        <SettingsGroup>
          <ShowSuggestionsRow />
          <SettingsRow
            label={NEXT_PROMPT_LABEL}
            htmlFor={NEXT_PROMPT_SWITCH_ID}
            description="After a Claude or Codex turn, the empty composer shows a likely next message."
            control={
              <ToggleSwitch
                id={NEXT_PROMPT_SWITCH_ID}
                checked={prefs?.promptSuggestionsEnabled ?? false}
                disabled={prefs === null}
                label={NEXT_PROMPT_LABEL}
                onChange={saveNextPrompt}
                dataTestId="settings-prompt-suggestions-enabled"
              />
            }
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
 * "Your memories", one click below Personalization: the memories saved for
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
  const scopeBots = useMemoryScopeBots();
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
        <Surface variant="group" padding="none">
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

type PersonalizationView = 'main' | 'memories';

/**
 * Settings › Personalization (section `instructions`). "Your memories" opens
 * in place, with a back control to the tab.
 */
export function InstructionsTab(): JSX.Element {
  const [view, setView] = useState<PersonalizationView>('main');
  const [syncUi, setSyncUi] = useState<MemorySyncSettingsUiState | null>(null);
  const [syncView, setSyncView] = useState<MemorySyncPanelUiState | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const previousView = useRef<PersonalizationView>(view);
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
        <PersonalizationMainPage
          onOpenMemories={(): void => setView('memories')}
          onSyncUiChange={setSyncUi}
        />
      )}
    </div>
  );
}
