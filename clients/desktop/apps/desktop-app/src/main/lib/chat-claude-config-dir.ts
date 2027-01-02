import type { PersistedChatTab } from '@canopy/desktop-shared/types';

export async function chatClaudeConfigDir(args: {
  projectId: string;
  worktreeId: string;
  cwd: string;
  tab: Pick<PersistedChatTab, 'interfaceMode'>;
}): Promise<string> {
  const { resolveClaudeModConfigDirectory } =
    await import('@canopy/desktop-shared/node/claude/claude-mod-admission-launch');
  if (
    args.tab.interfaceMode === 'claude-code' ||
    args.tab.interfaceMode === 'auto'
  ) {
    const { desktopTerminalEnvironmentFor } =
      await import('../terminal/worker-terminal');
    const terminalEnv = desktopTerminalEnvironmentFor(
      args.projectId,
      args.worktreeId,
    );
    return resolveClaudeModConfigDirectory({
      cwd: args.cwd,
      environment: false,
      ...(terminalEnv.CLAUDE_CONFIG_DIR !== undefined
        ? { claudeConfigDir: terminalEnv.CLAUDE_CONFIG_DIR }
        : {}),
      ...(terminalEnv.HOME ? { home: terminalEnv.HOME } : {}),
    });
  }
  return resolveClaudeModConfigDirectory({
    cwd: args.cwd,
    environment: { runtime: 'agent', workspaceId: args.projectId },
  });
}
