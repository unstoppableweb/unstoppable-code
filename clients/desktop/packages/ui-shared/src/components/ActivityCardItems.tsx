import {
  createContext,
  useContext,
  type ComponentPropsWithRef,
  type JSX,
  type MouseEventHandler,
  type ReactNode,
} from 'react';
import { Button } from '../primitives/Button';
import { ListRow, ListRowStatic } from '../primitives/ListRow';
import { Tooltip } from '../primitives/Tooltip';
import { PlayIcon, RetryIcon, StopFilledIcon } from '../icons/AppIcons';

/**
 * True inside the Activity card. A section body reads it to draw its card
 * form: one row per item, status on the left, quiet facts and actions on the
 * right (the vocabulary below), instead of the side panel's richer rows.
 */
export const ActivityCardLayoutContext = createContext(false);

export function useInActivityCard(): boolean {
  return useContext(ActivityCardLayoutContext);
}

/** The card's inset for content that is not a row (labels, notes, text). */
export const ACTIVITY_CARD_INSET_CLASS = 'px-[var(--row-x,10px)]';

type TriggerProps = Omit<
  ComponentPropsWithRef<'button'>,
  'children' | 'className' | 'onClick' | 'disabled' | 'title'
>;

export interface ActivityCardItemProps {
  /** Menu anchors, progress popovers and other button semantics. */
  readonly buttonProps?: TriggerProps;
  /** A status glyph or a quiet 14px icon, in the leading slot. */
  readonly icon?: ReactNode;
  readonly label: ReactNode;
  /** The full text for a label that may be cut. */
  readonly title?: string;
  /** Quiet facts at the right end (`42s`, `$3.10`): `ActivityCardState`. */
  readonly children?: ReactNode;
  /** The row's inline buttons: `ActivityCardIconAction`, links. */
  readonly actions?: ReactNode;
  /** Opens the item. Absent, the row is plain text with its actions. */
  readonly onClick?: MouseEventHandler<HTMLButtonElement>;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly ariaLabel?: string;
}

/**
 * One item in an Activity card section. Status lives on the left (a status
 * glyph in the icon slot); the right end holds quiet facts and, apart from
 * them, the row's actions.
 */
export function ActivityCardItem({
  buttonProps,
  icon,
  label,
  title,
  children,
  actions,
  onClick,
  disabled,
  testId,
  ariaLabel,
}: ActivityCardItemProps): JSX.Element {
  // Leading icons are quieter than the list row's default; status glyphs
  // keep their own colors.
  const leading =
    icon === undefined ? undefined : (
      <span className="inline-flex fg-tertiary">{icon}</span>
    );
  const trailing =
    children === undefined ||
    children === null ||
    children === false ? undefined : (
      <span className="inline-flex items-center gap-2">{children}</span>
    );
  // The sidebar's fade at the cut instead of an ellipsis. A block of its
  // own, so the list row's ellipsis never draws.
  const text = (
    <span className="block truncate-fade text-xs" title={title}>
      {label}
    </span>
  );
  if (onClick === undefined && !buttonProps) {
    return (
      <ListRowStatic
        icon={leading}
        trailing={trailing}
        actions={actions}
        actionsReveal={false}
        disabled={disabled}
        data-testid={testId}
        aria-label={ariaLabel}
      >
        {text}
      </ListRowStatic>
    );
  }
  return (
    <ListRow
      {...buttonProps}
      icon={leading}
      trailing={trailing}
      actions={actions}
      // Actions stay up: a running script's Stop is how you find it.
      actionsReveal={false}
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      aria-label={ariaLabel}
    >
      {text}
    </ListRow>
  );
}

/** Whole-row actions share the item's hit area, typography and hover fill. */
export function ActivityActionRow({
  icon,
  label,
  ...props
}: ActivityCardItemProps): JSX.Element {
  return (
    <ActivityCardItem
      {...props}
      icon={
        icon == null ? (
          <span aria-hidden className="size-4" />
        ) : (
          <span className="inline-flex fg-secondary">{icon}</span>
        )
      }
      label={
        <span className={icon == null ? 'fg-accent' : 'fg-primary'}>
          {label}
        </span>
      }
    />
  );
}

/** A row's quiet fact at its right end (`12m`, `Open`). */
export function ActivityCardState({
  children,
  tone = 'quiet',
}: {
  readonly children: ReactNode;
  readonly tone?: 'quiet' | 'warning';
}): JSX.Element {
  return (
    <span
      className={`shrink-0 tabular-nums ${tone === 'warning' ? 'fg-warning' : 'fg-tertiary'}`}
    >
      {children}
    </span>
  );
}

/** The quiet last line of a long section (`Show more`). */
export function ActivityCardShowMore({
  children,
  onClick,
  testId,
}: {
  readonly children: ReactNode;
  readonly onClick?: MouseEventHandler<HTMLButtonElement>;
  readonly testId?: string;
}): JSX.Element {
  const text = <span className="text-xs fg-tertiary">{children}</span>;
  if (onClick === undefined) {
    return <ListRowStatic data-testid={testId}>{text}</ListRowStatic>;
  }
  return (
    <ListRow onClick={onClick} data-testid={testId}>
      {text}
    </ListRow>
  );
}

