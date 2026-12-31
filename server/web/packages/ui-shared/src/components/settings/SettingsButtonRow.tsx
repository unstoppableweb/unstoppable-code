import { ControlButton, QuietSecondaryButtons } from '../../primitives/Button';
import type { ButtonHTMLAttributes, JSX, ReactNode } from 'react';
import { CheckIcon, ChevronRightIcon, PlusIcon } from '../../icons/AppIcons';
import { ErrorBannerShapeProvider } from '../../primitives/StatusBlocks';
import { Tooltip } from '../../primitives/Tooltip';

export interface SettingsButtonRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'className' | 'children' | 'title'
> {
  readonly tooltip?: string;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly meta?: ReactNode;
  readonly action?: ReactNode;
  readonly trailing: 'open' | 'select' | 'add';
  readonly trailingAlign?: 'center' | 'title';
  readonly selected?: boolean;
  readonly rowTestId?: string;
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
        className={`flex shrink-0 items-center gap-3${trailingAlign === 'title' ? ' h-5 self-start' : ''}`}
      >
        {meta}
        {mark}
      </span>
    </ControlButton>
  );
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
        <div className="relative">
          <ErrorBannerShapeProvider shape="row">
            {children}
          </ErrorBannerShapeProvider>
        </div>
      ) : null}
    </div>
  );
}
