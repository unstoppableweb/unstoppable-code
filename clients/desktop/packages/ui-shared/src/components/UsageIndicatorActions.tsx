import { ControlButton } from '../primitives/Button';
import { ListRow } from '../primitives/ListRow';
import type { JSX, ReactNode } from 'react';
import { ChevronRightMediumIcon } from '../icons/AppIcons';
import { DisclosureChevron, DisclosureToggle } from '../primitives/Disclosure';
import { USAGE_TOUCH_FLOOR_CLASS } from './usage-indicator-meter';

export const USAGE_DISCLOSURE_ROW_CLASS = `group focus-ring flex rounded-sm text-left text-xs ${USAGE_TOUCH_FLOOR_CLASS}`;

export const USAGE_DISCLOSURE_INK_CLASS =
  'fg-secondary transition-colors group-hover:fg-primary';

export function UsageExpandableRow({
  label,
  value,
  open,
  onToggle,
  bodyId,
  testId,
}: {
  label: string;
  value: ReactNode;
  open: boolean;
  onToggle: () => void;
  bodyId: string;
  testId?: string;
}): JSX.Element {
  return (
    <DisclosureToggle
      variant="row"
      open={open}
      bodyId={bodyId}
      onClick={onToggle}
      data-testid={testId}
    >
      <span className="whitespace-nowrap fg-primary">{label}</span>
      <span
        className={`flex items-center gap-1 whitespace-nowrap tabular-nums ${USAGE_DISCLOSURE_INK_CLASS}`}
      >
        {value}
        <DisclosureChevron direction={open ? 'up' : 'down'} animated />
      </span>
    </DisclosureToggle>
  );
}

export function UsageActionRow({
  label,
  onClick,
  testId,
}: {
  label: string;
  onClick: () => void;
  testId?: string;
}): JSX.Element {
  return (
    <ListRow
      size="lg"
      shape="square"
      onClick={onClick}
      data-testid={testId}
      trailing={<ChevronRightMediumIcon size="sm" aria-hidden="true" />}
    >
      <span className="text-xs fg-secondary group-hover/list-row:fg-primary">
        {label}
      </span>
    </ListRow>
  );
}

export function UsageTextAction({
  label,
  onClick,
  ariaLabel,
  testId,
}: {
  label: string;
  onClick: () => void;
  ariaLabel?: string;
  testId?: string;
}): JSX.Element {
  return (
    <ControlButton
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      data-testid={testId}
      presentation="agent-block-output"
      appearance={{}}
    >
      {label}
    </ControlButton>
  );
}

export function UsageSectionHeader({
  label,
  expanded,
  onToggle,
  action,
  testId,
}: {
  label: string;
  expanded: boolean;
  onToggle: () => void;
  action?: ReactNode;
  testId?: string;
}): JSX.Element {
  return (
    <div className="relative flex items-center gap-1 text-xs">
      <div className="group/usage-toggle contents">
        <DisclosureToggle
          variant="usage-section"
          open={expanded}
          onClick={onToggle}
          data-testid={testId}
        >
          <span className="whitespace-nowrap fg-primary">{label}</span>
        </DisclosureToggle>
        <span
          aria-hidden="true"
          className="pointer-events-none order-last flex fg-secondary transition-colors group-hover/usage-toggle:fg-primary"
        >
          <DisclosureChevron direction={expanded ? 'up' : 'down'} animated />
        </span>
      </div>
      {action && <span className="flex pl-2">{action}</span>}
    </div>
  );
}