/**
 * A quiet label over a group of rows (`Uncommitted`, `Completed`). The same
 * air above every label, the first included, so the gap under the section
 * header equals the gap between groups: 8 above its 16px line, 4 below.
 */
export function ActivityCardGroup({
  children,
  trailing,
}: {
  readonly children: ReactNode;
  readonly trailing?: ReactNode;
}): JSX.Element {
  return (
    <div
      className={`flex h-7 items-end justify-between gap-2 pb-1 text-caption fg-tertiary ${ACTIVITY_CARD_INSET_CLASS}`}
    >
      <span className="min-w-0 truncate">{children}</span>
      {trailing}
    </div>
  );
}

/**
 * A full-width notice line inside a section. It takes the group label's 8px
 * of air above its line, so a section that opens on a note leaves the same
 * gap under its header as one that opens on a label or a row.
 */
export function ActivityCardNote({
  children,
  tone = 'quiet',
  testId,
}: {
  readonly children: ReactNode;
  readonly tone?: 'quiet' | 'warning';
  readonly testId?: string;
}): JSX.Element {
  return (
    <p
      data-testid={testId}
      className={`pt-2 pb-1 text-caption ${ACTIVITY_CARD_INSET_CLASS} ${tone === 'warning' ? 'fg-warning' : 'fg-tertiary'}`}
    >
      {children}
    </p>
  );
}

/**
 * A row's icon action: the 28px quiet icon button with corners nested inside
 * the row's, so its hover fill follows the row's curve. `-mr-0.5` takes the
 * row's 4px actions inset to 2px, so the gap matches the 2px above and below.
 */
export function ActivityCardIconAction({
  buttonProps,
  revealOnHover = false,
  label,
  children,
  onClick,
  disabled,
  testId,
}: {
  readonly buttonProps?: TriggerProps;
  /** Keep its space in the row. Touch and keyboard users can still reach it. */
  readonly revealOnHover?: boolean;
  readonly label: string;
  readonly children: ReactNode;
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
  readonly disabled?: boolean;
  readonly testId?: string;
}): JSX.Element {
  return (
    <span
      className={`-mr-0.5 inline-flex ${
        revealOnHover
          ? 'opacity-0 transition-opacity group-hover/list-row:opacity-100 group-focus-within/list-row:opacity-100 pointer-coarse:opacity-100'
          : ''
      }`}
    >
      <Tooltip label={label}>
        <Button
          {...buttonProps}
          variant="ghost"
          size="sm"
          iconOnly
          iconShape="nested"
          aria-label={label}
          onClick={onClick}
          disabled={disabled}
          data-testid={testId}
        >
          {children}
        </Button>
      </Tooltip>
    </span>
  );
}

interface ActivityCardActionProps {
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
  readonly disabled?: boolean;
  readonly testId?: string;
  /** Overrides the default name (`Run`, `Stop`). */
  readonly label?: string;
}

/** Starts a script or hook that is not running. Filled, like Stop. */
export function ActivityCardRunAction({
  label = 'Run',
  ...props
}: ActivityCardActionProps): JSX.Element {
  return (
    <ActivityCardIconAction label={label} {...props}>
      <PlayIcon size="xs" fill="currentColor" />
    </ActivityCardIconAction>
  );
}

/** Stops (or cancels, while queued) a running item. */
export function ActivityCardStopAction({
  label = 'Stop',
  ...props
}: ActivityCardActionProps): JSX.Element {
  return (
    <ActivityCardIconAction label={label} {...props}>
      <StopFilledIcon size="xs" />
    </ActivityCardIconAction>
  );
}

/** Picks a paused item back up. */
export function ActivityCardResumeAction({
  label = 'Resume',
  ...props
}: ActivityCardActionProps): JSX.Element {
  return (
    <ActivityCardIconAction label={label} {...props}>
      <PlayIcon size="xs" fill="currentColor" />
    </ActivityCardIconAction>
  );
}

export function ActivityCardRetryAction({
  label = 'Try again',
  ...props
}: ActivityCardActionProps): JSX.Element {
  return (
    <ActivityCardIconAction label={label} {...props}>
      <RetryIcon />
    </ActivityCardIconAction>
  );
}

/**
 * An action with no clear icon (`Log in`, `Share`): an accent link at the
 * row's value size, on the values' right edge, underlined on hover.
 */
export function ActivityCardLinkAction({
  children,
  onClick,
  disabled,
  testId,
}: {
  readonly children: string;
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
  readonly disabled?: boolean;
  readonly testId?: string;
}): JSX.Element {
  return (
    <span className="inline-flex h-7 items-center pr-1.5 text-xs">
      <Button
        // The app's one link look: accent ink, underlined on hover.
        variant="link"
        onClick={onClick}
        disabled={disabled}
        data-testid={testId}
      >
        {children}
      </Button>
    </span>
  );
}

/**
 * A section's lead text (Summary): a title and caption where a group label
 * would sit, in the row label's style.
 */
export function ActivityCardText({
  title,
  children,
}: {
  readonly title?: ReactNode;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <div
      className={`flex flex-col gap-0.5 pb-1 pt-2 ${ACTIVITY_CARD_INSET_CLASS}`}
    >
      {title === undefined ? null : (
        <p className="text-xs fg-primary">{title}</p>
      )}
      {children === undefined ? null : (
        <div className="text-caption fg-tertiary">{children}</div>
      )}
    </div>
  );
}
