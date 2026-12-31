/** Portable read projection for the workspace Workflows panel (BOTS-18).
 * This is a renderer feed over existing host data, not a backend operation.
 * Hosts retain raw records, checkout paths, navigation and watcher management.
 */
export interface WorkflowsPanelScope {
  readonly panelId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly worktreeOnly: boolean;
  /**
   * Inside a Bot workspace with the Bots experiment on (BOTS-19): list the
   * workflows that run in this Bot, or the ones it made. Absent reads as
   * `runs-in`; every other workspace ignores it.
   */
  readonly botView?: WorkflowsPanelBotView;
}

export type WorkflowsPanelBotView = 'runs-in' | 'made-by';

/** The workspace the panel is scoped to, for its header mark (BOTS-19). */
export type WorkflowsPanelWorkspace =
  | {
      readonly kind: 'project';
      readonly badge: 'single-repo' | 'multi-repo' | 'cowork';
      readonly color?: string;
      readonly temporary?: boolean;
    }
  | { readonly kind: 'bot'; readonly botId: string };

/**
 * Where a row's workflow runs, when that is not the panel's own workspace
 * (BOTS-19). A project carries its display name; a Bot is named by the view.
 */
export type WorkflowsPanelTarget =
  | { readonly kind: 'bot'; readonly botId: string }
  | {
      readonly kind: 'project';
      readonly projectId: string;
      readonly name?: string;
    }
  | { readonly kind: 'several' };

/** Who made a row's workflow (BOTS-17 provenance), for its detail line. */
export type WorkflowsPanelMaker =
  | { readonly kind: 'you' }
  | { readonly kind: 'agent'; readonly projectName?: string }
  | { readonly kind: 'bot'; readonly botId: string };

/**
 * The maker line: a workflow's "Made by", or a schedule's "Added by", as the
 * Library words each.
 */
export interface WorkflowsPanelMakerLine {
  readonly line: 'made' | 'added';
  readonly by: WorkflowsPanelMaker;
}

/** Fields every row may carry for the shared row layout (BOTS-19). */
export interface WorkflowsPanelRowPlace {
  readonly target?: WorkflowsPanelTarget;
  readonly maker?: WorkflowsPanelMakerLine;
}

export type WorkflowsPanelKind = 'automation' | 'pipeline' | 'watcher';
export type WorkflowsPanelTypeFilter =
  | 'all'
  | 'automations'
  | 'pipelines'
  | 'watchers';
export type WorkflowsPanelRunStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'watching'
  | 'success'
  | 'failure'
  | 'skipped'
  | 'canceled'
  | 'missed'
  | 'fired'
  | 'delivery-failed';

export interface WorkflowsPanelUpcomingEntry extends WorkflowsPanelRowPlace {
  readonly key: string;
  readonly activityId: string;
  readonly name: string;
  readonly occursAt: number;
  readonly withinSoonWindow: boolean;
}

export interface WorkflowsPanelLibraryRow extends WorkflowsPanelRowPlace {
  readonly key: string;
  readonly id: string;
  readonly kind: WorkflowsPanelKind;
  readonly name: string;
  /** Original name before the display fallback, preserving search behavior. */
  readonly searchName: string;
  readonly trigger: string;
  readonly status: string;
  readonly reviewNeeded?: boolean;
  readonly title?: string;
}

export interface WorkflowsPanelRunRow extends WorkflowsPanelRowPlace {
  readonly key: string;
  readonly kind: WorkflowsPanelKind;
  readonly name: string;
  readonly status: WorkflowsPanelRunStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface WorkflowsPanelSnapshot {
  readonly workspaceLabel: string;
  readonly worktreeLabel: string;
  readonly hasWorktrees: boolean;
  readonly canCreate: boolean;
  /** The header's mark; absent on a host that does not describe it. */
  readonly workspace?: WorkflowsPanelWorkspace;
  /**
   * A Bot workspace with the Bots experiment on: offer the Runs in this Bot
   * and Made by this Bot views (BOTS-19).
   */
  readonly botViews?: boolean;
  readonly now: number;
  readonly upcoming: readonly WorkflowsPanelUpcomingEntry[];
  readonly library: readonly WorkflowsPanelLibraryRow[];
  readonly runs: readonly WorkflowsPanelRunRow[];
  readonly loadErrors: readonly string[];
  readonly loading: boolean;
  readonly runsLoading: boolean;
  readonly runsError: string | null;
}

export type WorkflowsPanelIntent =
  | { readonly kind: 'create' }
  | { readonly kind: 'activity'; readonly id: string }
  | { readonly kind: 'library'; readonly key: string }
  | { readonly kind: 'run'; readonly key: string }
  | { readonly kind: 'retry' }
  | { readonly kind: 'retry-runs' };

export interface WorkflowsPanelClient {
  /** One retained, live feed per mounted scope; disposal releases its sources. */
  readonly subscribe: (
    scope: WorkflowsPanelScope,
    listener: (snapshot: WorkflowsPanelSnapshot) => void,
  ) => () => void;
  readonly dispatch: (
    scope: WorkflowsPanelScope,
    intent: WorkflowsPanelIntent,
  ) => void;
}
