/**
 * What the home page's app windows play: the hero's demo and the feature
 * sections' demos, step by step, over states captured from the real app
 * (`./generated/*.generated.ts`). The state and target names here must match
 * the captured ones, so a change to them needs a new capture
 * (`./README.md`); a change to the timing does not.
 *
 * Copied from the home redesign lab's `app-mockup/demo-script.ts` and
 * `app-mockup/feature-scripts.ts` (Daniil, 2026-12-01 and 2026-12-02),
 * timelines only: the capture's own fields (queries, targets) stay with the
 * capture tool. Loaded with the player, never with the page.
 *
 * Step kinds, run one after another, once. Times are milliseconds.
 *   wait     rest
 *   move     the pointer glides to a target (`ms` long) and hovers it
 *   click    the pointer presses its target; `state` is what the window
 *            shows next (or `stream`, when the click starts an answer)
 *   state    show a captured state with no click: the agent's next step
 *   type     text appears in a target character by character, ending in
 *            `state`; `cps` is characters per second
 *   stream   the answer of `state` arrives the way the app streams text.
 *            The demos stream into the finished turn: what follows the
 *            answer there (its row of actions) comes when the text is in,
 *            so nothing folds away when the turn ends
 *   clock    starts the running turn's "Working for" clock at n seconds
 *
 * Each demo tells one idea in few beats, one calm thing at a time (Daniil,
 * 2026-12-03: "it's ok to decrease amount of details to make it feel simpler
 * and smoother").
 */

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

/**
 * The hero, one task from ask to shipped, one thing at a time, with a visible
 * action every few seconds (Daniil, 2026-12-03: show that the app can do a
 * lot). About 36 s; it ends on its last frame.
 */
export const HERO_TIMELINE: readonly DemoStep[] = [
  // One task from ask to shipped, one thing at a time, with a visible action
  // every few seconds (Daniil, 2026-12-03: more actions). About 36 s.
  { wait: 1100 },

  // 1. Turn the effort up for this one: the composer's effort slider.
  { move: 'effort', ms: 900 },
  { click: 'effort', state: 'effort-menu' },
  { wait: 450 },
  { move: 'effort-stop', ms: 450 },
  { click: 'effort-stop', state: 'effort-picked' },
  { wait: 500 },

  // 2. Ask for a follow-up in the open chat (the click closes the panel).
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

  // 3. While that agent works, start a second task from New task.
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

  // 4. Its agent gets going on its own: a file read, then a package install.
  { wait: 1300 },
  { state: 'new-reads' },
  { wait: 900 },
  { state: 'new-read' },
  { wait: 500 },

  // 5. Back to the first task: its agent has written the new file (13 s
  // into its turn), and the page in the Browser panel reloads with the button.
  { move: 'csv-row', ms: 800 },
  { click: 'csv-row', state: 'back', clock: 13 },
  { wait: 800 },
  { state: 'preview' },
  { wait: 900 },
  { state: 'testing' },
  // Another task's agent finishes meanwhile (its sidebar row).
  { wait: 1100 },
  { state: 'other-done' },
  { wait: 1000 },
  { state: 'tested' },
  { wait: 600 },
  // The answer streams in (19 s from Send, the turn's "Worked for 19s").
  { stream: 'answered', cps: 62 },
  { wait: 700 },
  // The second task's agent finishes too (its sidebar row).
  { state: 'new-done' },
  { wait: 500 },

  // 6. Try it in the Browser panel.
  { move: 'export-xlsx', ms: 900 },
  { click: 'export-xlsx', state: 'exported' },
  { wait: 1200 },

  // 7. Ship it: Create PR works for a moment, the pull request opens, its checks pass.
  { move: 'create-pr', ms: 900 },
  { click: 'create-pr', state: 'pr-creating' },
  { wait: 400 },
  // The pointer goes back to rest on the transcript.
  { move: 'answer', ms: 800 },
  { wait: 300 },
  { state: 'pr' },
  { wait: 1800 },
  { state: 'checks' },
  { wait: 1800 },
];

/** The home page's feature rows (`../home-alt/feature-scenes.tsx`). */
export type FeatureDemoId = 'workflow' | 'parallel' | 'limit';
