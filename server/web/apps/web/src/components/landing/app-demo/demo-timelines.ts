export interface DemoStep {
  readonly wait?: number;
  readonly move?: string;
  readonly ms?: number;
  readonly click?: string;
  readonly state?: string;
  readonly clock?: number;
  readonly type?: string;
  readonly cps?: number;
  readonly stream?: string;
}

export const HERO_TIMELINE: readonly DemoStep[] = [
  { wait: 1100 },

  { move: 'effort', ms: 900 },
  { click: 'effort', state: 'effort-menu' },
  { wait: 450 },
  { move: 'effort-stop', ms: 450 },
  { click: 'effort-stop', state: 'effort-picked' },
  { wait: 500 },

  { move: 'composer', ms: 600 },
  { click: 'composer', state: 'effort' },
  { wait: 250 },
  { type: 'composer', state: 'typed', cps: 21 },
  { wait: 300 },
  { move: 'send', ms: 450 },
  { click: 'send', state: 'sent' },
  { wait: 1100 },
  { state: 'reading' },
  { wait: 500 },

  { move: 'new-task', ms: 900 },
  { click: 'new-task', state: 'new-task' },
  { wait: 350 },
  { move: 'new-task-composer', ms: 600 },
  { click: 'new-task-composer' },
  { wait: 200 },
  { type: 'new-task-composer', state: 'new-task-typed', cps: 22 },
  { wait: 300 },
  { move: 'send', ms: 450 },
  { click: 'send', state: 'created' },

  { wait: 1300 },
  { state: 'new-reads' },
  { wait: 900 },
  { state: 'new-read' },
  { wait: 500 },

  { move: 'csv-row', ms: 800 },
  { click: 'csv-row', state: 'back', clock: 13 },
  { wait: 800 },
  { state: 'preview' },
  { wait: 900 },
  { state: 'testing' },
  { wait: 1100 },
  { state: 'other-done' },
  { wait: 1000 },
  { state: 'tested' },
  { wait: 600 },
  { stream: 'answered', cps: 62 },
  { wait: 700 },
  { state: 'new-done' },
  { wait: 500 },

  { move: 'export-xlsx', ms: 900 },
  { click: 'export-xlsx', state: 'exported' },
  { wait: 1200 },

  { move: 'create-pr', ms: 900 },
  { click: 'create-pr', state: 'pr-creating' },
  { wait: 400 },
  { move: 'answer', ms: 800 },
  { wait: 300 },
  { state: 'pr' },
  { wait: 1800 },
  { state: 'checks' },
  { wait: 1800 },
];

export type FeatureDemoId = 'workflow' | 'parallel' | 'limit';
