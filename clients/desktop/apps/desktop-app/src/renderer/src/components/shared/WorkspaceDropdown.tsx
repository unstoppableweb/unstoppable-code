import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import {
  BOT_TARGET_OPTION_KEY,
  BotTargetLabel,
  BotTargetOption,
  Button,
  ProjectlessChatOption,
  PROJECTLESS_CHAT_OPTION_KEY,
  Picker,
  PickerFooter,
  PickerList,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerSearchHeader,
  PickerSearchCombobox,
  PickerState,
  PickerTrigger,
  PickerTriggerChevron,
  Tooltip,
  type BotTarget,
  type WorkspaceKind,
} from '@canopy/ui-shared/components';
import {
  scrollPickerOptionIntoView,
  usePickerActiveScrollIntent,
} from '@canopy/ui-shared/lib';
import {
  ClearFilledIcon,
  PlusMediumIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { CloudBackendIcon } from '@canopy/ui-shared/icons';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { ProjectIcon } from './ProjectIcon';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

function getWorkspaceKind(item: SidebarItem): WorkspaceKind {
  if (item.type === 'multi-repo') return 'multi-repo';
  if (item.type === 'cowork') return 'cowork';
  return 'single-repo';
}

interface WorkspaceSwatchProps {
  item: SidebarItem;
}

function WorkspaceSwatch({ item }: WorkspaceSwatchProps): JSX.Element {
  const isTemporaryMultiRepo =
    item.type === 'multi-repo' && item.temporary === true;
  return (
    <ProjectIcon
      workspaceId={item.id}
      kind={getWorkspaceKind(item)}
      temporary={isTemporaryMultiRepo}
      color={item.color}
      repoPath={item.type === 'single-repo' ? item.repoPath : undefined}
    />
  );
}

export interface WorkspaceDropdownCloudOption {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
}

type WorkspaceDropdownEntry =
  | { readonly id: string; readonly kind: 'local'; readonly item: SidebarItem }
  | {
      readonly id: string;
      readonly kind: 'cloud';
      readonly option: WorkspaceDropdownCloudOption;
    };

const NO_PROJECT_ROW_ID = PROJECTLESS_CHAT_OPTION_KEY;

export interface WorkspaceDropdownNoProjectOption {
  readonly label: string;
  readonly selected: boolean;
  readonly pending?: boolean;
  readonly onSelect: () => void;
}

export interface WorkspaceDropdownBotOption {
  readonly target: BotTarget;
  readonly selected: boolean;
  readonly onSelect: () => void;
}

const BOT_ROW_ID = BOT_TARGET_OPTION_KEY;

type WorkspaceDropdownRow =
  | WorkspaceDropdownEntry
  | { readonly id: typeof NO_PROJECT_ROW_ID; readonly kind: 'no-project' }
  | { readonly id: typeof BOT_ROW_ID; readonly kind: 'bot' };

function entryName(entry: WorkspaceDropdownEntry): string {
  return entry.kind === 'local'
    ? getWorkspaceDisplayName(entry.item)
    : entry.option.name;
}

function dropdownRowName(
  row: WorkspaceDropdownRow,
  botName: string | undefined,
  noProjectLabel: string | undefined,
): string {
  if (row.kind === 'bot') return botName ?? '';
  if (row.kind === 'no-project') return noProjectLabel ?? '';
  return entryName(row);
}

function dropdownRowOptionId(
  row: WorkspaceDropdownRow,
  testIdPrefix: string,
): string {
  if (row.kind === 'bot') return `${testIdPrefix}-option-bot`;
  if (row.kind === 'no-project') return `${testIdPrefix}-option-no-project`;
  return `${testIdPrefix}-option-${row.id}`;
}

function EntrySwatch({
  entry,
}: {
  entry: WorkspaceDropdownEntry;
}): JSX.Element {
  return entry.kind === 'local' ? (
    <WorkspaceSwatch item={entry.item} />
  ) : (
    <ProjectIcon kind="cowork" color={entry.option.color} />
  );
}

function CloudMark({
  entry,
}: {
  entry: WorkspaceDropdownEntry;
}): JSX.Element | null {
  if (entry.kind !== 'cloud') return null;
  return (
    <span
      className="inline-flex shrink-0 fg-tertiary"
      data-testid="workspace-dropdown-cloud-mark"
    >
      <CloudBackendIcon />
      <span className="sr-only">Cloud project</span>
    </span>
  );
}

export interface WorkspaceDropdownProps {
  workspaces: SidebarItem[];
  cloudWorkspaces?: readonly WorkspaceDropdownCloudOption[];
  selectedWorkspaceId: string;
  onSelect: (workspaceId: string) => void;
  onAddWorkspace?: () => void;
  addWorkspaceLabel?: string;
  pendingWorkspace?: { title: string };
  testIdPrefix?: string;
  unlistedWorkspaceIds?: readonly string[];
  allowUnset?: boolean;
  onClear?: () => void;
  noProjectOption?: WorkspaceDropdownNoProjectOption;
  botOption?: WorkspaceDropdownBotOption;
  placeholder?: string;
  searchPlaceholder?: string;
  capsule?: boolean;
  openSignal?: number;
  onRestoreFocus?: () => void;
}

export function WorkspaceDropdown({
  workspaces,
  cloudWorkspaces,
  selectedWorkspaceId,
  unlistedWorkspaceIds,
  allowUnset = false,
  onClear,
  onSelect,
  noProjectOption,
  botOption,
  onAddWorkspace,
  addWorkspaceLabel = 'New project',
  pendingWorkspace,
  testIdPrefix = 'workspace-dropdown',
  placeholder = 'Select a project',
  searchPlaceholder = 'Search projects…',
  capsule = false,
  openSignal,
  onRestoreFocus,
}: WorkspaceDropdownProps): JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState<number | null>(0);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const popupId = useId();
  const {
    markActiveOptionScrollIntent,
    clearActiveOptionScrollIntent,
    consumeActiveOptionScrollIntent,
  } = usePickerActiveScrollIntent();

  const entries = useMemo(
    (): readonly WorkspaceDropdownEntry[] => [
      ...workspaces.map((item): WorkspaceDropdownEntry => ({
        id: item.id,
        kind: 'local',
        item,
      })),
      ...(cloudWorkspaces ?? []).map((option): WorkspaceDropdownEntry => ({
        id: option.id,
        kind: 'cloud',
        option,
      })),
    ],
    [workspaces, cloudWorkspaces],
  );
  const matched = entries.find((w) => w.id === selectedWorkspaceId);
  const selected = allowUnset ? matched : (matched ?? entries[0]);
  const selectedDisplayName = selected
    ? entryName(selected)
    : 'Untitled project';
  const botSelected = botOption?.selected === true;
  const pending =
    selected === undefined && !botSelected ? pendingWorkspace : undefined;

  const listedWorkspaces = useMemo(
    () =>
      unlistedWorkspaceIds === undefined || unlistedWorkspaceIds.length === 0
        ? entries
        : entries.filter(
            (workspace) => !unlistedWorkspaceIds.includes(workspace.id),
          ),
    [entries, unlistedWorkspaceIds],
  );

  const noProjectLabel = noProjectOption?.label;
  const noProjectSelected = noProjectOption?.selected === true;
  const botName = botOption?.target.name;
  const listedRows = useMemo(
    (): readonly WorkspaceDropdownRow[] => [
      ...(botName === undefined
        ? []
        : [{ id: BOT_ROW_ID, kind: 'bot' } as const]),
      ...(noProjectLabel === undefined
        ? []
        : [{ id: NO_PROJECT_ROW_ID, kind: 'no-project' } as const]),
      ...listedWorkspaces,
    ],
    [botName, listedWorkspaces, noProjectLabel],
  );
  const rowName = (row: WorkspaceDropdownRow): string =>
    dropdownRowName(row, botName, noProjectLabel);
  const isRowSelected = (row: WorkspaceDropdownRow): boolean =>
    row.kind === 'bot'
      ? botSelected
      : botSelected
        ? false
        : row.kind === 'no-project'
          ? noProjectSelected
          : row.id === selectedWorkspaceId;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return listedRows;
    return listedRows.filter((row) =>
      dropdownRowName(row, botName, noProjectLabel)
        .toLowerCase()
        .includes(needle),
    );
  }, [botName, listedRows, noProjectLabel, query]);

  const activeWorkspace =
    activeIndex === null ? undefined : filtered[activeIndex];

  useEffect(() => {
    setActiveIndex((index) =>
      filtered.length === 0 ? null : Math.min(index ?? 0, filtered.length - 1),
    );
  }, [filtered]);

  const lastOpenSignalRef = useRef(openSignal);
  useEffect(() => {
    if (openSignal === undefined || openSignal === lastOpenSignalRef.current) {
      return;
    }
    lastOpenSignalRef.current = openSignal;
    setIsOpen(true);
  }, [openSignal]);

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    const selectedIndex = listedRows.findIndex((row) =>
      row.kind === 'bot'
        ? botSelected
        : !botSelected &&
          (row.kind === 'no-project'
            ? noProjectSelected
            : row.id === selectedWorkspaceId),
    );
    markActiveOptionScrollIntent(
      selectedIndex >= 0 ? listedRows[selectedIndex]?.id : undefined,
    );
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    searchRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- open-time snapshot only
  }, [isOpen, markActiveOptionScrollIntent]);

  useEffect(() => {
    if (!isOpen || !activeWorkspace) return;
    if (!consumeActiveOptionScrollIntent(activeWorkspace.id)) return;
    scrollPickerOptionIntoView(
      listRef.current,
      activeWorkspace.id,
      'data-option-id',
    );
  }, [isOpen, activeWorkspace, consumeActiveOptionScrollIntent]);

  function openPicker(): void {
    setIsOpen(true);
  }

  function closePicker(focusButton = true): void {
    setIsOpen(false);
    if (onRestoreFocus) {
      onRestoreFocus();
      return;
    }
    if (focusButton) {
      buttonRef.current?.focus();
    }
  }

  function closePickerToTrigger(): void {
    setIsOpen(false);
    buttonRef.current?.focus();
  }

  function handleButtonKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      closePickerToTrigger();
      return;
    }
    if (!isOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      openPicker();
    }
  }

  function handleSearchChange(value: string): void {
    setQuery(value);
    setActiveIndex(0);
  }

  function handleSelect(workspaceId: string): void {
    if (workspaceId === BOT_ROW_ID) {
      if (!botOption) return;
      botOption.onSelect();
      closePicker();
      return;
    }
    if (workspaceId === NO_PROJECT_ROW_ID) {
      if (!noProjectOption || noProjectOption.pending === true) return;
      noProjectOption.onSelect();
      closePicker();
      return;
    }
    onSelect(workspaceId);
    closePicker();
  }

  function handleClear(event: MouseEvent<HTMLButtonElement>): void {
    event.stopPropagation();
    setIsOpen(false);
    onClear?.();
    if (onRestoreFocus) onRestoreFocus();
    else buttonRef.current?.focus();
  }

  function handleAddWorkspace(): void {
    setIsOpen(false);
    onAddWorkspace?.();
  }

  const clearable =
    onClear !== undefined && selected !== undefined && !botSelected;

  return (
    <div className="group/picker-trigger relative">
      <PickerTrigger
        ref={buttonRef}
        onClick={() => setIsOpen((open) => !open)}
        onKeyDown={handleButtonKeyDown}
        data-testid={`${testIdPrefix}-select`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? popupId : undefined}
        title={pending?.title}
        data-pending-workspace={pending ? 'true' : undefined}
        variant={capsule ? 'capsule' : 'field'}
        textLead={capsule && !selected && !pending && !botSelected}
        wrapperHover={clearable}
        className={
          capsule ? 'max-w-52 justify-between' : 'w-full justify-between'
        }
      >
        <span className="flex min-w-0 items-center gap-2">
          {botSelected && botOption ? (
            <BotTargetLabel target={botOption.target} />
          ) : selected ? (
            <>
              <span
                className={
                  clearable
                    ? 'inline-flex pointer-coarse:opacity-0 pointer-fine:group-hover/picker-trigger:opacity-0 pointer-fine:group-focus-within/picker-trigger:opacity-0'
                    : 'inline-flex'
                }
              >
                <EntrySwatch entry={selected} />
              </span>
              <span
                className={`${POSTHOG_REPLAY_MASK_CLASS} truncate fg-primary`}
              >
                {selectedDisplayName}
              </span>
              <CloudMark entry={selected} />
            </>
          ) : pending ? (
            <>
              <PlusMediumIcon size="sm" aria-hidden />
              <span className="truncate fg-primary">{addWorkspaceLabel}</span>
            </>
          ) : (
            <span className="fg-tertiary">{placeholder}</span>
          )}
        </span>
        <PickerTriggerChevron
          open={isOpen}
          variant={capsule ? 'capsule' : 'field'}
        />
      </PickerTrigger>

      {clearable && (
        <span
          className={`absolute top-1/2 inline-flex -translate-x-1.5 -translate-y-1/2 pointer-fine:opacity-0 pointer-fine:focus-within:opacity-100 pointer-fine:group-hover/picker-trigger:opacity-100 pointer-fine:group-focus-within/picker-trigger:opacity-100 ${
            capsule ? 'left-2.5' : 'left-2'
          }`}
        >
          <Tooltip
            label={
              <>
                Clear{' '}
                <span className={POSTHOG_REPLAY_MASK_CLASS}>
                  {selectedDisplayName}
                </span>
              </>
            }
            suppressed={isOpen}
          >
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              onClick={handleClear}
              aria-label={`Clear ${selectedDisplayName}`}
              data-testid={`${testIdPrefix}-clear`}
            >
              <ClearFilledIcon size={16} aria-hidden="true" />
            </Button>
          </Tooltip>
        </span>
      )}

      <Picker
        id={popupId}
        open={isOpen}
        onOpenChange={setIsOpen}
        anchorRef={buttonRef}
        placement="bottom-left"
        minimumWidth="18.5rem"
        maximumWidth="20.5rem"
        heightLimit={296}
        initialFocusRef={searchRef}
        role="dialog"
        aria-label="Choose project"
        data-testid={`${testIdPrefix}-popover`}
      >
        <PickerSearchHeader>
          <PickerSearchCombobox
            ref={searchRef}
            value={query}
            onChange={(event) => handleSearchChange(event.target.value)}
            placeholder={searchPlaceholder}
            data-testid={`${testIdPrefix}-search`}
            aria-label="Search projects"
            keyboard={{
              keys: filtered.map(({ id }) => id),
              activeKey: activeWorkspace?.id ?? null,
              onActiveKeyChange: (id) => {
                markActiveOptionScrollIntent();
                setActiveIndex(filtered.findIndex((item) => item.id === id));
              },
              onPick: handleSelect,
              onEscape: closePickerToTrigger,
            }}
            listId={`${testIdPrefix}-listbox`}
            activeDescendant={
              activeWorkspace === undefined
                ? undefined
                : dropdownRowOptionId(activeWorkspace, testIdPrefix)
            }
          />
        </PickerSearchHeader>

        <PickerList
          ref={listRef}
          id={`${testIdPrefix}-listbox`}
          aria-label="Select project"
        >
          {filtered.length === 0 ? (
            listedRows.length === 0 && !query.trim() ? null : (
              <PickerState data-testid={`${testIdPrefix}-empty`}>
                No projects match
              </PickerState>
            )
          ) : (
            filtered.map((workspace, index) => {
              const isSelected = isRowSelected(workspace);
              const isActive = index === activeIndex;
              if (workspace.kind === 'bot') {
                if (!botOption) return null;
                return (
                  <BotTargetOption
                    key={workspace.id}
                    id={dropdownRowOptionId(workspace, testIdPrefix)}
                    target={botOption.target}
                    tabIndex={-1}
                    onClick={() => handleSelect(workspace.id)}
                    onMouseEnter={() => {
                      clearActiveOptionScrollIntent();
                      setActiveIndex(index);
                    }}
                    data-option-id={workspace.id}
                    data-testid={`${testIdPrefix}-option-bot`}
                    active={isActive}
                    selected={isSelected}
                  />
                );
              }
              if (workspace.kind === 'no-project') {
                return (
                  <ProjectlessChatOption
                    key={workspace.id}
                    role="option"
                    id={dropdownRowOptionId(workspace, testIdPrefix)}
                    availability={
                      noProjectOption?.pending ? 'pending' : 'available'
                    }
                    label={rowName(workspace)}
                    tabIndex={-1}
                    onClick={() => handleSelect(workspace.id)}
                    onMouseEnter={() => {
                      clearActiveOptionScrollIntent();
                      setActiveIndex(index);
                    }}
                    data-option-id={workspace.id}
                    data-testid={`${testIdPrefix}-option-no-project`}
                    active={isActive}
                    selected={isSelected}
                  />
                );
              }
              return (
                <PickerOption
                  key={workspace.id}
                  role="option"
                  id={dropdownRowOptionId(workspace, testIdPrefix)}
                  aria-selected={isSelected}
                  tabIndex={-1}
                  onClick={() => handleSelect(workspace.id)}
                  onMouseEnter={() => {
                    clearActiveOptionScrollIntent();
                    setActiveIndex(index);
                  }}
                  data-option-id={workspace.id}
                  data-testid={`${testIdPrefix}-option-${workspace.id}`}
                  active={isActive}
                  selected={isSelected}
                >
                  <PickerOptionLeading tone="primary">
                    <EntrySwatch entry={workspace} />
                  </PickerOptionLeading>
                  <PickerOptionContent>
                    <PickerOptionLabel>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`${POSTHOG_REPLAY_MASK_CLASS} truncate`}
                        >
                          {rowName(workspace)}
                        </span>
                        <CloudMark entry={workspace} />
                      </span>
                    </PickerOptionLabel>
                  </PickerOptionContent>
                  <PickerOptionCheck selected={isSelected} />
                </PickerOption>
              );
            })
          )}
        </PickerList>

        {onAddWorkspace && (
          <PickerFooter>
            <PickerOption
              onClick={handleAddWorkspace}
              onMouseEnter={() => {
                clearActiveOptionScrollIntent();
                setActiveIndex(null);
              }}
              data-testid={`${testIdPrefix}-add`}
              tone="accent"
            >
              <PickerOptionLeading>
                <PlusMediumIcon />
              </PickerOptionLeading>
              <PickerOptionContent>
                <PickerOptionLabel>{addWorkspaceLabel}</PickerOptionLabel>
              </PickerOptionContent>
              <PickerOptionCheck selected={pending !== undefined} />
            </PickerOption>
          </PickerFooter>
        )}
      </Picker>
    </div>
  );
}
