'use client';

import type { JSX, ReactNode } from 'react';
import {
  DetailMoreMenu,
  ProviderStatusDot,
  type ProviderStatusDotTone,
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

export interface MessagingAppMenu {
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
  readonly title: ReactNode;
  readonly privateTitle?: boolean;
  readonly state: ReactNode;
  readonly attention?: boolean;
  readonly working?: boolean;
  readonly dot?: ProviderStatusDotTone | null;
  readonly badge?: ReactNode;
  readonly fix?: ReactNode;
  readonly menu?: MessagingAppMenu;
  readonly menuName?: string;
  readonly menuFallbackName?: string;
  readonly testIdPrefix: string;
  readonly status?: string;
  readonly children?: ReactNode;
}

export function MessagingAppRow({
  channel,
  title,
  privateTitle = false,
  state,
  attention = false,
  working = false,
  dot,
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
  const list = useMessagingAppList();
  const linked = list === null ? menu !== undefined : list === 'connected';
  const implied: ProviderStatusDotTone = !linked
    ? 'signed-out'
    : attention
      ? 'failed'
      : working
        ? 'connected'
        : 'idle';
  const tone = dot === undefined ? implied : dot;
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
          mark={<MessagingChannelMark channel={channel} />}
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
          status={
            tone === null ? undefined : (
              <ProviderStatusDot
                tone={tone}
                data-testid={`${testIdPrefix}-status-dot`}
              />
            )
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
