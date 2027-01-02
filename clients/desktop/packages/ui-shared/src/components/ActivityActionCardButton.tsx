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
  readonly icon: ReactNode;
  readonly label: string;
  readonly description?: ReactNode;
  readonly attached?: boolean;
}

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
    if (!runOnMount) {
      ran.current = false;
      return;
    }
    if (ran.current) return;
    ran.current = true;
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
