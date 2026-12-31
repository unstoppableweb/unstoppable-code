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

/** The one status line that closes a group of menu rows. */
export interface ActionMenuStatus {
  readonly tone: 'default' | 'failure';
  /** Unset while `loading`: the shared loading copy stands in. */
  readonly text?: string;
  /**
   * The first read is still running. The line shows the loading copy under
   * the `text` loading style, or a spinner under `spinner`.
   */
  readonly loading?: true;
}

/**
 * A status line beneath a group of menu rows: what the group's last choice
 * did (saved, still loading, failed). It wraps, unlike a row label.
 */
export function ActionMenuStatusLine({
  status,
  testId,
}: {
  readonly status: ActionMenuStatus;
  readonly testId?: string;
}): JSX.Element {
  if (status.tone === 'failure' && !status.loading) {
    // A failure in the menu's own terms: the warning glyph in the rows' icon
    // column and the copy where their labels start, wrapping as needed. No
    // tray: a banner's corners are larger than the menu's and cannot nest in
    // it, and the menu is already the surface.
    return (
      <Notice
        intent="destructive"
        shape="menu"
        surface="none"
        // The source name predates the shared line and is kept so existing
        // error reports keep grouping.
        errorSource="space-notification-menu-status-line"
        data-testid={testId}
      >
        {status.text}
      </Notice>
    );
  }
  // A plain row, not `MenuLabel`: the label truncates to one line and
  // owns its ink, and this line must wrap.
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
  /**
   * Block the label text from session replays, for a label that quotes
   * conversation content (Look up “selection”). The row and its icon stay
   * recorded. Applies to action rows.
   */
  readonly replayBlockLabel?: boolean;
  /**
   * The label is a user-authored title (a sidebar group's name): masked in
   * session replays, and the row's click is not autocaptured, so its text
   * never reaches analytics. Applies to action and label rows.
   */
  readonly userAuthoredLabel?: boolean;
  /**
   * Every row leads with an icon, so the labels line up down the menu; a
   * menu where every row's icon is `null` has no icon column at all. A run
   * of similar rows in one group (Close, Close others, Close to the right)
   * shares one icon: rows that repeat the icon above them leave the slot
   * empty, so only the first row of the run shows it.
   */
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly tooltip?: string;
  readonly richTooltip?: ReactNode;
  readonly richTooltipTestId?: string;
  readonly tone?: 'default' | 'destructive';
  /** Starts a new group: a hairline divider is drawn above this row. */
  readonly separatorBefore?: boolean;
  readonly testId?: string;
  /**
   * The gesture that does the same thing without the menu, shown after the
   * label (Select's `⌘ Click`), so the menu teaches the shortcut.
   */
  readonly shortcut?: string;
  /**
   * A single choice within a group: announced as a radio with `checked`, and
   * selecting it leaves the menu open so the group can show the outcome.
   */
  readonly role?: 'menuitem' | 'menuitemradio';
  readonly checked?: boolean;
  /** Work started by this row is in flight; announced via `aria-busy`. */
  readonly busy?: boolean;
  /** Heading rendered above this row, opening a labelled group of rows. */
  readonly sectionLabel?: string;
  /** One status line rendered beneath this row, closing its group. */
  readonly sectionStatus?: ActionMenuStatus;
  readonly sectionStatusTestId?: string;
}

/**
 * One row of an action menu: the shared recipe behind the sidebar worktree
 * menu and every other right-click or "…" menu. A leading icon on each row,
 * groups split by `separatorBefore`, submenus that open beside their row with
 * a trailing chevron, and removal rows in their own group at the bottom.
 */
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

/**
 * The icon a row shows: none when it continues a run of rows with the same
 * icon in its group, so a family of similar actions reads as one. The empty
 * slot keeps its width, so the labels stay aligned with the first row's.
 */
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

/**
 * The row style every action menu uses, on every host: the sidebar worktree
 * menu's quiet rows (small text, tertiary icons), so the labels lead, as
 * DESIGN.md asks of supporting glyphs.
 */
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

/**
 * A row's shortcut hint: plain trailing glyphs in the quietest menu ink, as
 * native menus draw them (no key caps in a menu row).
 */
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

/** A non-interactive label row, in the menu's row text style. */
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

/**
 * A row whose label is a user-authored title: PostHog's click autocapture
 * skips it, so a click anywhere on the row never sends the name
 * (`$el_text`), while the label's mask class hides it from replays. The
 * wrapper adds no box (`contents`), so the row lays out and is found by the
 * menu's keyboard navigation as any other row.
 */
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

/** Wraps a menu row in its hover card when the item supplies one. */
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

/** Renders action menu rows inside any menu surface or submenu. */
export function ActionMenuItems<K extends string>({
  items,
  onSelect,
}: {
  items: readonly ActionMenuItem<K>[];
  onSelect: (item: ActionMenuItem<K>) => void;
}): JSX.Element {
  // A menu whose rows carry no icon at all (the approval card's scope
  // choices) drops the icon column, so its labels start at the row's inset
  // instead of after an empty slot.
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
            // A row folded into a submenu (Split PR in More) keeps the hover
            // card that explains why it is disabled, as top-level rows do.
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
                  {/* A row is one line: a label too long for the menu ends in
                      an ellipsis instead of wrapping out of its 32px row. */}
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
