export interface WorkflowsPanelScope {
  readonly panelId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly worktreeOnly: boolean;
  readonly botView?: WorkflowsPanelBotView;
}

export type WorkflowsPanelBotView = 'runs-in' | 'made-by';

export type WorkflowsPanelWorkspace =
  | {
      readonly kind: 'project';
      readonly badge: 'single-repo' | 'multi-repo' | 'cowork';
      readonly color?: string;
      readonly temporary?: boolean;
    }
  | { readonly kind: 'bot'; readonly botId: string };

export type WorkflowsPanelTarget =
  | { readonly kind: 'bot'; readonly botId: string }
  | {
      readonly kind: 'project';
      readonly projectId: string;
      readonly name?: string;
    }
  | { readonly kind: 'several' };

export type WorkflowsPanelMaker =
  | { readonly kind: 'you' }
  | { readonly kind: 'agent'; readonly projectName?: string }
  | { readonly kind: 'bot'; readonly botId: string };

export interface WorkflowsPanelMakerLine {
  readonly line: 'made' | 'added';
  readonly by: WorkflowsPanelMaker;
}

export interface WorkflowsPanelRowPlace {
  readonly target?: WorkflowsPanelTarget;
  readonly maker?: WorkflowsPanelMakerLine;
}

export type WorkflowsPanelKind = 'automation' | 'pipeline' | 'watcher';
export type WorkflowsPanelTab = 'runs' | 'schedule' | 'library';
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

export type WorkflowsPanelRowChange = 'turn-on' | 'turn-off' | 'run' | 'delete';

export interface WorkflowsPanelRowControls {
  readonly enabled: boolean;
  readonly manage: 'supported' | 'unsupported';
  readonly deletes?: 'schedule' | 'schedule_and_workflow';
  readonly pending?: WorkflowsPanelRowChange;
  readonly refusal?: string;
}

export interface WorkflowsPanelLibraryRow extends WorkflowsPanelRowPlace {
  readonly key: string;
  readonly id: string;
  readonly kind: WorkflowsPanelKind;
  readonly name: string;
  readonly searchName: string;
  readonly trigger: string;
  readonly status: string;
  readonly reviewNeeded?: boolean;
  readonly title?: string;
  readonly controls?: WorkflowsPanelRowControls;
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
  readonly workspace?: WorkflowsPanelWorkspace;
  readonly botViews?: boolean;
  readonly now: number;
  readonly upcoming: readonly WorkflowsPanelUpcomingEntry[];
  readonly library: readonly WorkflowsPanelLibraryRow[];
  readonly runs: readonly WorkflowsPanelRunRow[];
  readonly loadErrors: readonly string[];
  readonly loading: boolean;
  readonly runsLoading: boolean;
  readonly runsError: string | null;
  readonly tabs?: readonly WorkflowsPanelTab[];
  readonly kinds?: readonly WorkflowsPanelKind[];
  readonly timeZone?: string;
  readonly rowsOpen?: boolean;
}

export type WorkflowsPanelIntent =
  | { readonly kind: 'create' }
  | { readonly kind: 'activity'; readonly id: string }
  | { readonly kind: 'library'; readonly key: string }
  | { readonly kind: 'run'; readonly key: string }
  | {
      readonly kind: 'set-enabled';
      readonly id: string;
      readonly enabled: boolean;
    }
  | { readonly kind: 'run-now'; readonly id: string }
  | { readonly kind: 'delete'; readonly id: string }
  | { readonly kind: 'retry' }
  | { readonly kind: 'retry-runs' };

export interface WorkflowsPanelClient {
  readonly offers?: (scope: WorkflowsPanelScope) => boolean;
  readonly subscribeOffers?: (listener: () => void) => () => void;
  readonly subscribe: (
    scope: WorkflowsPanelScope,
    listener: (snapshot: WorkflowsPanelSnapshot) => void,
  ) => () => void;
  readonly dispatch: (
    scope: WorkflowsPanelScope,
    intent: WorkflowsPanelIntent,
  ) => void;
}
