import type { JSX } from 'react';
import type { SettingsHeldChange } from '@canopy/protocol/remote-control/shell';
import { WarningIcon } from '../../icons/AppIcons';
import { Tooltip } from '../../primitives/Tooltip';

export const QUEUED_MESSAGE_SETTINGS_HELD_TITLE = 'New settings are waiting';

export const SETTINGS_HELD_CHANGE_LABELS: Readonly<
  Record<SettingsHeldChange, string>
> = {
  model: 'model',
  thinking_level: 'thinking level',
  agent: 'agent',
  plan_mode: 'plan mode',
  plugins: 'plugins',
  tools: 'tools',
  instructions: 'agent instructions',
  approval_rules: 'approval rules',
  delegation: 'delegation',
  codex_preferences: 'Codex preferences',
  account: 'account',
  organization: 'organization',
};

const STEER_EFFECT =
  'Steer adds this message to the current reply without them.';

function joinLabels(labels: readonly string[]): string {
  return labels.length < 2
    ? (labels[0] ?? '')
    : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

export function queuedMessageSettingsHeldDescription({
  changes = [],
  steer,
  interrupt,
}: {
  readonly changes?: readonly SettingsHeldChange[];
  readonly steer: boolean;
  readonly interrupt: boolean;
}): string {
  const changed = joinLabels(
    changes.map((change) => SETTINGS_HELD_CHANGE_LABELS[change]),
  );
  return [
    changed
      ? `Changed: ${changed}. Background work is still running, so these changes wait until it finishes.`
      : 'Background work is still running, and your new settings wait until it finishes.',
    steer ? STEER_EFFECT : null,
    interrupt
      ? `Interrupt stops the ${steer ? '' : 'current '}reply, but this message still waits for the background work.`
      : null,
  ]
    .filter((sentence) => sentence !== null)
    .join(' ');
}

export function QueuedMessageSettingsHeldWarning({
  changes,
  steer,
  interrupt,
}: {
  readonly changes?: readonly SettingsHeldChange[];
  readonly steer: boolean;
  readonly interrupt: boolean;
}): JSX.Element {
  const description = queuedMessageSettingsHeldDescription({
    changes,
    steer,
    interrupt,
  });
  return (
    <Tooltip
      label={QUEUED_MESSAGE_SETTINGS_HELD_TITLE}
      description={description}
    >
      <span
        role="img"
        tabIndex={0}
        aria-label={QUEUED_MESSAGE_SETTINGS_HELD_TITLE}
        aria-description={description}
        data-testid="queued-message-settings-held-warning"
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-full fg-warning"
      >
        <WarningIcon size="sm" aria-hidden />
      </span>
    </Tooltip>
  );
}
