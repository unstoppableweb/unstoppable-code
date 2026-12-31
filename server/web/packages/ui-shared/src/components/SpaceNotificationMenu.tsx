import { Tooltip } from '../primitives/Tooltip';

import { useId, type JSX, type MouseEvent } from 'react';
import { BellIcon, CheckIcon } from '../icons/AppIcons';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { MenuItem, MenuItemIcon } from '../primitives/MenuItem';
import { NestedMenuFlyout } from '../primitives/NestedMenuFlyout';
import {
  ActionMenuStatusLine,
  type ActionMenuStatus,
} from '../primitives/ActionMenuItems';

export type SpaceNotificationMenuLevel = 'all' | 'attention' | 'mute';

export type SpaceNotificationMenuChoice = SpaceNotificationMenuLevel | null;

export interface SpaceNotificationMenuState {
  readonly status: 'loading' | 'ready' | 'saving' | 'failed';
  readonly override: SpaceNotificationMenuChoice;
  readonly selectionKnown?: boolean;
  readonly pendingChoice?: SpaceNotificationMenuChoice;
  readonly disabledReason?: string;
  readonly failure?: string;
}

export type SpaceNotificationMenuChoiceKey =
  | 'notify-all'
  | 'notify-attention'
  | 'notify-mute';

export interface SpaceNotificationMenuChoiceRow {
  readonly key: SpaceNotificationMenuChoiceKey;
  readonly choice: SpaceNotificationMenuChoice;
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly selectable: boolean;
}

export const SPACE_NOTIFICATION_MENU_HEADING = 'Notifications';

export const SPACE_NOTIFICATION_MENU_COPY = {
  signIn: 'Log in to choose notifications for this space.',
  writesClosed: 'Changing this isn’t available right now.',
  loadFailed: 'Couldn’t load notifications.',
  saveFailed: 'Couldn’t save. Try again.',
  changedElsewhere: 'This changed somewhere else. Showing the latest.',
  deliveryInProgress:
    'A notification is being delivered. Try again in a moment.',
  unconfirmed: 'Couldn’t confirm the change. Check your connection.',
} as const;

const LEVEL_LABELS: Record<SpaceNotificationMenuLevel, string> = {
  all: 'All activity',
  attention: 'Needs my attention',
  mute: 'Mute',
};

const LEVEL_DESCRIPTIONS: Record<SpaceNotificationMenuLevel, string> = {
  all: 'Notify me about everything in this space',
  attention:
    'Notify me only when work needs input, approval, or review, is blocked, or fails',
  mute: 'Send no notifications from this space',
};

const CHOICES: readonly {
  readonly key: SpaceNotificationMenuChoiceKey;
  readonly level: SpaceNotificationMenuLevel;
  readonly choice: SpaceNotificationMenuChoice;
}[] = [
  { key: 'notify-all', level: 'all', choice: null },
  { key: 'notify-attention', level: 'attention', choice: 'attention' },
  { key: 'notify-mute', level: 'mute', choice: 'mute' },
];

export function spaceNotificationMenuChoices(
  state: SpaceNotificationMenuState,
): readonly SpaceNotificationMenuChoiceRow[] {
  const known = state.selectionKnown ?? state.status !== 'loading';
  const disabled = !known || state.disabledReason !== undefined;
  const saving = state.status === 'saving';
  const level = state.override ?? 'all';
  const pendingLevel = saving ? (state.pendingChoice ?? 'all') : undefined;
  return CHOICES.map((row) => {
    const checked = known && level === row.level;
    return {
      key: row.key,
      choice: row.choice,
      label: LEVEL_LABELS[row.level],
      description: LEVEL_DESCRIPTIONS[row.level],
      checked,
      pending: !checked && pendingLevel === row.level,
      disabled,
      selectable: !checked && !disabled && !saving,
    };
  });
}

export function isSpaceNotificationMuted(
  state: SpaceNotificationMenuState | undefined,
): boolean {
  if (!state) return false;
  const known = state.selectionKnown ?? state.status !== 'loading';
  return known && state.override === 'mute';
}

