import type { SlashCommandData } from '@canopy/desktop-shared/types';
import type { ChatEditor } from '@canopy/ui-rich/types';
import {
  extractCommandPrefix,
  getSlashCommandInsertText as sharedGetSlashCommandInsertText,
  useSlashCommands as sharedUseSlashCommands,
  type SlashCommandTriggerCharacter,
  type UseSlashCommandsResult,
} from '@canopy/ui-rich/plugins';

export type { SlashCommandTriggerCharacter } from '@canopy/ui-rich/plugins';

export function getSlashCommandInsertText(
  cmd: SlashCommandData,
  trigger: SlashCommandTriggerCharacter = '/',
): string {
  return sharedGetSlashCommandInsertText(cmd, trigger);
}

export { extractCommandPrefix };

export function useSlashCommands<
  TCommand extends SlashCommandData = SlashCommandData,
>(
  editor: ChatEditor,
  commands: TCommand[],
  isDiscovering: boolean,
  triggerCharacters?: readonly SlashCommandTriggerCharacter[],
): UseSlashCommandsResult<TCommand> {
  return sharedUseSlashCommands<TCommand>(editor, {
    commands,
    isDiscovering,
    ...(triggerCharacters ? { triggerCharacters } : {}),
  });
}
