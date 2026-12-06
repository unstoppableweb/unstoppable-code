'use client';

import type { JSX, ReactNode } from 'react';
import {
  DetailMoreMenu,
  Dot,
  SettingsMarkLabel,
  SettingsRowsRow,
  StatusLabel,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  ComputerIcon,
  LogoutIcon,
  PauseIcon,
  PlayIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import { useSettingsPrivacy } from '../host';
import { withPrivacyClass } from '../account/privacy-class';
import {
  MESSAGING_CHANGE_COMPUTER_LABEL,
  MESSAGING_DISCONNECT_LABEL,
  MESSAGING_PAUSE_LABEL,
  MESSAGING_RESUME_LABEL,
} from './messaging-apps-copy';
import { MessagingChannelMark } from './MessagingChannelMark';
import { useMessagingAppList } from './messaging-app-list';

/**
 * A linked identity's More menu (the design review, 2026-12-03): Pause or
 * Resume, Change computer, then Disconnect. An action a row can't take is
 * left out; one that is the row's fix button is left out too, so a row never
 * offers the same action twice.
 */
export interface MessagingAppMenu {
  /** `true` offers Resume, `false` Pause; absent offers neither. */
  readonly paused?: boolean;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onChangeComputer?: () => void;
  readonly onDisconnect?: () => void;
}

function menuItems(
  menu: MessagingAppMenu,
  testIdPrefix: string,
): readonly DetailMoreMenuItem[] {
  const items: DetailMoreMenuItem[] = [];
  if (menu.paused === true && menu.onResume !== undefined)
    items.push({
      id: 'resume',
      label: MESSAGING_RESUME_LABEL,
      icon: <PlayIcon size={16} aria-hidden />,
      testId: `${testIdPrefix}-resume`,
      onSelect: menu.onResume,
    });
  if (menu.paused === false && menu.onPause !== undefined)
    items.push({
      id: 'pause',
      label: MESSAGING_PAUSE_LABEL,
      icon: <PauseIcon size={16} aria-hidden />,
      testId: `${testIdPrefix}-pause`,
      onSelect: menu.onPause,
    });
  if (menu.onChangeComputer !== undefined)
    items.push({
      id: 'change-computer',
      label: MESSAGING_CHANGE_COMPUTER_LABEL,
      icon: <ComputerIcon size={16} aria-hidden />,
      testId: `${testIdPrefix}-change`,
      onSelect: menu.onChangeComputer,
    });
  if (menu.onDisconnect !== undefined)
    items.push({
      id: 'disconnect',
      label: MESSAGING_DISCONNECT_LABEL,
      icon: <LogoutIcon size={16} aria-hidden />,
      testId: `${testIdPrefix}-disconnect`,
      onSelect: menu.onDisconnect,
      destructive: true,
    });
  return items;
}

export interface MessagingAppRowProps {
  readonly channel: MessagingChannelId;
  /** The identity or the channel: "Acme · Slack", "Slack". */
  readonly title: ReactNode;
  /** Whether the title names a person or workspace, for replay privacy. */
  readonly privateTitle?: boolean;
  /** The row's one line of state. */
  readonly state: ReactNode;
  /** The state is a problem: drawn in the attention ink. */
  readonly attention?: boolean;
  /**
   * The link starts work now: active, available, on an online computer that
   * is listening. In the Connected list it puts the connection dot on the
   * mark; a paused, offline or not-listening row says so in its state line.
   */
  readonly working?: boolean;
  /** A short label after the state, such as "Needs update". */
  readonly badge?: ReactNode;
  /** At most one button that fixes the row, or connects it. */
  readonly fix?: ReactNode;
  /** A linked identity's More menu; absent on an Available row. */
  readonly menu?: MessagingAppMenu;
  /**
   * The menu's accessible name, such as the workspace's name. Where the
   * host records replays it falls back to `menuFallbackName`.
   */
  readonly menuName?: string;
  readonly menuFallbackName?: string;
  readonly testIdPrefix: string;
  /** Extra attributes for tests, such as the link's status. */
  readonly status?: string;
  /** Under the row: a failure or progress while it happens. */
  readonly children?: ReactNode;
}

/**
 * One row of Messaging apps: the channel's mark, its name (or the linked
 * identity's), one line of state, at most one fix button, and the More menu
 * for a linked identity. Every channel's rows use it, so each looks and
 * behaves the same (forms.md: a provider row is its name, one line of state
 * and its action).
 */
export function MessagingAppRow({
  channel,
  title,
  privateTitle = false,
  state,
  attention = false,
  working = false,
  badge,
  fix,
  menu,
  menuName,
  menuFallbackName,
  testIdPrefix,
  status,
  children,
}: MessagingAppRowProps): JSX.Element {
  const privacy = useSettingsPrivacy();
  const live = useMessagingAppList() === 'connected' && working;
  const items = menu === undefined ? [] : menuItems(menu, testIdPrefix);
  const name =
    privacy.blockClassName === '' || menuFallbackName === undefined
      ? (menuName ?? menuFallbackName ?? '')
      : menuFallbackName;
  return (
    <SettingsRowsRow
      dataTestId={`${testIdPrefix}-row`}
      label={
        <SettingsMarkLabel
          mark={
            live ? (
              <span className="relative flex size-4">
                <MessagingChannelMark channel={channel} />
                <Dot
                  tone="success"
                  data-testid={`${testIdPrefix}-connected-dot`}
                  className="absolute -bottom-0.5 -right-0.5"
                />
              </span>
            ) : (
              <MessagingChannelMark channel={channel} />
            )
          }
          title={
            <span
              className={withPrivacyClass(
                'wrap-anywhere',
                privateTitle ? privacy.blockClassName : '',
              )}
              data-messaging-status={status}
            >
              {title}
            </span>
          }
          subtitle={
            <span
              className="flex min-w-0 flex-wrap items-center gap-2"
              data-testid={`${testIdPrefix}-state`}
            >
              {attention ? (
                <StatusLabel tone="attention">{state}</StatusLabel>
              ) : (
                <span
                  className={withPrivacyClass(
                    'wrap-anywhere',
                    privacy.blockClassName,
                  )}
                >
                  {state}
                </span>
              )}
              {badge}
            </span>
          }
        />
      }
      control={
        fix === undefined && items.length === 0 ? undefined : (
          <>
            {fix}
            {items.length === 0 ? null : (
              <DetailMoreMenu
                name={name}
                variant="ghost"
                placement="bottom-right"
                triggerTestId={`${testIdPrefix}-more`}
                menuTestId={`${testIdPrefix}-menu`}
                items={items}
              />
            )}
          </>
        )
      }
    >
      {children}
    </SettingsRowsRow>
  );
}
