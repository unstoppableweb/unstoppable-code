import { createContext, useContext } from 'react';

export type WorkspaceAccess =
  | { readonly mode: 'read-write' }
  | {
      readonly mode: 'read-only';
      readonly reason: 'retained-chat' | 'live-share';
    };

export const READ_WRITE_WORKSPACE_ACCESS: WorkspaceAccess = Object.freeze({
  mode: 'read-write',
});

export const WorkspaceAccessContext = createContext<WorkspaceAccess>(
  READ_WRITE_WORKSPACE_ACCESS,
);

export function useWorkspaceAccess(): WorkspaceAccess {
  return useContext(WorkspaceAccessContext);
}

export function useWorkspaceIsReadOnly(): boolean {
  return useContext(WorkspaceAccessContext).mode === 'read-only';
}
