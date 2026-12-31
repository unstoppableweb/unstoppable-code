import { useRef, useState, type JSX } from 'react';

import { BranchIcon, WarningIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { Chip } from '../primitives/Chip';
import { Picker } from '../primitives/Picker';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
} from '../primitives/PickerParts';
import { Tooltip } from '../primitives/Tooltip';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';

export type LinkTargetChipStatus =
  | 'resolving'
  | 'ready'
  | 'blocked'
  | 'submitting';

export interface LinkTargetChipAction {
  id: string;
  label: string;
  onSelect: () => void;
}

export interface LinkTargetChipChoice {
  label: string;
  selectedKey: string;
  options: readonly { key: string; label: string }[];
  onChange: (key: string) => void;
}

export interface LinkTargetChipProps {
  status: LinkTargetChipStatus;
  label: string;
  detail?: string;
  actions?: readonly LinkTargetChipAction[];
  choice?: LinkTargetChipChoice;
  onDismiss?: () => void;
  dismissLabel?: string;
  'data-testid'?: string;
}

function LinkTargetChoice({
  label,
  selectedKey,
  options,
  onChange,
  busy,
  testId,
}: LinkTargetChipChoice & { busy: boolean; testId: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (busy && open) setOpen(false);
  return (
    <>
      <Button
        ref={triggerRef}
        variant="secondary"
        size="compact"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={busy}
        data-testid={testId}
        onClick={() => setOpen(!open && !busy)}
      >
        {label}
      </Button>
      <Picker
        open={open}
        openOnArrowKeys
        onOpenChange={(next) => setOpen(next && !busy)}
        anchorRef={triggerRef}
        placement="bottom-left"
        interaction="menu"
        data-testid={`${testId}-menu`}
      >
        {options.map((option) => {
          const selected = option.key === selectedKey;
          return (
            <PickerOption
              key={option.key}
              role="menuitemradio"
              aria-checked={selected}
              selected={selected}
              onClick={() => {
                if (!selected) onChange(option.key);
              }}
            >
              <PickerOptionContent>
                <PickerOptionLabel>
                  <span className={REPLAY_MASK_CLASS}>{option.label}</span>
                </PickerOptionLabel>
              </PickerOptionContent>
              <PickerOptionCheck selected={selected} />
            </PickerOption>
          );
        })}
      </Picker>
    </>
  );
}

export function LinkTargetChip({
  status,
  label,
  detail,
  actions = [],
  choice,
  onDismiss,
  dismissLabel = 'Don’t use this link for a worktree',
  'data-testid': testId = 'link-target-chip',
}: LinkTargetChipProps): JSX.Element {
  const busy = status === 'resolving' || status === 'submitting';
  return (
    <div
      data-testid={testId}
      data-status={status}
      role="group"
      aria-label="Link destination"
      className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs pointer-coarse:gap-x-4 pointer-coarse:gap-y-4"
    >
      <Tooltip
        label={<span className={REPLAY_MASK_CLASS}>{label}</span>}
        className="max-w-full"
        showOnTouch
      >
        <Chip
          icon={
            status === 'blocked'
              ? WarningIcon
              : status === 'resolving'
                ? undefined
                : BranchIcon
          }
          onRemove={onDismiss}
          removeLabel={dismissLabel}
          removeTestId={`${testId}-dismiss`}
        >
          <span
            role="status"
            aria-live="polite"
            aria-busy={busy}
            data-testid={`${testId}-label`}
            tabIndex={onDismiss ? undefined : 0}
            className={`${REPLAY_MASK_CLASS}${onDismiss ? '' : ' focus-ring focus-ring-inset rounded-sm'}`}
          >
            {label}
            {detail && <span className="sr-only">. {detail}</span>}
          </span>
        </Chip>
      </Tooltip>
      {actions.map((action) => (
        <Button
          variant="secondary"
          size="compact"
          key={action.id}
          data-testid={`${testId}-action-${action.id}`}
          onClick={action.onSelect}
        >
          {action.label}
        </Button>
      ))}
      {choice && (
        <LinkTargetChoice {...choice} busy={busy} testId={`${testId}-change`} />
      )}
      {detail && (
        <span
          data-testid={`${testId}-detail`}
          aria-hidden
          className={`${REPLAY_MASK_CLASS} min-w-0 basis-full break-words text-pretty fg-secondary`}
        >
          {detail}
        </span>
      )}
    </div>
  );
}
