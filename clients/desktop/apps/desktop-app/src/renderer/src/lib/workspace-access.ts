/**
 * Workspace access mode threaded through the standard panel host.
 *
 * Retained transcript viewers mount the same chat surface the live chat uses.
 * Read-only is a property of the scope, provided once by the viewer host,
 * rather than a second set of components. Consumers hide the controls that
 * send, mutate or act on a turn, without restoring an execution host.
 */
import { createContext, useContext } from 'react';

export type WorkspaceAccess =
  | { readonly mode: 'read-write' }
  | {
      readonly mode: 'read-only';
      /**
       * `retained-chat`: an interrupted chat kept for reading. `live-share`:
       * another person's worktree or Cowork entry this person watches
       * (CAN-10120, D22); nothing here sends, edits, runs or approves.
       */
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
