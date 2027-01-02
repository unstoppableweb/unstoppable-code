import { useId, type JSX } from 'react';
import { TerminalBorderedIcon, TerminalIcon } from '@canopy/ui-shared/icons';
import { SegmentedControl } from '@canopy/ui-shared';
import { HoverCard } from '@canopy/ui-shared/components';

export type CommandRuntimeMode = 'background' | 'interactive';

export interface RuntimeModePickerProps {
  mode: CommandRuntimeMode;
  onChange: (next: CommandRuntimeMode) => void;
  interactiveDescription: string;
  disabled?: boolean;
  disabledReason?: string;
  testId: string;
  ariaLabel: string;
  showLabel?: boolean;
}

const OPTIONS: ReadonlyArray<{
  value: CommandRuntimeMode;
  label: string;
  Icon: typeof TerminalIcon;
}> = [
  { value: 'background', label: 'Background', Icon: TerminalIcon },
  { value: 'interactive', label: 'Interactive', Icon: TerminalBorderedIcon },
];

export function RuntimeModePicker({
  mode,
  onChange,
  interactiveDescription,
  disabled = false,
  disabledReason,
  testId,
  ariaLabel,
  showLabel = true,
}: RuntimeModePickerProps): JSX.Element {
  const descriptionId = useId();
  const lockedReason = disabled ? disabledReason : undefined;
  const showInteractiveDescription =
    showLabel && !disabled && mode === 'interactive';

  const group = (
    <SegmentedControl<CommandRuntimeMode>
      label={ariaLabel}
      semantics="radio"
      width="content"
      value={mode}
      disabled={disabled}
      describedBy={
        lockedReason || showInteractiveDescription ? descriptionId : undefined
      }
      dataTestId={testId}
      options={OPTIONS.map(({ value, label, Icon }) => ({
        value,
        label,
        dataTestId: `${testId}-${value}`,
        leading: <Icon size="sm" aria-hidden="true" />,
      }))}
      onChange={(next) => {
        if (next !== mode) onChange(next);
      }}
    />
  );

  return (
    <div className={showLabel ? 'flex flex-col gap-1.5 pt-1' : undefined}>
      <div className="flex flex-wrap items-center gap-2">
        {showLabel && (
          <span className="text-2xs font-medium fg-secondary">Runtime</span>
        )}
        {lockedReason ? (
          <HoverCard
            surfaceClassName="w-max max-w-56"
            surfacePadding="relaxed"
            dataTestId={`${testId}-tooltip`}
            content={
              <span className="block text-2xs leading-snug fg-primary">
                {lockedReason}
              </span>
            }
          >
            {group}
          </HoverCard>
        ) : (
          group
        )}
      </div>
      {lockedReason ? (
        <span id={descriptionId} className="sr-only">
          {lockedReason}
        </span>
      ) : (
        showInteractiveDescription && (
          <p id={descriptionId} className="text-2xs fg-secondary">
            {interactiveDescription}
          </p>
        )
      )}
    </div>
  );
}
