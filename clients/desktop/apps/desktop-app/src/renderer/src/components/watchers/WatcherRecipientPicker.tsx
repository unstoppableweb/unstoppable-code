import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { AppAdvisorWatcherDestination } from '@canopy/desktop-shared/types';
import {
  Button,
  Picker,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerSection,
  PickerSectionLabel,
} from '@canopy/ui-shared';
import { AppAdvisorIcon, ChatIcon } from '@canopy/ui-shared/icons';
import {
  ChevronDownMediumIcon as AppCatalogChevronDownMediumIcon,
  type AppIconProps,
} from '@canopy/ui-shared/icons/AppIcons';

type RecipientGroupKey = 'app-advisor' | 'worktree';

const RECIPIENT_GROUP_ICONS: Readonly<
  Record<RecipientGroupKey, (props: AppIconProps) => JSX.Element>
> = {
  'app-advisor': AppAdvisorIcon,
  worktree: ChatIcon,
};

export interface WatcherRecipientOption {
  destination: AppAdvisorWatcherDestination;
  label: string;
  preferredDefault?: boolean;
}

export interface WatcherRecipientGroup {
  key: RecipientGroupKey;
  label: string;
  maskLabel?: boolean;
  options: WatcherRecipientOption[];
}

export interface WatcherRecipientPickerProps {
  groups: WatcherRecipientGroup[];
  value: AppAdvisorWatcherDestination | null;
  onChange: (destination: AppAdvisorWatcherDestination) => void;
  placeholder?: string;
  disabled?: boolean;
  placement?: 'top' | 'bottom';
  dataTestId?: string;
}

function destinationsEqual(
  a: AppAdvisorWatcherDestination | null,
  b: AppAdvisorWatcherDestination,
): boolean {
  return (
    a !== null &&
    a.projectId === b.projectId &&
    a.worktreeId === b.worktreeId &&
    a.chatId === b.chatId
  );
}

export function WatcherRecipientPicker({
  groups,
  value,
  onChange,
  placeholder = 'Select a chat…',
  disabled = false,
  placement = 'bottom',
  dataTestId = 'watcher-recipient-picker',
}: WatcherRecipientPickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const totalOptions = useMemo(
    () => groups.reduce((count, group) => count + group.options.length, 0),
    [groups],
  );

  const selected = useMemo((): {
    label: string;
    groupKey: RecipientGroupKey;
  } | null => {
    for (const group of groups) {
      for (const option of group.options) {
        if (destinationsEqual(value, option.destination)) {
          return { label: option.label, groupKey: group.key };
        }
      }
    }
    return null;
  }, [groups, value]);

  const handleSelect = useCallback(
    (destination: AppAdvisorWatcherDestination): void => {
      onChange(destination);
      setOpen(false);
    },
    [onChange],
  );

  const SelectedGroupIcon = selected
    ? RECIPIENT_GROUP_ICONS[selected.groupKey]
    : null;
  const isDisabled = disabled || totalOptions === 0;
  const triggerLabel =
    selected?.label ??
    (totalOptions === 0 ? 'No chats available' : placeholder);

  return (
    <div className="electron-no-drag relative">
      <Button
        ref={triggerRef}
        size="field"
        variant="secondary"
        disabled={isDisabled}
        onClick={(): void => setOpen((prev) => !prev)}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={`${dataTestId}-trigger`}
        className="min-w-48 max-w-72"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {SelectedGroupIcon && (
            <SelectedGroupIcon
              size="sm"
              aria-hidden="true"
              className="shrink-0 fg-secondary"
            />
          )}
          <span
            className={`truncate ${selected ? 'fg-primary' : 'fg-secondary'}`}
          >
            {triggerLabel}
          </span>
        </span>
        <AppCatalogChevronDownMediumIcon
          size="sm"
          aria-hidden="true"
          className="shrink-0 fg-secondary"
        />
      </Button>

      <Picker
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement={placement === 'top' ? 'top-right' : 'bottom-right'}
        interaction="listbox"
        role="listbox"
        aria-label="Watcher recipient"
        minimumWidth="18rem"
        heightLimit={256}
        data-testid={`${dataTestId}-menu`}
      >
        <div className="electron-no-drag">
          {groups
            .filter((group) => group.options.length > 0)
            .map((group, groupIndex) => {
              const GroupIcon = RECIPIENT_GROUP_ICONS[group.key];
              const rows = (
                <>
                  <PickerSectionLabel>
                    <span className="flex items-center gap-1.5">
                      <GroupIcon
                        size="sm"
                        aria-hidden="true"
                        className="shrink-0"
                      />
                      <span
                        className={
                          group.maskLabel === true
                            ? POSTHOG_REPLAY_MASK_CLASS
                            : undefined
                        }
                      >
                        {group.label}
                      </span>
                    </span>
                  </PickerSectionLabel>
                  {group.options.map((option) => {
                    const isSelected = destinationsEqual(
                      value,
                      option.destination,
                    );
                    return (
                      <PickerOption
                        key={option.destination.chatId}
                        role="option"
                        aria-selected={isSelected}
                        selected={isSelected}
                        onClick={(): void => handleSelect(option.destination)}
                        data-testid={`${dataTestId}-option-${option.destination.chatId}`}
                      >
                        <PickerOptionContent>
                          <PickerOptionLabel>{option.label}</PickerOptionLabel>
                        </PickerOptionContent>
                        <PickerOptionCheck selected={isSelected} />
                      </PickerOption>
                    );
                  })}
                </>
              );
              return groupIndex === 0 ? (
                <div key={group.key}>{rows}</div>
              ) : (
                <PickerSection key={group.key}>{rows}</PickerSection>
              );
            })}
        </div>
      </Picker>
    </div>
  );
}
