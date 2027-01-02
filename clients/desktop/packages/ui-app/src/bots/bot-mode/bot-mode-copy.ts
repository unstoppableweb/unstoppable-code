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
  readonly summary: string;
  readonly description: string;
}

export const BOT_MODE_COPY: Readonly<Record<BotMode, BotModeLevelCopy>> = {
  'read-only': {
    label: 'Read-only',
    summary: 'Looks and advises, changes nothing',
    description: 'Looks and advises. Changes nothing.',
  },
  'asks-first': {
    label: 'Asks first',
    summary: 'Asks before anything leaves your Mac',
    description: 'Works on what you ask. Asks before anything leaves your Mac.',
  },
  'decides-small-things': {
    label: 'Decides small things',
    summary: 'Asks before big steps, like merging',
    description:
      'Decides the obvious and tells you “decided: …, override?”. Asks before merging, messaging or sharing.',
  },
  autopilot: {
    label: 'Autopilot',
    summary: 'Never asks, even for risky steps',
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

export const AUTOPILOT_WILL: readonly string[] = [
  'merge and queue PRs, even past open comments',
  'message people (Slack, Linear, GitHub)',
  'share and publish Bots, skills, workflows',
  'change settings and permissions',
  'delete worktrees, branches and data',
];

export const AUTOPILOT_CONFIRM_WORD = 'AUTOPILOT';

export const BOT_MODE_ORDER: readonly BotMode[] = BOT_MODES;

export function botModeLabel(mode: BotMode): string {
  return BOT_MODE_COPY[mode].label;
}

export interface BotModeOrgScope {
  readonly name: string;
  readonly known: boolean;
}

export function botModeLimitCopy(org: BotModeOrgScope): string {
  return org.known
    ? 'Disabled by your organization'
    : `Couldn’t check ${org.name}’s limit`;
}

export function botModeSourceCopy(
  effective: Pick<
    EffectiveBotMode,
    'mode' | 'source' | 'cappedByOrg' | 'unconfirmed'
  >,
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
      return effective.unconfirmed === true
        ? `couldn’t confirm this Bot’s mode, so ${botModeLabel(effective.mode)} for now`
        : 'the built-in default';
  }
}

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
