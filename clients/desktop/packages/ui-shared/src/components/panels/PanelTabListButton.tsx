'use client';

import { Button, ControlButton } from '../../primitives/Button';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  CheckIcon,
  ChevronDownMediumIcon,
  CloseMediumIcon,
  ListChecks,
} from '../../icons/AppIcons';
import { ChoiceMark } from '../../primitives/Choice';
import { RailIconButton } from '../RailIconButton';
import type { PanelTabModel } from '../../panels/registry-types';
import {
  PickerSearchCombobox,
  usePickerSearchKeys,
} from '../../primitives/PickerSearch';
import { Menu } from '../../primitives/Menu';
import {
  PickerFooter,
  PickerList,
  PickerOption,
  PickerOptionContent,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerSearchHeader,
} from '../../primitives/PickerParts';
import { TitlebarIconButton } from '../TitlebarIconButton';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';

const TAB_LIST_SEARCH_THRESHOLD = 8;

export interface PanelTabListButtonProps {
  readonly groupId: string;
  readonly tabs: readonly PanelTabModel[];
  readonly activePanelId: string | null;
  readonly onSelectTab: (groupId: string, panelId: string) => void;
  readonly onCloseTab: (groupId: string, panelId: string) => void;
  readonly onCloseTabs?: (groupId: string, panelIds: readonly string[]) => void;
  readonly canBatchCloseTab?: (tab: PanelTabModel) => boolean;
  readonly canCloseTab?: (tab: PanelTabModel) => boolean;
  readonly renderIcon: (tab: PanelTabModel, position: number) => ReactNode;
  readonly renderLabel: (tab: PanelTabModel) => ReactNode;
  readonly renderTrailing?: (tab: PanelTabModel) => ReactNode;
  readonly getTitle: (tab: PanelTabModel) => string;
  readonly isTitlePrivate?: (tab: PanelTabModel) => boolean;
  readonly rootRef?: RefObject<HTMLDivElement | null>;
  readonly hidden?: boolean;
  readonly unreadOutOfView?: boolean;
}

