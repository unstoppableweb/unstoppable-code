import { localPlatform } from '@/lib/local-platform';
import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { DictationSettingRows } from './DictationSettingRows';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { JSX } from 'react';
import {
  COMMAND_DEFINITIONS,
  type CommandDefinition,
  type CommandId,
} from '@/lib/keyboardShortcuts';
import {
  isPageAvailable,
  useAvailablePages,
} from '@/lib/navigation/page-availability';
import { SettingsShortcutRow } from '@canopy/ui-shared/components';
import { GlobalFocusShortcutSection } from './GlobalFocusShortcutSection';
import { SHORTCUT_SECTIONS } from './keyboardShortcutSections';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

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

/**
 * One command: its name on the leading side, its keys on the trailing side
 * as one cap. A command with no keys of its own is reached from the command
 * palette, and says so.
 */
function ShortcutRow({ command }: { command: CommandDefinition }): JSX.Element {
  return (
    <SettingsShortcutRow
      label={command.title}
      shortcut={command.shortcut ?? null}
      emptyLabel="Command palette"
      dataTestId={`shortcut-row-${command.id}`}
    />
  );
}

/**
 * Settings → Shortcuts: the system-wide shortcut, which can be
 * changed, Dictation while voice features are off (they move it to the
 * Voice tab), then every in-app shortcut, read only, in the groups people look
 * for them in. A command that opens a page shows only while the page is
 * available (a Labs page that is off, or the Feed before the Ledger is on,
 * is left out, as in the command palette).
 */
export function KeyboardShortcutsTab(): JSX.Element {
  // Subscribes to page availability, so the list follows Labs and flags.
  useAvailablePages();
  const voiceEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyVoiceFeatures.key),
  );
  const shown = (command: CommandDefinition): boolean =>
    command.page === undefined || isPageAvailable(command.page);

  return (
    <SettingsPage title="Shortcuts" dataTestId="settings-tab-shortcuts">
      <GlobalFocusShortcutSection />

      {/* Voice input sits with the keys that start it, until voice
          features move it to the Voice tab (CAN-8467). Hidden where
          dictation does not run. */}
      {!voiceEnabled && isVoiceDictationPlatform(localPlatform()) ? (
        <SettingsSection title="Dictation">
          <SettingsGroup>
            <DictationSettingRows />
          </SettingsGroup>
        </SettingsSection>
      ) : null}

      {SHORTCUT_SECTIONS.map((section) => {
        const commands = section.commandIds.map(findCommand).filter(shown);
        if (commands.length === 0) return null;
        return (
          <SettingsSection key={section.title} title={section.title}>
            <SettingsGroup>
              {commands.map((command) => (
                <ShortcutRow key={command.id} command={command} />
              ))}
            </SettingsGroup>
          </SettingsSection>
        );
      })}
    </SettingsPage>
  );
}
