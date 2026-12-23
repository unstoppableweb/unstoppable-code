// Anchored, searchable single-select used by the Automations form surfaces.
// Extracted from `pages/AutomationsPage.tsx` so
// `components/automations/AutomationChatTargetPicker.tsx` can reuse the exact
// same control without importing the page (which would be a module cycle).
import { useRef, useState, type JSX, type ReactNode } from 'react';
import {
  FieldPickerChevron,
  FieldPickerTrigger,
  Picker,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionLeading,
  Tooltip,
} from '@canopy/ui-shared';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

const SEARCHABLE_SELECT_MENU_WIDTH = '320px';

function optionMatches(option: SearchableSelectOption, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  return (
    option.label.toLowerCase().includes(normalized) ||
    (option.subtitle ?? '').toLowerCase().includes(normalized)
  );
}

export interface SearchableSelectOption {
  id: string;
  label: string;
  subtitle?: string;
  badge?: ReactNode;
  /** The label is a user-authored title, masked in session replay. */
  maskInReplay?: boolean;
}

export interface SearchableSelectProps {
  value: string;
  options: ReadonlyArray<SearchableSelectOption>;
  onChange: (id: string) => void;
  placeholder: string;
  emptyOption?: { id: ''; label: string; subtitle?: string };
  /** Selected value shown in the trigger when it is no longer in `options`. */
  selectedFallback?: SearchableSelectOption;
  emptyListMessage?: string;
  searchPlaceholder?: string;
  disabled?: boolean;
  disabledHint?: string;
  testId?: string;
  /** Id of the trigger, for a `FormField` label. */
  id?: string;
  ownerDocument?: Document;
}

export function SearchableSelect({
  value,
  options,
  onChange,
  placeholder,
  emptyOption,
  selectedFallback,
  emptyListMessage,
  searchPlaceholder = 'Search',
  disabled = false,
  disabledHint,
  testId,
  id,
  ownerDocument,
}: SearchableSelectProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);

  const selected = value
    ? (options.find((option) => option.id === value) ??
      (selectedFallback?.id === value ? selectedFallback : undefined))
    : undefined;
  // The empty option leads the list and drops out once the user searches.
  const items: readonly SearchableSelectOption[] = emptyOption
    ? [emptyOption, ...options]
    : options;
  const triggerLabel = selected
    ? selected.label
    : emptyOption && value === ''
      ? emptyOption.label
      : placeholder;
  const triggerSubtitle = selected?.subtitle;

  return (
    <>
      <Tooltip label={disabledHint} suppressed={!disabled} className="w-full">
        <span className="relative flex w-full">
          <FieldPickerTrigger
            ref={anchorRef}
            id={id}
            onClick={(): void => {
              if (disabled) return;
              setOpen((prev) => !prev);
            }}
            disabled={disabled}
            aria-haspopup="listbox"
            aria-expanded={open}
            data-testid={testId}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {selected?.badge}
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  className={`truncate ${selected ? '' : 'fg-tertiary'}${selected?.maskInReplay ? ` ${REPLAY_MASK_CLASS}` : ''}`}
                >
                  {triggerLabel}
                </span>
                {triggerSubtitle && (
                  <span className="truncate text-2xs fg-secondary">
                    {triggerSubtitle}
                  </span>
                )}
              </span>
            </span>
          </FieldPickerTrigger>
          <FieldPickerChevron />
        </span>
      </Tooltip>
      <Picker
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        {...(ownerDocument ? { ownerDocument } : {})}
        placement="bottom-left"
        minimumWidth={SEARCHABLE_SELECT_MENU_WIDTH}
        role="dialog"
        aria-label={placeholder}
        onClick={(event): void => event.stopPropagation()}
        search={{
          items,
          getKey: (option): string => option.id,
          getLabel: (option): string => option.label,
          filter: (option, query): boolean =>
            option.id !== '' && optionMatches(option, query),
          selectedKey: value,
          searchLabel: searchPlaceholder,
          listLabel: placeholder,
          emptyLabel: emptyListMessage ?? 'No matches',
          listMaxHeight: 'md',
          onPick: (option): void => {
            onChange(option.id);
            setOpen(false);
          },
          renderItem: (option, state) => (
            <>
              {option.badge ? (
                <PickerOptionLeading>{option.badge}</PickerOptionLeading>
              ) : null}
              <PickerOptionContent>
                <PickerOptionLabel
                  {...(option.maskInReplay
                    ? { className: REPLAY_MASK_CLASS }
                    : {})}
                >
                  {option.label}
                </PickerOptionLabel>
                {option.subtitle ? (
                  <PickerOptionDescription>
                    {option.subtitle}
                  </PickerOptionDescription>
                ) : null}
              </PickerOptionContent>
              <PickerOptionCheck selected={state.selected} />
            </>
          ),
        }}
      />
    </>
  );
}
