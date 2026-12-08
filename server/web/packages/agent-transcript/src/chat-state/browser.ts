export interface BrowserHandoff {
  handoffId: string;
  projectId: string;
  worktreeId: string;
  browserId: string;
  runtimeGeneration?: number;
  origin: { projectId: string; worktreeId: string; chatTabId: string };
  requestedAt: number;
}

export interface BrowserHandoffHydration {
  /** Monotonic process-local revision; an older hydration must not override live events. */
  revision: number;
  handoff: BrowserHandoff | null;
}

// ---------------------------------------------------------------------------
// JavaScript dialog types
// ---------------------------------------------------------------------------

export type BrowserJavaScriptDialogType =
  | 'alert'
  | 'confirm'
  | 'prompt'
  | 'beforeunload';

export type BrowserHandoffEvent = (
  | {
      type: 'handoff-requested';
      browserId: string;
      handoff: BrowserHandoff;
      revision: number;
    }
  | {
      type: 'handoff-released';
      browserId: string;
      handoffId: string;
      projectId: string;
      worktreeId: string;
      revision: number;
    }
) & { runtimeGeneration?: number };
