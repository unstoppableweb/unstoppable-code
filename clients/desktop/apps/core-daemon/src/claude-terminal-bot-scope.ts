import { lstat, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  daemonBotStorageAuthority,
  type DaemonBotStorageAuthority,
} from './chat-repository-port';

export type ClaudeTerminalBotHome = (
  projectId: string,
) => Promise<string | undefined>;

export function createClaudeTerminalBotHome(
  dataRoot: string,
  bots: Pick<DaemonBotStorageAuthority, 'gitHome'> = daemonBotStorageAuthority(
    dataRoot,
  ),
): ClaudeTerminalBotHome {
  return async (projectId) => {
    if (!isBotProjectId(projectId)) return undefined;
    try {
      const home =
        projectId === APP_ADVISOR_PROJECT_ID
          ? join(dataRoot, 'app-workspaces', projectId, 'home')
          : await bots.gitHome(projectId);
      for (const directory of [dirname(home), home]) {
        const entry = await lstat(directory);
        if (entry.isSymbolicLink() || !entry.isDirectory()) return undefined;
      }
      return await realpath(home);
    } catch {
      return undefined;
    }
  };
}
