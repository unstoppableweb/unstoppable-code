import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { JSX } from 'react';
import {
  COMMAND_DEFINITIONS,
  type CommandDefinition,
  type CommandId,
  commandNamesOrchestrator,
  namedCommand,
} from '@/lib/keyboardShortcuts';
import {
  isPageAvailable,
  useAvailablePages,
} from '@/lib/navigation/page-availability';
import { SettingsShortcutRow } from '@canopy/ui-shared/components';
import { GlobalFocusShortcutSection } from './GlobalFocusShortcutSection';
import { PromptStashShortcutRow } from './PromptStashShortcutRow';
import { SHORTCUT_SECTIONS } from './keyboardShortcutSections';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { PROMPT_STASH_EXPERIMENT_ID } from '@canopy/desktop-shared/lib/labs-experiments';

function findCommand(commandId: CommandId): CommandDefinition {
  const command = COMMAND_DEFINITIONS.find((entry) => entry.id === commandId);
  if (command) {
    return command;
  }

  return {
    id: commandId,
    title: commandId,
    category: 'settings',
    keywords: [],
  };
}

function ShortcutRow({ command }: { command: CommandDefinition }): JSX.Element {
  const orchestratorName = useOrchestratorName();
  const { title } = namedCommand(command, orchestratorName);
  return (
    <SettingsShortcutRow
      label={
        commandNamesOrchestrator(command.id, orchestratorName) ? (
          <span className={REPLAY_MASK_CLASS}>{title}</span>
        ) : (
          title
        )
      }
      shortcut={command.shortcut ?? null}
      emptyLabel="Command palette"
      dataTestId={`shortcut-row-${command.id}`}
    />
  );
}

export function KeyboardShortcutsTab(): JSX.Element {
  useAvailablePages();
  const promptStashOn = useLabsExperimentEnabled(PROMPT_STASH_EXPERIMENT_ID);
  const shown = (command: CommandDefinition): boolean =>
    (command.id !== 'stash-prompt' || promptStashOn) &&
    (command.page === undefined || isPageAvailable(command.page));

  return (
    <SettingsPage title="Shortcuts" dataTestId="settings-tab-shortcuts">
      <GlobalFocusShortcutSection />

      {SHORTCUT_SECTIONS.map((section) => {
        const commands = section.commandIds.map(findCommand).filter(shown);
        if (commands.length === 0) return null;
        return (
          <SettingsSection key={section.title} title={section.title}>
            <SettingsGroup>
              {commands.map((command) =>
                command.id === 'stash-prompt' ? (
                  <PromptStashShortcutRow
                    key={command.id}
                    label={command.title}
                  />
                ) : (
                  <ShortcutRow key={command.id} command={command} />
                ),
              )}
            </SettingsGroup>
          </SettingsSection>
        );
      })}
    </SettingsPage>
  );
}
