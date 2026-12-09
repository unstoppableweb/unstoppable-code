import type { WorkspacePort } from './port';

/** The one installed workspace port, shared by the port and its test-only reset. */
export const workspacePortState: { installed: WorkspacePort | undefined } = {
  installed: undefined,
};
