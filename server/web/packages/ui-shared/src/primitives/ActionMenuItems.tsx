'use client';

import { Fragment, isValidElement, type JSX, type ReactNode } from 'react';
import {
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
  MenuRowStyleProvider,
  QUIET_MENU_ROW_STYLE,
  useMenuRowStyle,
} from './MenuItem';
import { NestedMenuFlyout } from './NestedMenuFlyout';
import { Tooltip } from './Tooltip';
import { HoverCard } from './HoverCard';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../lib/replay-privacy';
import { Notice } from './Notice';
import { LoadingIndicator } from './LoadingIndicatorStyle';

export interface ActionMenuStatus {
  readonly tone: 'default' | 'failure';
  readonly text?: string;
  readonly loading?: true;
}

export function ActionMenuStatusLine({
  status,
  testId,
}: {
  readonly status: ActionMenuStatus;
  readonly testId?: string;
}): JSX.Element {
  if (status.tone === 'failure' && !status.loading) {
    return (
      <Notice
        intent="destructive"
        shape="menu"
        surface="none"
        errorSource="space-notification-menu-status-line"
        data-testid={testId}
      >
        {status.text}
      </Notice>
    );
  }
  return (
    <div
      role="status"
      data-testid={testId}
      className="px-2 py-1 text-xs font-normal text-pretty fg-secondary"
    >
      {status.loading ? <LoadingIndicator /> : status.text}
    </div>
  );
}

interface ActionMenuItemBase<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly replayBlockLabel?: boolean;
  readonly userAuthoredLabel?: boolean;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly tooltip?: string;
  readonly richTooltip?: ReactNode;
  readonly richTooltipTestId?: string;
  readonly tone?: 'default' | 'destructive';
  readonly separatorBefore?: boolean;
  readonly testId?: string;
  readonly shortcut?: string;
  readonly role?: 'menuitem' | 'menuitemradio';
  readonly checked?: boolean;
  readonly busy?: boolean;
  readonly sectionLabel?: string;
  readonly sectionStatus?: ActionMenuStatus;
  readonly sectionStatusTestId?: string;
}

export type ActionMenuItem<K extends string = string> = ActionMenuItemBase<K> &
  (
    | {
        readonly kind?: 'action';
        readonly onSelect?: () => void;
        readonly submenu?: never;
      }
    | {
        readonly kind: 'submenu';
        readonly submenu: readonly ActionMenuItem<K>[];
        readonly onSelect?: never;
      }
    | {
        readonly kind: 'label';
        readonly onSelect?: never;
        readonly submenu?: never;
      }
  );

function isPropsRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

function sameIcon(a: ReactNode, b: ReactNode): boolean {
  if (!isValidElement(a) || !isValidElement(b) || a.type !== b.type) {
    return false;
  }
  const aProps = isPropsRecord(a.props) ? a.props : {};
  const bProps = isPropsRecord(b.props) ? b.props : {};
  const aKeys = Object.keys(aProps);
  return (
    aKeys.length === Object.keys(bProps).length &&
    aKeys.every((key) => Object.is(aProps[key], bProps[key]))
  );
}

export function actionMenuRowIcon<K extends string>(
  items: readonly ActionMenuItem<K>[],
  index: number,
): ReactNode {
  const item = items[index];
  if (!item) return null;
  const previous = items[index - 1];
  const continuesRun =
    previous !== undefined &&
    previous.kind !== 'label' &&
    item.kind !== 'label' &&
    item.separatorBefore !== true &&
    item.sectionLabel === undefined &&
    sameIcon(previous.icon, item.icon);
  return continuesRun ? null : item.icon;
}

export function ActionMenuRowStyle({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <MenuRowStyleProvider value={QUIET_MENU_ROW_STYLE}>
      {children}
    </MenuRowStyleProvider>
  );
}

export function ActionMenuShortcut({
  shortcut,
}: {
  readonly shortcut: string | undefined;
}): JSX.Element | null {
  if (shortcut === undefined) return null;
  return (
    <span
      className="ml-auto shrink-0 whitespace-nowrap pl-4 text-xs tabular-nums fg-quaternary"
      data-testid="worktree-menu-item-shortcut"
    >
      {shortcut}
    </span>
  );
}

