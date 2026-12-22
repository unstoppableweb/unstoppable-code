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

/** A list longer than this gets a search field. */
const TAB_LIST_SEARCH_THRESHOLD = 8;

export interface PanelTabListButtonProps {
  readonly groupId: string;
  readonly tabs: readonly PanelTabModel[];
  readonly activePanelId: string | null;
  readonly onSelectTab: (groupId: string, panelId: string) => void;
  readonly onCloseTab: (groupId: string, panelId: string) => void;
  /**
   * Closes several tabs as one action (the footer's Close N). Without it the
   * footer closes them one by one through `onCloseTab`.
   */
  readonly onCloseTabs?: (groupId: string, panelIds: readonly string[]) => void;
  /**
   * Whether that batch takes the tab, beyond `canCloseTab` (a host may leave
   * a file with unsaved edits open). The footer counts only these.
   */
  readonly canBatchCloseTab?: (tab: PanelTabModel) => boolean;
  readonly canCloseTab?: (tab: PanelTabModel) => boolean;
  /** The tab's status glyph, drawn as the strip draws it at `position`. */
  readonly renderIcon: (tab: PanelTabModel, position: number) => ReactNode;
  readonly renderLabel: (tab: PanelTabModel) => ReactNode;
  readonly renderTrailing?: (tab: PanelTabModel) => ReactNode;
  readonly getTitle: (tab: PanelTabModel) => string;
  /** Replay-masks the close button's label, which names the tab. */
  readonly isTitlePrivate?: (tab: PanelTabModel) => boolean;
  /** The button's root, which the bar measures as room the tabs could use. */
  readonly rootRef?: RefObject<HTMLDivElement | null>;
  /** Hidden while every tab fits (fill rows); it stays mounted and measured. */
  readonly hidden?: boolean;
  /** An unread tab is out of view: the button carries a dot. */
  readonly unreadOutOfView?: boolean;
}

