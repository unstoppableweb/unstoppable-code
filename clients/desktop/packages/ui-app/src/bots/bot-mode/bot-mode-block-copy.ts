import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type {
  BotModeReadiness,
  BotModeStepActionClass,
  BotModeStepBlock,
} from '@canopy/protocol/bots/bot-mode-step-block';
import { botModeLabel } from './bot-mode-copy';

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

const UNNAMED_BOT = 'This Bot';

function possessive(name: string): string {
  return name === UNNAMED_BOT ? 'this Bot’s' : `${name}’s`;
}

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

export function botModeBlockTitle(block: BotModeStepBlock): string {
  return block.reason === 'needs_approval'
    ? 'Needs your approval'
    : 'Stopped by Bot mode';
}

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

export function botModeReadinessNeeds(
  readiness: BotModeReadiness,
): BotMode | null {
  return readiness.kind === 'needs-mode' ? readiness.requiredMode : null;
}
