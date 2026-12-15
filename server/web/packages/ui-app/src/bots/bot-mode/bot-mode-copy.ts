/**
 * Bot modes (CAN-10150, UI CAN-10158): the words for each mode and for where
 * a Bot's mode comes from. The ids and their order are the shared contract
 * in `@canopy/protocol/bots/bot-mode`; this file only names them.
 */
import {
  BOT_MODES,
  type BotMode,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import type { BotModeNudgeClass } from '@canopy/protocol/bots/bot-mode-nudge';
import {
  BotModeAsksFirstIcon,
  BotModeAutopilotIcon,
  BotModeDecidesIcon,
  BotModeReadOnlyIcon,
  type AppIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export interface BotModeLevelCopy {
  readonly label: string;
  readonly description: string;
}

export const BOT_MODE_COPY: Readonly<Record<BotMode, BotModeLevelCopy>> = {
  'read-only': {
    label: 'Read-only',
    description: 'Looks and advises. Changes nothing.',
  },
  'asks-first': {
    label: 'Asks first',
    description: 'Works on what you ask. Asks before anything leaves your Mac.',
  },
  'decides-small-things': {
    label: 'Decides small things',
    description:
      'Decides the obvious and tells you “decided: …, override?”. Asks before merging, messaging or sharing.',
  },
  autopilot: {
    label: 'Autopilot',
    description:
      'Approves everything itself, risky steps too. Never waits for you.',
  },
};

export const BOT_MODE_ICON: Readonly<Record<BotMode, AppIcon>> = {
  'read-only': BotModeReadOnlyIcon,
  'asks-first': BotModeAsksFirstIcon,
  'decides-small-things': BotModeDecidesIcon,
  autopilot: BotModeAutopilotIcon,
};

/** What Autopilot does without asking, shown before it is turned on. */
export const AUTOPILOT_WILL: readonly string[] = [
  'merge and queue PRs, even past open comments',
  'message people (Slack, Linear, GitHub)',
  'share and publish Bots, skills, workflows',
  'change settings and permissions',
  'delete worktrees, branches and data',
];

/** The word typed to turn Autopilot on. */
export const AUTOPILOT_CONFIRM_WORD = 'AUTOPILOT';

export const BOT_MODE_ORDER: readonly BotMode[] = BOT_MODES;

export function botModeLabel(mode: BotMode): string {
  return BOT_MODE_COPY[mode].label;
}

/**
 * The organization a mode depends on, as the person's window knows it.
 * `known` is false when its settings couldn't be read, so the limit shown is
 * the safe stand-in, not the organization's own.
 */
export interface BotModeOrgScope {
  readonly name: string;
  readonly known: boolean;
}

/** Why a mode above the limit can't be chosen. */
export function botModeLimitCopy(org: BotModeOrgScope): string {
  return org.known
    ? 'Disabled by your organization'
    : `Couldn’t check ${org.name}’s limit`;
}

/** Where a Bot's mode comes from, after "Now: <mode> ·". */
export function botModeSourceCopy(
  effective: EffectiveBotMode,
  org: BotModeOrgScope | null,
): string {
  if (effective.cappedByOrg && org !== null) {
    return org.known
      ? `limited by ${org.name}`
      : `couldn’t check ${org.name}’s limit, so ${botModeLabel(effective.mode)} for now`;
  }
  switch (effective.source) {
    case 'bot':
      return 'set for this Bot';
    case 'org-default':
      return org === null
        ? 'your organization’s default'
        : `${org.name}’s default`;
    case 'personal-default':
      return 'your default';
    case 'built-in':
      return 'the built-in default';
  }
}

/** The "use the default" row's label for a Bot. */
export function botModeUseDefaultLabel(
  fallback: EffectiveBotMode,
  org: BotModeOrgScope | null,
): string {
  const owner =
    fallback.source === 'org-default' && org !== null
      ? `${org.name}’s`
      : 'your';
  return `Use ${owner} default (${botModeLabel(fallback.mode)})`;
}

/**
 * The approval-streak card's words for each class (CAN-10160): what was
 * approved, after "You approved N of N", and what Autopilot would let the
 * Bot do. A closed table; nothing here comes from the Bot or the call.
 */
export const BOT_MODE_NUDGE_COPY: Readonly<
  Record<BotModeNudgeClass, { readonly approved: string; readonly ask: string }>
> = {
  merge: { approved: 'merges', ask: 'Let it merge on its own?' },
  'send-message': {
    approved: 'messages',
    ask: 'Let it send messages on its own?',
  },
  'share-settings-delete': {
    approved: 'sharing, settings and delete changes',
    ask: 'Let it share, change settings and delete on its own?',
  },
};
