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

export const ActivityCardLayoutContext = createContext(false);

export function useInActivityCard(): boolean {
  return useContext(ActivityCardLayoutContext);
}

export const ACTIVITY_CARD_INSET_CLASS = 'px-[var(--row-x,10px)]';

type TriggerProps = Omit<
  ComponentPropsWithRef<'button'>,
  'children' | 'className' | 'onClick' | 'disabled' | 'title'
>;

export interface ActivityCardItemProps {
  readonly buttonProps?: TriggerProps;
  readonly icon?: ReactNode;
  readonly label: ReactNode;
  readonly title?: string;
  readonly children?: ReactNode;
  readonly actions?: ReactNode;
  readonly onClick?: MouseEventHandler<HTMLButtonElement>;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly ariaLabel?: string;
}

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
  readonly label?: string;
}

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
