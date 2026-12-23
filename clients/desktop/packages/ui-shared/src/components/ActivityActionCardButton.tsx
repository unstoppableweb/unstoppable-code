import { ControlButton } from '../primitives/Button';
import { MenuItem, MenuItemIcon } from '../primitives/MenuItem';
import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useId,
  useRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';

export interface ActivityActionCardButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children'
> {
  /** The section's own icon, in the leading slot. */
  readonly icon: ReactNode;
  /** The action, as a visible label and the button's accessible name. */
  readonly label: string;
  /**
   * Why the card is empty, on the same line after the label in quieter ink.
   * It truncates before the label does and is exposed as the button's
   * accessible description.
   */
  readonly description?: ReactNode;
  /**
   * Content continues in the same card below the button, so the button keeps
   * only its top corners and drops its own elevation.
   */
  readonly attached?: boolean;
}

/**
 * Set by the Activity card around a section body. The card keeps an empty
 * section's body hidden and runs its action when the person picks it from
 * the card's More menu (`runOnMount`), so the action draws as a plain row.
 * The card clears the request itself once the commit's effects have run.
 */
export interface ActivityCardAction {
  readonly runOnMount: boolean;
}

export const ActivityCardActionContext =
  createContext<ActivityCardAction | null>(null);

function ActivityCardActionRow({
  icon,
  label,
  cardAction,
  props,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly cardAction: ActivityCardAction;
  readonly props: ButtonHTMLAttributes<HTMLButtonElement>;
}): JSX.Element {
  const ref = useRef<HTMLButtonElement | null>(null);
  const ran = useRef(false);
  const { runOnMount } = cardAction;
  useEffect(() => {
    // A kept-mounted body sees the request arrive later, and again on a
    // second pick, so it rearms when the request clears.
    if (!runOnMount) {
      ran.current = false;
      return;
    }
    if (ran.current) return;
    ran.current = true;
    // A real click, so the host's handler gets the event it expects.
    ref.current?.click();
  }, [runOnMount]);
  return (
    <MenuItem
      ref={ref}
      {...props}
      asButton
      data-activity-action-card-button="true"
    >
      <MenuItemIcon tone="tertiary">{icon}</MenuItemIcon>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </MenuItem>
  );
}

/**
 * The empty activity section rendered as one full-card action (the desktop
 * "Add MCP server" and "Generate summary" cards): the whole card is the
 * button, with the section icon and the action label on one line. Hosts
 * supply the handler; geometry, surface and motion live here.
 */
export const ActivityActionCardButton = forwardRef<
  HTMLButtonElement,
  ActivityActionCardButtonProps
>(function ActivityActionCardButton(
  { icon, label, description, attached = false, ...props },
  ref,
): JSX.Element {
  const descriptionId = useId();
  const cardAction = useContext(ActivityCardActionContext);
  if (cardAction) {
    return (
      <ActivityCardActionRow
        icon={icon}
        label={label}
        cardAction={cardAction}
        props={props}
      />
    );
  }
  const hasDescription =
    description !== undefined && description !== null && description !== '';
  return (
    <ControlButton
      ref={ref}
      {...props}
      type="button"
      aria-label={label}
      {...(hasDescription ? { 'aria-describedby': descriptionId } : {})}
      presentation="capability-trigger"
      appearance={{ layout: 'inline', attached }}
      data-activity-action-card-button="true"
    >
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center fg-secondary [&_svg]:h-4 [&_svg]:w-4">
        {icon}
      </span>
      <span className="min-w-0 truncate text-s font-semibold">{label}</span>
      {hasDescription && (
        <span
          id={descriptionId}
          className="min-w-0 shrink-100 truncate text-s fg-tertiary"
        >
          {description}
        </span>
      )}
    </ControlButton>
  );
});

ActivityActionCardButton.displayName = 'ActivityActionCardButton';