export function PanelTabListButton({
  groupId,
  tabs,
  activePanelId,
  onSelectTab,
  onCloseTab,
  onCloseTabs,
  canBatchCloseTab,
  canCloseTab,
  renderIcon,
  renderLabel,
  renderTrailing,
  getTitle,
  isTitlePrivate,
  rootRef,
  hidden = false,
  unreadOutOfView = false,
}: PanelTabListButtonProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [keyboardMoved, setKeyboardMoved] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [pendingBatch, setPendingBatch] = useState<readonly string[] | null>(
    null,
  );
  const batchPending = pendingBatch !== null;
  const idBase = useId();
  const listId = `${idBase}-list`;
  const rowId = (panelId: string): string => `${idBase}-row-${panelId}`;
  const [searchable, setSearchable] = useState(false);

  const needle = searchable ? query.trim().toLowerCase() : '';
  const rows = useMemo(() => {
    return tabs
      .map((tab, index) => ({ tab, position: index + 1 }))
      .filter(
        ({ tab }) =>
          needle === '' || getTitle(tab).toLowerCase().includes(needle),
      );
  }, [tabs, needle, getTitle]);

  const batchClosable = (tab: PanelTabModel): boolean =>
    tab.pinned !== true &&
    (canCloseTab ? canCloseTab(tab) : true) &&
    (canBatchCloseTab ? canBatchCloseTab(tab) : true);
  const closableMatchIds =
    needle === '' || selectMode
      ? []
      : rows
          .filter(({ tab }) => batchClosable(tab))
          .map(({ tab }) => tab.panelId);
  const selectAvailable = tabs.filter(batchClosable).length >= 2;
  if (picked.some((id) => !tabs.some((tab) => tab.panelId === id))) {
    setPicked(picked.filter((id) => tabs.some((tab) => tab.panelId === id)));
  }
  const pickedIds = tabs
    .filter((tab) => picked.includes(tab.panelId) && batchClosable(tab))
    .map((tab) => tab.panelId);
  const togglePicked = (panelId: string): void => {
    const tab = tabs.find((candidate) => candidate.panelId === panelId);
    if (!tab || !batchClosable(tab)) return;
    setPicked((previous) =>
      previous.includes(panelId)
        ? previous.filter((id) => id !== panelId)
        : [...previous, panelId],
    );
  };
  const setSelecting = (next: boolean): void => {
    setSelectMode(next);
    setPicked([]);
  };
  const closePicked = (): void => {
    if (pickedIds.length === 0) return;
    setPendingBatch(pickedIds);
    (searchable ? searchRef : listRef).current?.focus({ preventScroll: true });
    if (onCloseTabs) {
      onCloseTabs(groupId, pickedIds);
      return;
    }
    for (const panelId of pickedIds) onCloseTab(groupId, panelId);
  };
  const closeMatches = (): void => {
    setPendingBatch(closableMatchIds);
    searchRef.current?.focus({ preventScroll: true });
    if (onCloseTabs) {
      onCloseTabs(groupId, closableMatchIds);
      return;
    }
    for (const panelId of closableMatchIds) onCloseTab(groupId, panelId);
  };

  if (
    pendingBatch !== null &&
    !tabs.some((tab) => pendingBatch.includes(tab.panelId))
  ) {
    setPendingBatch(null);
  }

  useEffect(() => {
    if (!open || !batchPending) return undefined;
    const doc = anchorRef.current?.ownerDocument;
    if (!doc) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      const ElementConstructor = doc.defaultView?.Element;
      if (!ElementConstructor || !(target instanceof ElementConstructor))
        return;
      if (target.closest('[data-canopy-overlay-root="modal"]')) return;
      const inside =
        anchorRef.current?.contains(target) ||
        target.closest('[data-panel-tab-list-menu]') !== null;
      if (inside) return;
      setPendingBatch(null);
      setOpen(false);
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    return (): void => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, batchPending]);

  const current = Math.min(highlight, Math.max(rows.length - 1, 0));
  const currentRow = rows[current];
  const activeDescendant =
    currentRow === undefined ? undefined : rowId(currentRow.tab.panelId);

  useEffect(() => {
    if (!open) return undefined;
    const reveal = (): void => {
      listRef.current
        ?.querySelector(`[data-index="${current}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    };
    reveal();
    const view = listRef.current?.ownerDocument.defaultView;
    let frame = view?.requestAnimationFrame(() => {
      frame = view.requestAnimationFrame(reveal);
    });
    return (): void => {
      if (frame !== undefined) view?.cancelAnimationFrame(frame);
    };
  }, [open, current]);

  const changeOpen = (next: boolean): void => {
    if (next && !open) {
      setQuery('');
      setSearchable(tabs.length > TAB_LIST_SEARCH_THRESHOLD);
      const selected = tabs.findIndex((tab) => tab.panelId === activePanelId);
      setHighlight(Math.max(selected, 0));
      setKeyboardMoved(false);
    }
    if (!next) setPendingBatch(null);
    if (next !== open) setSelecting(false);
    setOpen(next);
  };

  const select = (panelId: string): void => {
    if (selectMode) {
      togglePicked(panelId);
      return;
    }
    onSelectTab(groupId, panelId);
    setOpen(false);
    if (!hidden) anchorRef.current?.focus({ preventScroll: true });
  };

  const keyboard = {
    keys: rows.map(({ tab }) => tab.panelId),
    activeKey: currentRow?.tab.panelId ?? null,
    onActiveKeyChange: (key: string): void => {
      setKeyboardMoved(true);
      setHighlight(rows.findIndex(({ tab }) => tab.panelId === key));
    },
    onPick: select,
  };
  const onKeyDown = usePickerSearchKeys(keyboard);

  return (
    <div
      ref={rootRef}
      className="canopy-panel-tab-list-root"
      data-hidden={(hidden && !open) || undefined}
      data-unread={unreadOutOfView || undefined}
      data-testid={`panel-tab-list-root-${groupId}`}
    >
      <TitlebarIconButton
        ref={anchorRef}
        surface="panelTabStrip"
        icon={ChevronDownMediumIcon}
        aria-label="All tabs"
        title="All tabs"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid={`panel-tab-list-${groupId}`}
        onClick={(): void => changeOpen(!open)}
      />
      <Menu
        open={open}
        onOpenChange={changeOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        interaction="manual"
        role="dialog"
        aria-label="All tabs"
        heightLimit={420}
        className="flex w-72 flex-col"
        data-testid={`panel-tab-list-menu-${groupId}`}
        initialFocusRef={searchable ? searchRef : listRef}
        trapFocus={closableMatchIds.length > 0 || selectAvailable || selectMode}
        closeOnOutsidePress={!batchPending}
        data-panel-tab-list-menu=""
        onKeyDown={(event): void => {
          const footer = footerRef.current;
          const toggle = toggleRef.current;
          const NodeConstructor = (footer ?? toggle)?.ownerDocument.defaultView
            ?.Node;
          if (
            NodeConstructor &&
            event.target instanceof NodeConstructor &&
            (footer?.contains(event.target) === true ||
              toggle?.contains(event.target) === true)
          ) {
            return;
          }
          onKeyDown(event);
        }}
      >
        <div
          className="canopy-panel-tab-list flex min-h-0 flex-1 flex-col"
          data-keyboard-moved={keyboardMoved || undefined}
          data-select-mode={selectMode || undefined}
        >
          {searchable ? (
            <PickerSearchHeader>
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <PickerSearchCombobox
                    ref={searchRef}
                    type="search"
                    value={query}
                    placeholder={`Search ${tabs.length} tabs`}
                    aria-label="Search tabs"
                    data-testid={`panel-tab-list-search-${groupId}`}
                    listId={listId}
                    keyboard={keyboard}
                    activeDescendant={activeDescendant}
                    onChange={(event): void => {
                      setQuery(event.target.value);
                      setHighlight(0);
                    }}
                    onClear={(): void => {
                      setQuery('');
                      setHighlight(0);
                      searchRef.current?.focus();
                    }}
                  />
                </div>
                {selectAvailable ? (
                  <RailIconButton
                    ref={toggleRef}
                    icon={ListChecks}
                    aria-label="Select tabs"
                    title="Select tabs"
                    aria-pressed={selectMode}
                    data-testid={`panel-tab-list-select-${groupId}`}
                    onPointerDown={(event): void => event.preventDefault()}
                    onClick={(): void => {
                      setSelecting(!selectMode);
                      (searchable ? searchRef : listRef).current?.focus({
                        preventScroll: true,
                      });
                    }}
                  />
                ) : null}
              </div>
            </PickerSearchHeader>
          ) : selectAvailable ? (
            <PickerSearchHeader>
              <div className="flex justify-end">
                <RailIconButton
                  ref={toggleRef}
                  icon={ListChecks}
                  aria-label="Select tabs"
                  title="Select tabs"
                  aria-pressed={selectMode}
                  data-testid={`panel-tab-list-select-${groupId}`}
                  onPointerDown={(event): void => event.preventDefault()}
                  onClick={(): void => {
                    setSelecting(!selectMode);
                    (searchable ? searchRef : listRef).current?.focus({
                      preventScroll: true,
                    });
                  }}
                />
              </div>
            </PickerSearchHeader>
          ) : null}
          <PickerList
            presentation="scrolling-tabs"
            ref={listRef}
            id={listId}
            tabIndex={searchable ? -1 : 0}
            aria-multiselectable={selectMode || undefined}
            aria-activedescendant={activeDescendant}
            aria-label="Tabs"
          >
            {rows.length === 0 ? (
              <div className="canopy-panel-tab-list-empty">
                No matching tabs
              </div>
            ) : null}
            {rows.map(({ tab, position }, index) => {
              const title = getTitle(tab);
              const privateTitle = isTitlePrivate?.(tab) === true;
              const closeLabelId = `${idBase}-close-${tab.panelId}`;
              const closable = canCloseTab ? canCloseTab(tab) : true;
              const selected = tab.panelId === activePanelId;
              const checkable = selectMode && batchClosable(tab);
              const checked = checkable && pickedIds.includes(tab.panelId);
              return (
                <div
                  key={tab.panelId}
                  data-index={index}
                  data-highlighted={index === current}
                  className={
                    privateTitle
                      ? `canopy-panel-tab-list-row group/model-row relative w-full rounded-md ${AUTOCAPTURE_IGNORE_CLASS}`
                      : 'canopy-panel-tab-list-row group/model-row relative w-full rounded-md'
                  }
                  data-bulk-row-checked={checked || undefined}
                  onPointerMove={(): void => setHighlight(index)}
                >
                  <PickerOption
                    id={rowId(tab.panelId)}
                    role="option"
                    aria-selected={selectMode ? checked : selected}
                    aria-disabled={selectMode && !checkable ? true : undefined}
                    tabIndex={-1}
                    active={index === current}
                    trailingSlots="one"
                    rowHoverSurface
                    data-testid={`panel-tab-list-row-${tab.panelId}`}
                    onMouseDown={(event): void => event.preventDefault()}
                    onClick={(): void => select(tab.panelId)}
                  >
                    <PickerOptionLeading tone="tertiary">
                      {checkable ? (
                        <ChoiceMark kind="checkbox" checked={checked} />
                      ) : (
                        renderIcon(tab, position)
                      )}
                    </PickerOptionLeading>
                    <PickerOptionContent>
                      <PickerOptionLabel>
                        <span className="canopy-panel-tab-list-title">
                          {renderLabel(tab)}
                        </span>
                      </PickerOptionLabel>
                    </PickerOptionContent>
                  </PickerOption>
                  <span
                    className="canopy-panel-tab-list-end"
                    hidden={selectMode || undefined}
                  >
                    {selected ? (
                      <span
                        className="canopy-panel-tab-list-check"
                        data-testid={`panel-tab-list-check-${tab.panelId}`}
                      >
                        <CheckIcon size="sm" />
                      </span>
                    ) : null}
                    {renderTrailing ? (
                      <span className="canopy-panel-tab-list-trailing">
                        {renderTrailing(tab)}
                      </span>
                    ) : null}
                    {closable ? (
                      <span
                        className={
                          privateTitle
                            ? `contents ${REPLAY_MASK_CLASS}`
                            : 'contents'
                        }
                      >
                        <ControlButton
                          type="button"
                          presentation="panel-tab-list-close"
                          {...(privateTitle
                            ? { 'aria-labelledby': closeLabelId }
                            : { 'aria-label': `Close ${title}` })}
                          data-testid={`panel-tab-list-close-${tab.panelId}`}
                          tabIndex={-1}
                          onPointerDown={(event): void =>
                            event.preventDefault()
                          }
                          onClick={(event): void => {
                            event.stopPropagation();
                            onCloseTab(groupId, tab.panelId);
                          }}
                        >
                          <CloseMediumIcon size="sm" />
                        </ControlButton>
                        {privateTitle ? (
                          <span className="sr-only" id={closeLabelId}>
                            Close {title}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </PickerList>
          {selectMode ? (
            <PickerFooter
              ref={footerRef}
              data-testid={`panel-tab-list-select-footer-${groupId}`}
            >
              <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                <span
                  className="text-xs tabular-nums fg-secondary"
                  data-testid={`panel-tab-list-selected-count-${groupId}`}
                >
                  {pickedIds.length} selected
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="compact"
                    data-testid={`panel-tab-list-select-cancel-${groupId}`}
                    onPointerDown={(event): void => event.preventDefault()}
                    onClick={(): void => {
                      setSelecting(false);
                      (searchable ? searchRef : listRef).current?.focus({
                        preventScroll: true,
                      });
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={pickedIds.length === 0}
                    data-testid={`panel-tab-list-close-selected-${groupId}`}
                    onPointerDown={(event): void => event.preventDefault()}
                    onClick={closePicked}
                  >
                    Close {pickedIds.length}
                  </Button>
                </div>
              </div>
            </PickerFooter>
          ) : closableMatchIds.length > 0 ? (
            <PickerFooter
              ref={footerRef}
              data-testid={`panel-tab-list-footer-${groupId}`}
            >
              <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                <span
                  className="text-xs tabular-nums fg-tertiary"
                  data-testid={`panel-tab-list-count-${groupId}`}
                >
                  {rows.length} of {tabs.length}
                </span>
                <Button
                  variant="secondary"
                  size="compact"
                  aria-label={`Close ${closableMatchIds.length} matching tabs`}
                  data-testid={`panel-tab-list-close-matching-${groupId}`}
                  onPointerDown={(event): void => event.preventDefault()}
                  onClick={closeMatches}
                >
                  Close {closableMatchIds.length}
                </Button>
              </div>
            </PickerFooter>
          ) : null}
        </div>
      </Menu>
    </div>
  );
}
