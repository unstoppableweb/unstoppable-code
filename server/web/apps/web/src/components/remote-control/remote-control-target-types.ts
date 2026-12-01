export type RemoteControlSidebarTarget =
  | {
      kind: 'workspace';
      workspaceLocalId: string;
    }
  | {
      kind: 'worktree';
      workspaceLocalId: string;
      worktreeLocalId: string;
    }
  | { kind: 'standalone-chat'; standaloneChatId: string }
  | { kind: 'empty' };
