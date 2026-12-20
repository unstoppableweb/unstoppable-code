/**
 * CAN-10162 R5: the words for a workflow a Bot's mode stopped, or would
 * stop, before it runs unattended. Every surface (a run, its toast, a
 * schedule's preflight, a Bot's Schedules tab) reads them from the
 * structured block or facts, never from the gate's refusal text, and names
 * no internal class, preset or rule. The gate's text stays in the run's
 * details.
 */
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type {
  BotModeReadiness,
  BotModeStepActionClass,
  BotModeStepBlock,
} from '@canopy/protocol/bots/bot-mode-step-block';
import { botModeLabel } from './bot-mode-copy';

/** What a step does, in words a person reads after "a step that". */
const STEP_DOES: Readonly<Record<BotModeStepActionClass, string>> = {
  read: 'reads',
  'local-change': 'makes a change on this computer',
  external: 'acts outside this computer',
  merge: 'merges code',
  'send-message': 'sends a message',
  'share-settings-delete': 'shares, changes settings or deletes',
  shell: 'runs commands on this computer',
  unclassified: 'this mode can’t check',
};

export function botModeStepDoes(actionClass: BotModeStepActionClass): string {
  return STEP_DOES[actionClass];
}

/** A name for a Bot the window can't name. */
const UNNAMED_BOT = 'This Bot';

function possessive(name: string): string {
  return name === UNNAMED_BOT ? 'this Bot’s' : `${name}’s`;
}

/**
 * The headline for a run a Bot's mode stopped: what stopped and why, in
 * one line (`CI cost dashboard couldn’t run because Daedalus’s mode needs
 * your approval.`). `started`: an earlier step already ran.
 */
export function botModeBlockHeadline(input: {
  readonly workflowName: string;
  readonly botName: string | null;
  readonly block: BotModeStepBlock;
  readonly started: boolean;
}): string {
  const { workflowName, block } = input;
  const bot = possessive(input.botName ?? UNNAMED_BOT);
  const verb = input.started ? 'couldn’t finish' : 'couldn’t run';
  switch (block.reason) {
    case 'needs_approval':
      return `${workflowName} ${verb} because ${bot} mode needs your approval.`;
    case 'blocked':
      return `${workflowName} ${verb} because ${bot} mode doesn’t allow one of its steps.`;
    case 'unclassified':
      return `${workflowName} ${verb} because one of its steps runs only on Autopilot.`;
    case 'mode_unavailable':
      return `${workflowName} ${verb} because a Bot’s mode couldn’t be read.`;
  }
}

/**
 * Why, and why no one was asked: a scheduled or background run has no one
 * to ask, so a step that needs approval stops there instead of waiting.
 */
export function botModeBlockReason(input: {
  readonly botName: string | null;
  readonly block: BotModeStepBlock;
}): string {
  const { block } = input;
  const bot = input.botName ?? UNNAMED_BOT;
  const label = block.mode === null ? null : botModeLabel(block.mode);
  const does = STEP_DOES[block.actionClass];
  switch (block.reason) {
    case 'needs_approval':
      return `${bot} is on ${label ?? 'a mode'}, which asks you before a step that ${does}. A run in the background has no one to ask, so that step and the ones after it didn’t run.`;
    case 'blocked':
      return `${bot} is on ${label ?? 'a mode'}, which doesn’t allow a step that ${does}. The step didn’t run.`;
    case 'unclassified':
      return `A step ${does}, so it runs on its own only on Autopilot. The step didn’t run.`;
    case 'mode_unavailable':
      return 'The run couldn’t read a Bot’s mode, so it allowed only reads. The step didn’t run. Try again once the app is signed in and online.';
  }
}

/**
 * The short title for a stop: only a step the mode asks about needs the
 * person's approval; one it never allows, or a mode that couldn't be read,
 * is a stop, with nothing to approve.
 */
export function botModeBlockTitle(block: BotModeStepBlock): string {
  return block.reason === 'needs_approval'
    ? 'Needs your approval'
    : 'Stopped by Bot mode';
}

/** What the person can do next, for a block they can lift. */
export function botModeBlockCanReview(block: BotModeStepBlock): boolean {
  return block.botId !== null && block.reason !== 'mode_unavailable';
}

export interface BotModeReadinessCopy {
  readonly title: string;
  readonly body: string;
}

function stepList(names: readonly string[]): string {
  const shown = names.slice(0, 3);
  const more = names.length - shown.length;
  return more > 0
    ? `${shown.join(', ')} and ${String(more)} more`
    : shown.join(', ');
}

/**
 * The preflight's words for a schedule: whether its runs can go ahead
 * unattended at its Bots' modes now. Null when there is nothing to say.
 * A step only the run can decide is named as such, never promised.
 */
export function botModeReadinessCopy(
  readiness: BotModeReadiness,
  botName: string | null,
): BotModeReadinessCopy | null {
  switch (readiness.kind) {
    case 'ready':
    case 'unknown':
      return null;
    case 'checked-at-run':
      if (readiness.whole)
        return {
          title: 'Its steps are checked when it runs',
          body: `This workflow’s steps are known only when it runs, so ${possessive(botName ?? UNNAMED_BOT)} mode decides them then.`,
        };
      return {
        title: 'Some steps are checked when it runs',
        body: `${readiness.count === 1 ? 'One step runs' : `${String(readiness.count)} steps run`} another workflow or an action that resolves only then, so ${possessive(botName ?? UNNAMED_BOT)} mode decides ${readiness.count === 1 ? 'it' : 'them'} at that point.`,
      };
    case 'needs-mode': {
      const bot = botName ?? UNNAMED_BOT;
      const count = readiness.steps.length;
      const names = stepList(readiness.steps.map((step) => step.name));
      const first = readiness.steps[0];
      const does =
        first === undefined ? 'needs approval' : STEP_DOES[first.actionClass];
      const later =
        readiness.checkedAtRun > 0
          ? ` ${readiness.checkedAtRun === 1 ? 'One more step is' : `${String(readiness.checkedAtRun)} more steps are`} checked when it runs.`
          : '';
      return {
        title: `Can’t run on its own while ${bot} is on ${botModeLabel(readiness.mode)}`,
        body: `${count === 1 ? `Its step ${names}` : `${String(count)} steps (${names})`} need${count === 1 ? 's' : ''} ${botModeLabel(readiness.requiredMode)}: ${count === 1 ? 'it' : 'the first'} ${does}, and a scheduled run can’t ask you first.${later}`,
      };
    }
  }
}

/** The mode a Bot needs for every known step of a schedule to run alone. */
export function botModeReadinessNeeds(
  readiness: BotModeReadiness,
): BotMode | null {
  return readiness.kind === 'needs-mode' ? readiness.requiredMode : null;
}
