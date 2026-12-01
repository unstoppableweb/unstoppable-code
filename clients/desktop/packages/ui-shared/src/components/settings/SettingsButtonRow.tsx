import { ControlButton, QuietSecondaryButtons } from '../../primitives/Button';
import type { ButtonHTMLAttributes, JSX, ReactNode } from 'react';
import { CheckIcon, ChevronRightIcon, PlusIcon } from '../../icons/AppIcons';
import { ErrorBannerShapeProvider } from '../../primitives/StatusBlocks';
import { Tooltip } from '../../primitives/Tooltip';

/**
 * A Settings row that is itself the target: it opens the item it names (an
 * environment) or picks it (a browser profile). It keeps the settings row's
 * geometry (a 40px content line inside the group's 12px row inset, so 64px)
 * and its label and subtitle inks. The row element takes the group's inset
 * and divider; the button inside it fills the whole row and its press
 * highlight runs into the group's 16px side padding to both edges, square
 * between dividers and rounded only where the group's corners are, so the
 * text stays on the rows' shared edge and the dividers keep their length.
 *
 * `trailing` says what a press does: `open` draws the chevron, `add` the plus
 * of something not set up yet (a provider to connect: the press connects it
 * or starts its setup), `select` the checkmark on the chosen row (persistent
 * selection is the checkmark alone, with no selected fill). Anything else
 * rides before it, such as counts or a badge.
 *
 * `action` is a control of the row's own beside what the press opens: the
 * one thing people do to the item without opening it (change a provider's
 * account). It keeps its own click, hover and focus; the rest of the row,
 * the chevron included, still opens the item.
 */
export interface SettingsButtonRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'className' | 'children' | 'title'
> {
  /**
   * The row's full text in the shared tooltip, for a label that truncates.
   * Never a native `title`.
   */
  readonly tooltip?: string;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /** Quiet details at the trailing edge, before the chevron or check. */
  readonly meta?: ReactNode;
  /**
   * A control at the trailing edge, before the chevron or check, that acts
   * on the item without opening it. A `secondary` button here draws as
   * `ghost`, as in any Settings row.
   */
  readonly action?: ReactNode;
  readonly trailing: 'open' | 'select' | 'add';
  /**
   * `title` sets the trailing details and mark on the title's own line
   * instead of the row's middle, for a row whose detail is a figure that
   * reads beside its title (an invoice's total). Centered by default.
   */
  readonly trailingAlign?: 'center' | 'title';
  /** For `select`: this row is the chosen one. */
  readonly selected?: boolean;
  /** Names the row's own element; `data-testid` names the button in it. */
  readonly rowTestId?: string;
  /**
   * A line under the row that is not part of the press: a failure of the
   * row's action. It draws as a line of the row, not a box in the box.
   */
  readonly children?: ReactNode;
}

export function SettingsButtonRow({
  label,
  description,
  meta,
  action,
  trailing,
  trailingAlign = 'center',
  selected = false,
  tooltip,
  rowTestId,
  children,
  ...props
}: SettingsButtonRowProps): JSX.Element {
  const text = (
    <span className="min-w-0 flex-1 flex flex-col gap-0.5">
      <span className="block min-w-0 text-s font-medium fg-primary">
        {label}
      </span>
      {description ? (
        <span className="block text-caption text-pretty fg-secondary">
          {description}
        </span>
      ) : null}
    </span>
  );
  const mark =
    trailing === 'open' ? (
      <ChevronRightIcon size={14} aria-hidden className="fg-tertiary" />
    ) : trailing === 'add' ? (
      <PlusIcon size={14} aria-hidden className="fg-tertiary" />
    ) : (
      <span
        aria-hidden="true"
        className="flex h-3.5 w-3.5 items-center justify-center fg-primary"
      >
        {selected ? <CheckIcon size={14} /> : null}
      </span>
    );
  if (action) {
    // A button cannot hold another control, so the row button holds the
    // label only and stretches its press target and highlight over the row
    // (`settings-action-row`). The label and the action sit above that
    // layer; the chevron lets a press through to it.
    const rowButton = (
      <ControlButton
        {...props}
        type="button"
        aria-pressed={trailing === 'select' ? selected : undefined}
        data-settings-control="row"
        presentation="settings-action-row"
      >
        <span className="relative flex min-w-0 flex-1">{text}</span>
      </ControlButton>
    );
    return (
      <div
        className="group/settings-button-row relative flex items-center gap-3"
        data-testid={rowTestId}
      >
        {tooltip ? (
          <Tooltip label={tooltip} className="min-w-0 flex-1">
            {rowButton}
          </Tooltip>
        ) : (
          rowButton
        )}
        {meta ? (
          <span className="pointer-events-none relative flex shrink-0 items-center">
            {meta}
          </span>
        ) : null}
        <span
          data-settings-row-action=""
          className="relative flex shrink-0 items-center gap-2"
        >
          <QuietSecondaryButtons value>{action}</QuietSecondaryButtons>
        </span>
        <span className="pointer-events-none relative flex shrink-0 items-center">
          {mark}
        </span>
      </div>
    );
  }
  const button = (
    <ControlButton
      {...props}
      type="button"
      aria-pressed={trailing === 'select' ? selected : undefined}
      data-settings-control="row"
      presentation="settings-select-row"
    >
      {text}
      <span
        // On the title's line: the title's 20px line, from the row's top.
        className={`flex shrink-0 items-center gap-3${trailingAlign === 'title' ? ' h-5 self-start' : ''}`}
      >
        {meta}
        {mark}
      </span>
    </ControlButton>
  );
  // The row is the group's child, so its first and last positions decide
  // which of the highlight's corners follow the group's rounded ones.
  return (
    <div
      className={`group/settings-button-row flex${children ? ' flex-col gap-3' : ''}`}
      data-testid={rowTestId}
    >
      {tooltip ? (
        <Tooltip label={tooltip} className="w-full">
          {button}
        </Tooltip>
      ) : (
        button
      )}
      {children ? (
        // Below the button's own 12px inset (the gap), above its highlight.
        <div className="relative">
          <ErrorBannerShapeProvider shape="row">
            {children}
          </ErrorBannerShapeProvider>
        </div>
      ) : null}
    </div>
  );
}
