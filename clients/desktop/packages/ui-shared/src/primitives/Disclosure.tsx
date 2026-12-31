'use client';

import {
  forwardRef,
  useId,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import {
  ChevronDownIcon,
  ChevronDownMediumIcon,
  ChevronRightMediumIcon,
} from '../icons/AppIcons';
import {
  Button,
  ControlButton,
  isAriaDisabled,
  swallowUnavailableClick,
} from './Button';
import { SHARED_CONTROL_RECIPES } from './control-button-shared';

export type DisclosureVariant = 'inline' | 'box';

export interface DisclosureProps {
  readonly label: ReactNode;
  readonly children?: ReactNode;
  readonly variant?: DisclosureVariant;
  readonly hint?: ReactNode;
  readonly meta?: ReactNode;
  readonly leadingIcon?: ReactNode;
  readonly defaultOpen?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly keepMounted?: boolean;
  readonly dataTestId?: string;
  readonly toggleTestId?: string;
  readonly className?: string;
}

const CHEVRON_SLOT_CLASS =
  'inline-flex size-4 shrink-0 items-center justify-center';

const CHEVRON_CLASS =
  'shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none';

const ROOT_CLASS: Readonly<Record<DisclosureVariant, string>> = {
  inline: 'flex min-w-0 flex-col gap-2',
  box: 'min-w-0 rounded-lg ring-[length:var(--border-hairline)] ring-line-base',
};

const BODY_CLASS: Readonly<Record<DisclosureVariant, string>> = {
  inline: 'flex min-w-0 flex-col gap-2',
  box: 'flex min-w-0 flex-col gap-2 px-4 pb-3',
};

export function Disclosure({
  label,
  children,
  variant = 'inline',
  hint,
  meta,
  leadingIcon,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  keepMounted = false,
  dataTestId = 'disclosure',
  toggleTestId,
  className,
}: DisclosureProps): JSX.Element {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = openProp ?? uncontrolledOpen;
  const bodyId = useId();
  const showBody = open || keepMounted;
  const toggle = (): void => {
    if (openProp === undefined) setUncontrolledOpen(!open);
    onOpenChange?.(!open);
  };
  return (
    <div
      className={
        className ? `${ROOT_CLASS[variant]} ${className}` : ROOT_CLASS[variant]
      }
      data-testid={dataTestId}
      data-state={open ? 'open' : 'closed'}
    >
      <ControlButton
        type="button"
        {...(variant === 'inline'
          ? {
              presentation: 'disclosure-inline',
              appearance: { extent: 'content' },
            }
          : { presentation: 'disclosure-box' })}
        aria-expanded={open}
        aria-controls={showBody ? bodyId : undefined}
        data-testid={toggleTestId ?? `${dataTestId}-toggle`}
        onClick={toggle}
      >
        {variant === 'inline' ? (
          <span className={CHEVRON_SLOT_CLASS}>
            <ChevronRightMediumIcon
              size="md"
              aria-hidden="true"
              className={`${CHEVRON_CLASS}${open ? ' rotate-90' : ''}`}
            />
          </span>
        ) : null}
        {leadingIcon ? (
          <span aria-hidden="true" className="flex shrink-0 items-center">
            {leadingIcon}
          </span>
        ) : null}
        <span
          className={variant === 'box' ? 'min-w-0 flex-1 truncate' : 'min-w-0'}
          title={
            variant === 'box' && typeof label === 'string' ? label : undefined
          }
        >
          {label}
          {!open && hint ? (
            <span className="font-normal fg-tertiary">
              {' · '}
              {hint}
            </span>
          ) : null}
        </span>
        {meta ? (
          <span className="shrink-0 text-xs font-normal fg-tertiary">
            {meta}
          </span>
        ) : null}
        {variant === 'box' ? (
          <span className={CHEVRON_SLOT_CLASS}>
            <ChevronDownMediumIcon
              size="md"
              aria-hidden="true"
              className={`${CHEVRON_CLASS} fg-secondary${open ? ' rotate-180' : ''}`}
            />
          </span>
        ) : null}
      </ControlButton>
      {showBody ? (
        <div
          id={bodyId}
          hidden={!open}
          className={open ? BODY_CLASS[variant] : undefined}
          data-testid={`${dataTestId}-body`}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

export interface RailSectionHeaderFrameProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children'
> {
  readonly label: string;
  readonly resting?: boolean;
  readonly sticky?: boolean;
  readonly belowChats?: boolean;
  readonly kind: 'projects' | 'chats';
  readonly actions?: ReactNode;
  readonly empty?: boolean;
  readonly expanded?: boolean;
  readonly returnToRows?: boolean;
  readonly touchTargets?: boolean;
  readonly labelSetsHeight?: boolean;
  readonly chevronTestId?: string;
  readonly toggleProps?: ButtonHTMLAttributes<HTMLButtonElement> &
    Record<`data-${string}`, string | undefined>;
}

export const RailSectionHeaderFrame = forwardRef<
  HTMLDivElement,
  RailSectionHeaderFrameProps
>(function RailSectionHeaderFrame(
  {
    label,
    kind,
    resting = false,
    sticky = true,
    belowChats = false,
    actions,
    empty = false,
    expanded,
    returnToRows = false,
    touchTargets = false,
    labelSetsHeight = false,
    chevronTestId,
    toggleProps,
    className = '',
    ...attributes
  },
  ref,
): JSX.Element {
  const projects = kind === 'projects';
  const height = touchTargets ? 'min-h-11' : 'h-8';
  const labelContent = (
    <span
      className={projects ? 'shrink-0 whitespace-nowrap' : 'min-w-0 truncate'}
    >
      {label}
    </span>
  );
  return (
    <div
      {...attributes}
      ref={ref}
      className={`group/rail-section group/section flex min-w-0 items-center gap-1 bg-sidebar px-1 ${projects ? 'sidebar-sticky-header group/workspaces z-10 shrink-0' : 'group/chats'} ${resting ? '' : 'group/sidebar-item'} ${sticky ? 'sticky' : ''} ${projects ? (belowChats ? (touchTargets ? 'top-11' : 'top-8') : 'top-0') : labelSetsHeight ? 'z-40 pt-3' : 'top-0 z-20'} ${labelSetsHeight ? '' : height} ${className}`}
    >
      {toggleProps ? (
        <button
          type="button"
          {...toggleProps}
          aria-expanded={returnToRows ? undefined : expanded}
          className={`focus-ring flex min-w-0 flex-1 items-center gap-1 rounded px-1 text-left text-s font-normal fg-quaternary transition-colors hover:fg-secondary group-focus-within/rail-section:fg-secondary ${height}`}
        >
          {labelContent}
          {!empty && (
            <ChevronDownMediumIcon
              data-testid={chevronTestId}
              size="md"
              className={`shrink-0 opacity-0 transition-[transform,opacity] group-hover/rail-section:opacity-100 ${
                returnToRows
                  ? 'rotate-180'
                  : expanded === false
                    ? '-rotate-90'
                    : ''
              }`}
            />
          )}
        </button>
      ) : (
        <span
          className={`flex min-w-0 flex-1 items-center px-1 text-s font-normal fg-quaternary ${height}`}
        >
          {labelContent}
        </span>
      )}
      {actions}
    </div>
  );
});

export interface NativeDisclosureProps extends Pick<
  DisclosureProps,
  | 'label'
  | 'children'
  | 'variant'
  | 'hint'
  | 'meta'
  | 'leadingIcon'
  | 'defaultOpen'
  | 'dataTestId'
  | 'toggleTestId'
  | 'className'
> {
  readonly description?: ReactNode;
  readonly [attribute: `data-${string}`]: string | undefined;
}

export function NativeDisclosure({
  label,
  children,
  variant = 'inline',
  hint,
  meta,
  leadingIcon,
  defaultOpen = false,
  dataTestId = 'native-disclosure',
  toggleTestId,
  className = '',
  description,
  ...dataAttributes
}: NativeDisclosureProps): JSX.Element {
  const rotation =
    variant === 'inline'
      ? '[&[open]>summary>[data-disclosure-chevron]]:rotate-90'
      : '[&[open]>summary>[data-disclosure-chevron]]:rotate-180';
  const chevron = (
    <span
      aria-hidden="true"
      data-disclosure-chevron=""
      className={`${CHEVRON_SLOT_CLASS} ${CHEVRON_CLASS}`}
    >
      {variant === 'inline' ? (
        <ChevronRightMediumIcon size="md" aria-hidden="true" />
      ) : (
        <ChevronDownMediumIcon
          size="md"
          aria-hidden="true"
          className="fg-secondary"
        />
      )}
    </span>
  );
  return (
    <details
      {...dataAttributes}
      open={defaultOpen}
      data-testid={dataTestId}
      className={`${ROOT_CLASS[variant]} ${rotation} [&[open]>summary_[data-disclosure-hint]]:hidden ${className}`}
    >
      <summary
        data-testid={toggleTestId ?? `${dataTestId}-toggle`}
        className={`${variant === 'inline' ? SHARED_CONTROL_RECIPES['disclosure-inline']({ extent: 'content' }) : SHARED_CONTROL_RECIPES['disclosure-box']} list-none [&::-webkit-details-marker]:hidden`}
      >
        {variant === 'inline' ? chevron : null}
        {leadingIcon ? (
          <span aria-hidden="true" className="flex shrink-0 items-center">
            {leadingIcon}
          </span>
        ) : null}
        <span className={variant === 'box' ? 'min-w-0 flex-1' : 'min-w-0'}>
          {label}
          {hint ? (
            <span data-disclosure-hint="" className="font-normal fg-tertiary">
              {' · '}
              {hint}
            </span>
          ) : null}
          {description ? (
            <span className="mt-0.5 block text-xs font-normal text-pretty fg-secondary">
              {description}
            </span>
          ) : null}
        </span>
        {meta ? (
          <span className="shrink-0 text-xs font-normal fg-tertiary">
            {meta}
          </span>
        ) : null}
        {variant === 'box' ? chevron : null}
      </summary>
      <div className={BODY_CLASS[variant]} data-testid={`${dataTestId}-body`}>
        {children}
      </div>
    </details>
  );
}

export type DisclosureChevronDirection = 'right' | 'down' | 'up';

const CHEVRON_DIRECTION_CLASS: Readonly<
  Record<DisclosureChevronDirection, string>
> = {
  right: '-rotate-90',
  down: '',
  up: 'rotate-180',
};

export interface DisclosureChevronProps {
  readonly direction: DisclosureChevronDirection;
  readonly size?: 'xs' | 'sm' | 'md';
  readonly animated?: boolean;
  readonly dataTestId?: string;
}

export function DisclosureChevron({
  direction,
  size = 'md',
  animated = false,
  dataTestId,
}: DisclosureChevronProps): JSX.Element {
  const className = `${animated ? CHEVRON_CLASS : 'shrink-0'} ${CHEVRON_DIRECTION_CLASS[direction]}`;
  return size === 'xs' ? (
    <ChevronDownIcon
      size="xs"
      aria-hidden="true"
      data-testid={dataTestId}
      className={className}
    />
  ) : (
    <ChevronDownMediumIcon
      size={size === 'sm' ? 'sm' : 'md'}
      aria-hidden="true"
      data-testid={dataTestId}
      className={className}
    />
  );
}

export type DisclosureToggleVariant =
  | 'section-chats'
  | 'section-workspaces'
  | 'sidebar-group'
  | 'tree'
  | 'tree-icon'
  | 'row'
  | 'usage-section'
  | 'usage-account'
  | 'reverted-turn'
  | 'tool-count'
  | 'summary'
  | 'summary-wrapping';

const SECTION_TOGGLE_CLASS =
  'focus-ring flex min-w-0 flex-1 items-center gap-1 rounded px-1 text-left text-s font-normal fg-quaternary transition-colors hover:fg-secondary';

const SUMMARY_TOGGLE_CLASS =
  "focus-ring focus-ring-stretched before:absolute before:inset-0 before:rounded-lg before:content-[''] flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2 text-left text-s pointer-coarse:min-h-11";

const DISCLOSURE_TOGGLE_CLASS: Readonly<
  Record<DisclosureToggleVariant, string>
> = {
  'section-chats': `${SECTION_TOGGLE_CLASS} group-hover/chats:fg-secondary group-focus-within/chats:fg-secondary`,
  'section-workspaces': `${SECTION_TOGGLE_CLASS} group-hover/workspaces:fg-secondary group-focus-within/workspaces:fg-secondary`,
  'sidebar-group':
    'focus-ring flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded text-left text-s font-normal fg-quaternary hover:fg-secondary group-focus-within/sidebar-item:fg-secondary pointer-coarse:h-11',
  tree: "focus-ring pointer-coarse:relative pointer-coarse:before:absolute pointer-coarse:before:-inset-y-3.5 pointer-coarse:before:-left-5.5 pointer-coarse:before:-right-1.5 pointer-coarse:before:content-[''] inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm fg-secondary hover:fg-primary",
  'tree-icon':
    'focus-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex rounded-sm fg-tertiary hover:fg-primary',
  row: 'group focus-ring flex items-center justify-between gap-3 rounded-sm text-left text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11',
  'usage-section':
    "group focus-ring flex flex-1 items-center rounded-sm text-left text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 after:absolute after:inset-0 after:content-['']",
  'usage-account':
    "group focus-ring flex flex-col gap-1.5 rounded-sm text-left text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 after:absolute after:inset-0 after:rounded-md after:content-['']",
  'reverted-turn':
    'focus-ring flex w-full items-center gap-2 rounded-md border px-3 py-1.5 text-left text-xs fg-secondary transition-colors hover:bg-subtle pointer-coarse:min-h-11',
  'tool-count':
    'focus-ring w-fit rounded-md text-xs font-medium fg-secondary transition-colors hover:fg-primary pointer-coarse:min-h-11',
  summary: SUMMARY_TOGGLE_CLASS,
  'summary-wrapping': `${SUMMARY_TOGGLE_CLASS} basis-full @min-[32rem]/turn-files:basis-0`,
};

const SECTION_HEIGHT_CLASS = 'h-8';
const TOUCH_SECTION_HEIGHT_CLASS = 'min-h-11';

export interface DisclosureToggleProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'className' | 'style' | 'type' | 'aria-expanded' | 'aria-controls'
> {
  readonly variant: DisclosureToggleVariant;
  readonly open: boolean | undefined;
  readonly bodyId?: string;
  readonly touchTarget?: boolean;
  readonly children: ReactNode;
}

export const DisclosureToggle = forwardRef<
  HTMLButtonElement,
  DisclosureToggleProps
>(function DisclosureToggle(
  { variant, open, bodyId, touchTarget = false, children, ...buttonProps },
  ref,
) {
  const unavailable =
    buttonProps.disabled === true ||
    isAriaDisabled(buttonProps['aria-disabled']);
  const sectionHeight =
    variant === 'section-chats' || variant === 'section-workspaces'
      ? ` ${touchTarget ? TOUCH_SECTION_HEIGHT_CLASS : SECTION_HEIGHT_CLASS}`
      : '';
  return (
    <button
      {...buttonProps}
      ref={ref}
      type="button"
      aria-expanded={open}
      aria-controls={bodyId}
      onClick={
        unavailable
          ? (event): void => {
              swallowUnavailableClick(event);
              event.stopPropagation();
            }
          : buttonProps.onClick
      }
      className={`${DISCLOSURE_TOGGLE_CLASS[variant]}${sectionHeight} disabled:cursor-not-allowed disabled:opacity-60 disabled:bg-transparent aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:bg-transparent`}
    >
      {children}
    </button>
  );
});

export interface DisclosureButtonProps {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly closedLabel: string;
  readonly openLabel: string;
  readonly dataTestId?: string;
}

export function DisclosureButton({
  open,
  onToggle,
  closedLabel,
  openLabel,
  dataTestId,
}: DisclosureButtonProps): JSX.Element {
  return (
    <Button
      size="compact"
      variant="secondary"
      onClick={onToggle}
      aria-expanded={open}
      data-testid={dataTestId}
    >
      {open ? openLabel : closedLabel}
      <ChevronDownIcon
        size="sm"
        className={`shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
      />
    </Button>
  );
}
