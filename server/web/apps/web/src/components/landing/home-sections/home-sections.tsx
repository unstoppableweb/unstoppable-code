import type { CSSProperties, JSX, ReactNode } from 'react';
import {
  LandingCell,
  LandingGrid,
  LandingSection,
  LandingTitleLines,
  landingTextClass,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import homeStyles from '@/components/landing/home/unstoppable-home.module.css';
import { CellField } from './cell-fields';
import styles from './home-sections.module.css';

/**
 * Two more home page sections (Daniil, 2026-12-03, picked from the
 * new-section lab): "Put the routine work on a schedule", a week calendar
 * with a block per run, and "Everything a task needs, in one window", six
 * cells. Each is a whole `LandingSection` in the feature rows' title and
 * subtitle placement, on the dark band the feature rows sit on, so both go
 * after the feature rows and before the FAQ. Server-rendered, no script.
 */

const TITLE_CLASS = landingTitleClass({
  wide: 'display-m',
  medium: 'display-m',
  compact: 'display-s',
});
const TEXT_L_CLASS = landingTextClass('text-l');

/** The feature rows' head: the title in five columns, the subtitle beside
 * it. `bodyOnThirdCard` starts the subtitle on the third card's left edge
 * on the wide grid, for a section whose head stands over three cards. */
function Head({
  id,
  lines,
  body,
  bodyOnThirdCard = false,
}: {
  id: string;
  lines: readonly [string, string];
  body: string;
  bodyOnThirdCard?: boolean;
}): JSX.Element {
  return (
    <LandingGrid className={`${homeStyles.feature} ${styles.head}`}>
      <LandingCell col={[1, 6]} row={1}>
        <h2 className={TITLE_CLASS} id={id}>
          <LandingTitleLines lines={lines} />
        </h2>
      </LandingCell>
      <LandingCell
        col={[9, 13]}
        row={1}
        align="start"
        className={`${homeStyles.featureBody} ${bodyOnThirdCard ? styles.bodyOnThirdCard : ''}`}
      >
        <p className={TEXT_L_CLASS}>{body}</p>
      </LandingCell>
    </LandingGrid>
  );
}

function Option({
  id,
  band,
  children,
}: {
  id: string;
  band: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <LandingSection
      className={`${styles.option} ${band ? styles.onBand : ''}`}
      aria-labelledby={id}
    >
      {children}
    </LandingSection>
  );
}

/* ---------- Everything a task needs ---------- */

/*
 * Facts: the in-app browser lets agents click, type, fill and save pages
 * (docs/browser-automation.md); terminals per worktree and Claude's terminal
 * mode (FAQ); Code Graph is a local index queried by Claude and Codex, built
 * with no model calls (docs/code-graph.md); built-in Code Review workflows
 * for Claude, Codex or both, with pull request comments (built-in pipelines);
 * import of projects, chats and memory from Claude Code and Codex
 * (docs/external-project-import.md); one Add installs an MCP server for
 * every set-up agent, Linear and GitHub are first-class (parity registry).
 */
const CELLS: readonly {
  readonly title: string;
  readonly body: string;
}[] = [
  {
    title: 'A built-in browser',
    body: 'Agents open your app, click, type and fill forms, and check their own work before it reaches you.',
  },
  {
    title: 'A terminal in every worktree',
    body: 'Run commands beside the agent, or switch a Claude chat to terminal mode and keep your settings and hooks.',
  },
  {
    title: 'Code Graph',
    body: 'A local index of each worktree that Claude and Codex can query. Building it makes no model calls.',
  },
  {
    title: 'Code review',
    body: 'Built-in review workflows run Claude, Codex or both, and can comment on the pull request.',
  },
  {
    title: 'Import what you have',
    body: 'Bring your projects, chats and memory over from Claude Code and Codex.',
  },
  {
    title: 'Connectors',
    body: 'Add an MCP server once and every agent you set up can use it. GitHub and Linear are built in.',
  },
  {
    // The Memory panel's personal and project memories, and the agents'
    // search of earlier chats (docs/parity/registry.yaml: local-memory-panel,
    // agent-chat-history-search).
    title: 'Memory',
    body: 'Personal and project memories carry from chat to chat, and agents can search your earlier chats.',
  },
];

/** The cells the section shows as cards, in order: the browser, the
 * terminal and Code Graph, then code review, memory and connectors (Daniil,
 * 2026-12-03: "add it" to each of the last three). Import is not shown. */
const CARDS: readonly number[] = [0, 1, 2, 3, 6, 5];

export function HomeInTheApp(): JSX.Element {
  return (
    <Option id="home-in-the-app" band>
      <Head
        id="home-in-the-app"
        lines={['Everything a task', 'needs, in one window']}
        body="Each agent gets the tools a developer would reach for, so the work is checked before it comes back to you."
        bodyOnThirdCard
      />
      <LandingGrid className={styles.afterHead}>
        <LandingCell col={[1, 13]}>
          {/* Three tall cards in a row, in the releases' card (Daniil,
              2026-12-03: "same style of the cards like in the changelog,
              maybe even make the cards taller"), three to a row; `CARDS` picks
              which. */}
          <ul className={`${styles.cells} ${styles.cards}`}>
            {CARDS.map((index, card) => {
              const cell = CELLS[index];
              if (!cell) return null;
              return (
                <li key={cell.title}>
                  <span className={styles.art}>
                    <CellField card={card} />
                  </span>
                  <h3 className={styles.itemTitle}>{cell.title}</h3>
                  <p className={styles.itemBody}>{cell.body}</p>
                </li>
              );
            })}
          </ul>
        </LandingCell>
      </LandingGrid>
    </Option>
  );
}

/* ---------- Put routine work on a schedule ---------- */

/*
 * Facts: a workflow's trigger is a cron schedule or a single run at a set
 * time, added under Workflows, Library, Trigger (docs/pipelines.md;
 * `packages/protocol/src/automations`). The week is an example; "Code
 * review" is a built-in workflow.
 *
 * An abstract calendar (Daniil, 2026-12-03: fewer days and cards, the
 * lines fading out at their ends as in the subscriptions section, the
 * cards wide and low): four days across, four hours down, one card for each
 * of four scheduled workflows (Daniil, 2026-12-03: "let's try 4 rows here,
 * not 3, and add 1 more calendar event").
 */
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu'] as const;

/** The hours down the side: a row is one hour, so a card's time is its
 * row's (Daniil, 2026-12-03). */
const HOURS = ['08:00', '09:00', '10:00', '11:00'] as const;

const RUNS: readonly {
  readonly name: string;
  readonly when: string;
  /** Its day's column, from 1. */
  readonly day: number;
  /** On a phone a card is three days wide: the column it starts at there. */
  readonly phoneDay: number;
  /** Its hour's row, from 1. */
  readonly slot: number;
  /** The next one to run, in the accent. */
  readonly next?: boolean;
  /** How tall it is, for how long it runs: an hour's row is 112, and a
   * whole hour is 106, 3 clear of the line above and of the one under. */
  readonly length: number;
}[] = [
  {
    name: 'Check failing tests',
    when: 'Every day at 08:00',
    day: 2,
    phoneDay: 2,
    slot: 1,
    next: true,
    length: 48,
  },
  {
    name: 'Code review',
    when: 'Weekdays at 09:00',
    day: 1,
    phoneDay: 1,
    slot: 2,
    length: 106,
  },
  {
    name: 'Draft release notes',
    when: 'Once, Thu at 10:00',
    day: 4,
    phoneDay: 2,
    slot: 3,
    length: 80,
  },
  {
    name: 'Update dependencies',
    when: 'Wednesdays at 11:00',
    day: 3,
    phoneDay: 3,
    slot: 4,
    length: 80,
  },
];

export function HomeSchedule(): JSX.Element {
  return (
    <Option id="home-schedule" band>
      <Head
        id="home-schedule"
        lines={['Put the routine work', 'on a schedule']}
        body="Save any workflow and give it a trigger: a cron schedule, or one run at a set time. The results are waiting when you sit down."
      />
      <LandingGrid className={styles.afterHead}>
        <LandingCell col={[1, 13]}>
          {/* One block to the development spacing guide. */}
          <div className={styles.week} data-landing-guide-block="">
            <span className={styles.weekLines} aria-hidden="true" />
            {DAYS.map((day, index) => (
              <span
                key={day}
                className={`${styles.weekDay} ${styles.weekSmall}`}
                style={{ gridColumn: index + 1 }}
                aria-hidden="true"
              >
                {day}
              </span>
            ))}
            {HOURS.map((hour, index) => (
              <span
                key={hour}
                className={`${styles.weekHour} ${styles.weekSmall}`}
                style={{ gridRow: index + 2 }}
                aria-hidden="true"
              >
                {hour}
              </span>
            ))}
            {RUNS.map((run) => (
              <div
                key={run.name}
                className={styles.run}
                data-next={run.next ?? false}
                data-short={run.length < 72}
                style={weekVars({
                  '--day': String(run.day),
                  '--phone-day': String(run.phoneDay),
                  '--slot': String(run.slot + 1),
                  '--len': `${run.length}px`,
                })}
              >
                <div className={styles.runText}>
                  <p className={styles.runName}>{run.name}</p>
                  <p className={`${styles.runWhen} ${styles.weekSmall}`}>
                    {run.when}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </LandingCell>
      </LandingGrid>
    </Option>
  );
}

function weekVars(values: Record<string, string>): CSSProperties {
  return values;
}