/**
 * The ⌄ button after a panel's tab strip and the list of every tab it opens:
 * each row shows the tab's status glyph (running, unread, waiting on the user)
 * in its leading slot, as the strip does, then its title, and at its right end
 * any trailing mark, which the close button replaces while the row is under
 * the pointer or keyboard (never for a tab still working). The current tab
 * carries the pickers' checkmark, and a long list gets a search field. While a
 * search matches tabs it can close, a footer counts the matches and closes
 * them in one batch. Pure display: selecting and closing go through the bar's
 * own intents, so the list never disagrees with the strip.
 */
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
  // The highlighted row swaps its status for × only once the user has moved
  // it with the keyboard; on opening it rests on the selected tab, which
  // keeps its ✓. Pointer hover always swaps (CSS).
  const [keyboardMoved, setKeyboardMoved] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // Select mode: rows toggle a check instead of switching tabs, and the
  // footer closes the checked tabs together. Cleared when it ends or the
  // list closes.
  const [selectMode, setSelectMode] = useState(false);
  const [picked, setPicked] = useState<readonly string[]>([]);
  // Set by Close N until its tabs go or the person moves on: the host may
  // first ask about affected schedules in a modal, whose clicks must reach
  // the modal rather than read as a press outside this list.
  const [pendingBatch, setPendingBatch] = useState<readonly string[] | null>(
    null,
  );
  const batchPending = pendingBatch !== null;
  // Row ids, so the focused field or list can name the highlighted row
  // (`aria-activedescendant`) for screen readers.
  const idBase = useId();
  const listId = `${idBase}-list`;
  const rowId = (panelId: string): string => `${idBase}-row-${panelId}`;
  // Decided when the list opens, so closing tabs from it never takes the
  // field (and its query) away mid-search.
  const [searchable, setSearchable] = useState(false);

  // A query only filters while its field is there to show it.
  const needle = searchable ? query.trim().toLowerCase() : '';
  const rows = useMemo(() => {
    return tabs
      .map((tab, index) => ({ tab, position: index + 1 }))
      .filter(
        ({ tab }) =>
          needle === '' || getTitle(tab).toLowerCase().includes(needle),
      );
  }, [tabs, needle, getTitle]);

  // What a batch from this list closes, as Close others counts it: never a
  // pinned tab, one the host refuses, or one its batch close leaves open.
  const batchClosable = (tab: PanelTabModel): boolean =>
    tab.pinned !== true &&
    (canCloseTab ? canCloseTab(tab) : true) &&
    (canBatchCloseTab ? canBatchCloseTab(tab) : true);
  // The search footer's Close N: the closable matches.
  const closableMatchIds =
    needle === '' || selectMode
      ? []
      : rows
          .filter(({ tab }) => batchClosable(tab))
          .map(({ tab }) => tab.panelId);
  // Select mode is offered while two or more tabs could be closed together.
  const selectAvailable = tabs.filter(batchClosable).length >= 2;
  // Checked tabs that close or disappear drop out.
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
    // The list stays open in select mode on what remains.
    (searchable ? searchRef : listRef).current?.focus({ preventScroll: true });
    if (onCloseTabs) {
      onCloseTabs(groupId, pickedIds);
      return;
    }
    for (const panelId of pickedIds) onCloseTab(groupId, panelId);
  };
  const closeMatches = (): void => {
    setPendingBatch(closableMatchIds);
    // The list stays open on what remains, with the query kept. Focus goes
    // back to the field, since the button may go with the matches.
    searchRef.current?.focus({ preventScroll: true });
    if (onCloseTabs) {
      onCloseTabs(groupId, closableMatchIds);
      return;
    }
    for (const panelId of closableMatchIds) onCloseTab(groupId, panelId);
  };

  // The batch landed: none of its tabs is left. Another tab arriving or
  // going (a hook's chat, say) does not end the wait.
  if (
    pendingBatch !== null &&
    !tabs.some((tab) => pendingBatch.includes(tab.panelId))
  ) {
    setPendingBatch(null);
  }

  // No batch landed (a schedule warning was canceled): the next press outside
  // any modal ends the wait, and closes the list when it is outside it too.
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
      // A press inside the list (its search field, a row) keeps waiting: the
      // warning may still be on its way.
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

  // A closed or filtered-out row never leaves the highlight past the end:
  // it moves to the row that took its place, or to the new last row.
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
    // Once more after the menu has been placed and given its final height
    // (Menu settles both after this effect), so a row near the end
    // of a long list is not left below the fold.
    const view = listRef.current?.ownerDocument.defaultView;
    let frame = view?.requestAnimationFrame(() => {
      frame = view.requestAnimationFrame(reveal);
    });
    return (): void => {
      if (frame !== undefined) view?.cancelAnimationFrame(frame);
    };
  }, [open, current]);

  // Every opening (click or arrow key) starts on the selected tab, with an
  // empty search; later tab changes while it is open keep the user's place.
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
    // The list's focus goes with it; it returns to the ⌄ button, unless ⌄
    // hides as the list closes (the bar then focuses the picked tab).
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
    // Its own root, like the `+` root, so the row spaces both controls the
    // same way whatever wraps the button (the tooltip adds a span).
    <div
      ref={rootRef}
      className="canopy-panel-tab-list-root"
      // Never while its list is open: the list stays anchored to ⌄ even if
      // closing tabs from it lets the rest fit.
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
        holdHoverWhenExpanded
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
        // Focus always moves into the list, so its keys work: the search
        // field, or the list itself when there is none.
        initialFocusRef={searchable ? searchRef : listRef}
        // While Close N shows, Tab moves between the field and the button
        // instead of leaving the list; Escape still closes it.
        // So do the select toggle and the select footer.
        trapFocus={closableMatchIds.length > 0 || selectAvailable || selectMode}
        closeOnOutsidePress={!batchPending}
        data-panel-tab-list-menu=""
        // The row keys belong to the field and the list: a focused footer
        // button handles its own Enter and Space.
        onKeyDown={(event): void => {
          // The window's own Node: the list may open in a popped-out window.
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
        {/* The list's own styles hang off this wrapper (panels.css). */}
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
                    tone="secondary"
                    hoverSurface
                    data-testid={`panel-tab-list-select-${groupId}`}
                    // Keeps focus in the search field or the list.
                    onPointerDown={(event): void => event.preventDefault()}
                    onClick={(): void => {
                      setSelecting(!selectMode);
                      // The footer the switch removes may hold focus: keep it in
                      // the list.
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
                  tone="secondary"
                  hoverSurface
                  data-testid={`panel-tab-list-select-${groupId}`}
                  // Keeps focus in the search field or the list.
                  onPointerDown={(event): void => event.preventDefault()}
                  onClick={(): void => {
                    setSelecting(!selectMode);
                    // The footer the switch removes may hold focus: keep it in
                    // the list.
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
            // Without a search field the list is the keyboard's stop for the rows.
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
                // The shared menu row (PickerOption, nested 8px corners)
                // in a row group, so the end slot's close button can sit
                // beside it rather than inside its button.
                <div
                  key={tab.panelId}
                  data-index={index}
                  data-highlighted={index === current}
                  // Click autocapture reads a row's text past the title's
                  // mask, so a private row opts out, as the tab strip does.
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
                    // Keeps focus in the search field.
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
                  {/* One slot at the row's end: the current tab's ✓ or a
                      trailing mark (unsaved, read-only). Hover, or a
                      keyboard move, swaps it for the close button. States
                      stay in the leading glyph. */}
                  {/* Select mode leaves the row to its check. */}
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
                      // The mask covers the close label, which names the tab.
                      // A private one is a masked label, not `aria-label`,
                      // which click events copy past the mask.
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
                          // Keeps focus in the search field, so typing carries on.
                          onPointerDown={(event): void =>
                            event.preventDefault()
                          }
                          onClick={(event): void => {
                            // Closing keeps the list open on the next tab.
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
                  // Keeps focus in the search field, so the query stays live.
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