export function ActionMenuLabelRow({
  label,
  userAuthored = false,
}: {
  label: string;
  userAuthored?: boolean;
}): JSX.Element {
  const rowStyle = useMenuRowStyle();
  return (
    <div
      className={`px-2 py-1 ${rowStyle.textStyle === 'small' ? 'text-xs' : 'text-s'} fg-tertiary${userAuthored ? ` ${REPLAY_MASK_CLASS}` : ''}`}
    >
      {label}
    </div>
  );
}

function ActionMenuUserAuthoredRow({
  userAuthored,
  children,
}: {
  userAuthored: boolean;
  children: JSX.Element;
}): JSX.Element {
  if (!userAuthored) return children;
  return (
    <div role="none" className={`contents ${AUTOCAPTURE_IGNORE_CLASS}`}>
      {children}
    </div>
  );
}

export function ActionMenuRichTooltip<K extends string>({
  item,
  children,
}: {
  item: ActionMenuItem<K>;
  children: JSX.Element;
}): JSX.Element {
  if (!item.richTooltip) {
    if (!item.tooltip) return children;
    return (
      <Tooltip
        replayBlock
        label={item.tooltip}
        tone="inverse"
        clamp={false}
        disabled={!item.tooltip}
        className="w-full"
      >
        <span
          tabIndex={item.disabled && item.tooltip ? 0 : undefined}
          className="w-full"
        >
          {children}
        </span>
      </Tooltip>
    );
  }
  return (
    <HoverCard
      content={item.richTooltip}
      dataTestId={item.richTooltipTestId}
      preferRightPlacement
      triggerWrapperClassName="w-full"
    >
      {children}
    </HoverCard>
  );
}

export function ActionMenuItems<K extends string>({
  items,
  onSelect,
}: {
  items: readonly ActionMenuItem<K>[];
  onSelect: (item: ActionMenuItem<K>) => void;
}): JSX.Element {
  const iconColumn = items.some((item) => item.icon != null);
  return (
    <>
      {items.map((item, index) => (
        <Fragment key={item.key}>
          {item.separatorBefore && <MenuDivider />}
          {item.sectionLabel !== undefined && (
            <MenuLabel>{item.sectionLabel}</MenuLabel>
          )}
          {item.kind === 'label' ? (
            <ActionMenuLabelRow
              label={item.label}
              userAuthored={item.userAuthoredLabel === true}
            />
          ) : item.kind === 'submenu' ? (
            <NestedMenuFlyout
              label={item.label}
              leading={actionMenuRowIcon(items, index)}
              disabled={item.disabled}
              triggerTestId={item.testId ?? item.key}
              menuTestId={`${item.testId ?? item.key}-menu`}
            >
              <ActionMenuItems items={item.submenu} onSelect={onSelect} />
            </NestedMenuFlyout>
          ) : (
            <ActionMenuUserAuthoredRow
              userAuthored={item.userAuthoredLabel === true}
            >
              <ActionMenuRichTooltip item={item}>
                <MenuItem
                  disabled={item.disabled}
                  tone={item.tone}
                  data-testid={item.testId}
                  role={item.role}
                  aria-checked={
                    item.role === 'menuitemradio'
                      ? item.checked === true
                      : undefined
                  }
                  aria-busy={item.busy === true ? true : undefined}
                  onClick={(event): void => {
                    event.preventDefault();
                    onSelect(item);
                  }}
                >
                  {iconColumn && (
                    <MenuItemIcon>
                      {actionMenuRowIcon(items, index)}
                    </MenuItemIcon>
                  )}
                  <span
                    className={`min-w-0 truncate ${item.replayBlockLabel === true ? REPLAY_BLOCK_CLASS : ''}${item.userAuthoredLabel === true ? ` ${REPLAY_MASK_CLASS}` : ''}`}
                  >
                    {item.label}
                  </span>
                  <ActionMenuShortcut shortcut={item.shortcut} />
                </MenuItem>
              </ActionMenuRichTooltip>
            </ActionMenuUserAuthoredRow>
          )}
          {item.sectionStatus && (
            <ActionMenuStatusLine
              status={item.sectionStatus}
              testId={item.sectionStatusTestId}
            />
          )}
        </Fragment>
      ))}
    </>
  );
}
