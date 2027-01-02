import type { ClaudeModsHookError } from './useClaudeMods';
import {
  CLAUDE_MODS_UPDATE_ERROR_COPY,
  CLAUDE_PROJECT_SERVERS_COPY,
} from './claudeModsCopy';

export function claudeProjectServersErrorText(
  error: ClaudeModsHookError,
): string {
  switch (error) {
    case 'digest-changed':
      return CLAUDE_PROJECT_SERVERS_COPY.changedWhileAsking;
    case 'plugin-not-found':
      return CLAUDE_PROJECT_SERVERS_COPY.gone;
    case 'authority-unreadable':
      return CLAUDE_PROJECT_SERVERS_COPY.unreadable;
    default:
      return CLAUDE_MODS_UPDATE_ERROR_COPY[error];
  }
}