export function SpaceNotificationMenuChoiceIndicator({
  row,
}: {
  readonly row: SpaceNotificationMenuChoiceRow;
}): JSX.Element | null {
  if (row.checked) return <CheckIcon />;
  if (row.pending) return <LoadingSpinner tone="secondary" decorative />;
  return null;
}

export type SpaceNotificationMenuStatus = ActionMenuStatus;

export function spaceNotificationMenuStatus(
  state: SpaceNotificationMenuState,
): SpaceNotificationMenuStatus | undefined {
  if (state.status === 'loading') {
    return { tone: 'default', loading: true };
  }
  if (state.status === 'saving') return undefined;
  if (state.status === 'failed') {
    return {
      tone: 'failure',
      text: state.failure ?? SPACE_NOTIFICATION_MENU_COPY.saveFailed,
    };
  }
  return state.disabledReason === undefined
    ? undefined
    : { tone: 'default', text: state.disabledReason };
}

export function spaceNotificationMenuUnavailable(
  state: SpaceNotificationMenuState,
): boolean {
  return state.status === 'failed' && state.selectionKnown === false;
}

export interface SpaceNotificationMenuItemsProps {
  readonly state: SpaceNotificationMenuState;
  readonly onSelect: (choice: SpaceNotificationMenuChoice) => void;
  readonly testIdFor?: (suffix: string) => string | undefined;
}

export function SpaceNotificationMenuItems({
  state,
  onSelect,
  testIdFor,
}: SpaceNotificationMenuItemsProps): JSX.Element | null {
  const descriptionIdPrefix = useId();
  if (spaceNotificationMenuUnavailable(state)) return null;
  const status = spaceNotificationMenuStatus(state);
  const group = (
    <div
      role="group"
      aria-label={SPACE_NOTIFICATION_MENU_HEADING}
      aria-busy={state.status === 'loading' || state.status === 'saving'}
      data-testid={testIdFor?.('-notify')}
    >
      {spaceNotificationMenuChoices(state).map((row) => (
        <Tooltip
          key={row.key}
          label={row.description}
          clamp={false}
          replayBlock
          disabled={!row.description}
          className="w-full"
          allowShrink
        >
          <span
            className="w-full"
            tabIndex={row.disabled && row.description ? 0 : undefined}
          >
            <MenuItem
              role="menuitemradio"
              aria-checked={row.checked}
              aria-busy={row.pending ? true : undefined}
              disabled={row.disabled}
              aria-describedby={`${descriptionIdPrefix}-${row.key}`}
              touchTarget="coarse"
              data-testid={testIdFor?.(`-${row.key}`)}
              onClick={(event: MouseEvent<HTMLButtonElement>): void => {
                event.stopPropagation();
                if (row.selectable) onSelect(row.choice);
              }}
            >
              <MenuItemIcon>
                <SpaceNotificationMenuChoiceIndicator row={row} />
              </MenuItemIcon>
              {row.label}
              <span id={`${descriptionIdPrefix}-${row.key}`} hidden>
                {row.description}
              </span>
            </MenuItem>
          </span>
        </Tooltip>
      ))}
      {status && (
        <SpaceNotificationMenuStatusLine
          status={status}
          testId={testIdFor?.('-notify-status')}
        />
      )}
    </div>
  );
  return (
    <NestedMenuFlyout
      label={SPACE_NOTIFICATION_MENU_HEADING}
      leading={<BellIcon />}
      triggerTestId={testIdFor?.('-notify-submenu') ?? 'notify-submenu'}
      menuTestId={testIdFor?.('-notify-submenu-menu') ?? 'notify-submenu-menu'}
    >
      {group}
    </NestedMenuFlyout>
  );
}

export const SpaceNotificationMenuStatusLine = ActionMenuStatusLine;

export { SpaceNotificationMenuChoiceIndicator as SpaceNotificationMenuRowIcon };
