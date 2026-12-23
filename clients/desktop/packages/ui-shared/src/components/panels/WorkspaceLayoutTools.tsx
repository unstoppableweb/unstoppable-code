import { useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { MoreHorizontalIcon } from '../../icons/AppIcons';
import { PanelLayoutActionIcon } from '../../icons/PanelMenuIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  ActionMenuStatusLine,
  type ActionMenuStatus,
} from '../../primitives/ActionMenuItems';
import { Button } from '../../primitives/Button';
import { MenuDivider, MenuItem, MenuItemIcon } from '../../primitives/MenuItem';
import { NestedMenuFlyout } from '../../primitives/NestedMenuFlyout';
import { Tooltip } from '../../primitives/Tooltip';
import { ConfirmDialog } from '../../primitives/ConfirmDialog';
import { Menu } from '../../primitives/Menu';
import { ToggleSwitch } from '../../primitives/ToggleSwitch';
import {
  WorkspaceLayoutPicker,
  type WorkspaceLayoutPickerProps,
} from '../WorkspaceLayoutPicker';
import { RenameDialog } from '../RenameDialog';
import { TitlebarIconButton } from '../TitlebarIconButton';
import type { SavedWorkspaceLayout, WorkspaceLayouts } from './WorkspaceChrome';

type LayoutDialog =
  | { kind: 'save' }
  | { kind: 'rename'; layout: SavedWorkspaceLayout }
  | { kind: 'reset' }
  | { kind: 'switch'; layout: SavedWorkspaceLayout | 'saved' }
  | { kind: 'delete'; layout: SavedWorkspaceLayout };

function suggestedName(entries: readonly SavedWorkspaceLayout[]): string {
  const names = new Set(entries.map((entry) => entry.name.toLowerCase()));
  let n = 1;
  while (names.has('layout ' + n)) n++;
  return 'Layout ' + n;
}

// Keep Up and Down on the layout names. Right steps into a row's controls,
// and Left from the name goes back to the parent menu as usual.
function navigateLayouts(event: KeyboardEvent<HTMLDivElement>): void {
  const active = event.currentTarget.ownerDocument.activeElement;
  if (!active) return;
  const row = active.closest('[data-layout-row]');
  if (!row) return;
  const buttons = Array.from(
    row.querySelectorAll<HTMLElement>(
      '[role="menuitemradio"], [role="menuitem"]',
    ),
  );
  const column = buttons.findIndex((button) => button === active);
  let next: HTMLElement | undefined;
  if (event.key === 'ArrowRight') next = buttons[column + 1];
  if (event.key === 'ArrowLeft') next = buttons[column - 1];
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    const rows = Array.from(
      event.currentTarget.querySelectorAll('[data-layout-row]'),
    );
    const offset = event.key === 'ArrowDown' ? 1 : -1;
    const index =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? rows.length - 1
          : (rows.indexOf(row) + offset + rows.length) % rows.length;
    next =
      rows[index]?.querySelector<HTMLElement>('[role="menuitemradio"]') ??
      undefined;
  }
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

interface LayoutSwitcherProps {
  entries: readonly SavedWorkspaceLayout[];
  selectedId: string | null;
  defaultId: string | null;
  setDefault?: (id: string) => void;
  busy: boolean;
  previousLabel?: string;
  show: (dialog: LayoutDialog) => void;
}

function LayoutSwitcher(props: LayoutSwitcherProps): JSX.Element {
  const { entries, previousLabel } = props;
  const label = 'Switch layout';
  const icon = <PanelLayoutActionIcon action="switch" />;
  const testId = 'restore-saved-layout';
  if (!entries.length && !previousLabel) {
    return (
      <ActionMenuItems
        items={[
          {
            key: 'switch',
            label,
            testId,
            icon,
            disabled: true,
            tooltip: 'Save a layout first',
          },
        ]}
        onSelect={(item) => item.onSelect?.()}
      />
    );
  }
  return (
    <NestedMenuFlyout
      label={label}
      leading={icon}
      triggerTestId={testId}
      menuTestId="restore-saved-layout-menu"
      closeOnSelect={false}
    >
      <LayoutChoices {...props} />
    </NestedMenuFlyout>
  );
}

// Keep the action menu inside the flyout's lifetime. Its button is a sibling
// of the full-width choice so a click on More cannot also switch layouts.
function LayoutChoices({
  entries,
  selectedId,
  defaultId,
  setDefault,
  busy,
  previousLabel,
  show,
}: LayoutSwitcherProps): JSX.Element {
  const anchor = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const [editing, setEditing] = useState<SavedWorkspaceLayout | null>(null);
  const [highlighted, setHighlighted] = useState<string | null>(null);

  return (
    <div role="group" aria-label="Layouts" onKeyDown={navigateLayouts}>
      {entries.map((layout) => {
        const open = editing?.id === layout.id;
        const checked = selectedId === layout.id;
        const isDefault = defaultId === layout.id;
        const showMore = open || highlighted === layout.id;
        // A hidden button can blur after the next row is already highlighted.
        const clearHighlight = (): void => {
          setHighlighted((current) => (current === layout.id ? null : current));
        };
        return (
          <div
            key={layout.id}
            data-layout-row=""
            // Closing the menu can uncover a different row under a still pointer.
            // Wait for movement so Escape keeps focus on the original button.
            onPointerMove={() => {
              if (!showMore) setHighlighted(layout.id);
            }}
            onPointerLeave={clearHighlight}
            onFocus={() => setHighlighted(layout.id)}
            onBlur={clearHighlight}
            className={`relative flex min-w-0 items-center ${AUTOCAPTURE_IGNORE_CLASS} ${REPLAY_MASK_CLASS}`}
          >
            <MenuItem
              role="menuitemradio"
              aria-checked={checked}
              aria-description={isDefault ? 'Default layout' : undefined}
              expanded={showMore}
              onClick={() => show({ kind: 'switch', layout })}
            >
              <MenuItemIcon tone="inherit">
                {checked && <PanelLayoutActionIcon action="check" />}
              </MenuItemIcon>
              <span className="flex min-w-0 items-center gap-1">
                <Tooltip
                  label={layout.name}
                  allowShrink
                  whenClipped
                  replayBlock
                >
                  <span className="truncate">{layout.name}</span>
                </Tooltip>
                {isDefault && (
                  <Tooltip label="Default layout">
                    <span
                      className="flex shrink-0 fg-tertiary"
                      aria-hidden="true"
                      data-testid="layout-default-star"
                    >
                      <PanelLayoutActionIcon action="star" size="xs" />
                    </span>
                  </Tooltip>
                )}
              </span>
              <span aria-hidden="true" className="ml-auto w-5 shrink-0" />
            </MenuItem>
            <div
              className={`absolute right-0.5 flex ${showMore ? '' : 'invisible pointer-coarse:visible [@media(hover:none)]:visible'}`}
            >
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                iconShape="nested-menu"
                touchArea="contained"
                role="menuitem"
                aria-label={'More actions for ' + layout.name}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                onClick={(event) => {
                  anchor.current = event.currentTarget;
                  setEditing(open ? null : layout);
                }}
              >
                <MoreHorizontalIcon size="sm" aria-hidden />
              </Button>
            </div>
          </div>
        );
      })}
      {previousLabel && (
        <>
          {entries.length > 0 && <MenuDivider />}
          <div data-layout-row="">
            <MenuItem
              role="menuitemradio"
              aria-checked={selectedId === 'saved'}
              onClick={() => show({ kind: 'switch', layout: 'saved' })}
            >
              <MenuItemIcon tone="inherit">
                {selectedId === 'saved' && (
                  <PanelLayoutActionIcon action="check" />
                )}
              </MenuItemIcon>
              {previousLabel}
            </MenuItem>
          </div>
        </>
      )}
      {editing && (
        <Menu
          key={editing.id}
          id={menuId}
          nested
          open
          anchorRef={anchor}
          openOnArrowKeys={false}
          placement="bottom-right"
          interaction="menu"
          aria-label="Layout actions"
          data-testid="layout-row-actions"
          onOpenChange={(next) => {
            if (!next) setEditing(null);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              setEditing(null);
              anchor.current?.focus();
            }
          }}
        >
          <ActionMenuItems
            items={[
              ...(setDefault
                ? [
                    {
                      key: 'default',
                      label: 'Set as default',
                      icon: <PanelLayoutActionIcon action="star" />,
                      disabled: busy || editing.id === defaultId,
                      onSelect: () => {
                        setEditing(null);
                        anchor.current?.focus({ preventScroll: true });
                        setDefault(editing.id);
                      },
                    },
                  ]
                : []),
              {
                key: 'rename',
                label: 'Rename',
                icon: <PanelLayoutActionIcon action="rename" />,
                onSelect: () => show({ kind: 'rename', layout: editing }),
              },
              {
                key: 'delete',
                label: 'Delete',
                separatorBefore: true,
                icon: <PanelLayoutActionIcon action="delete" />,
                onSelect: () => show({ kind: 'delete', layout: editing }),
              },
            ]}
            onSelect={(item) => item.onSelect?.()}
          />
        </Menu>
      )}
    </div>
  );
}

/** Standalone windows can keep their mode picker above the same layout actions. */
export function WorkspaceLayoutTools({
  layouts,
  modePicker,
}: {
  modePicker?: WorkspaceLayoutPickerProps;
  layouts: WorkspaceLayouts;
}): JSX.Element {
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<readonly SavedWorkspaceLayout[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<LayoutDialog | null>(null);
  const [makeDefault, setMakeDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ActionMenuStatus>();
  const [error, setError] = useState<string | null>(null);
  const readId = useRef(0);

  const changeOpen = (next: boolean): void => {
    setOpen(next);
    const request = ++readId.current;
    if (!next) return;
    setDefaultId(null);
    setSelectedId(layouts.selection.read());
    setStatus(undefined);
    try {
      setEntries(layouts.list());
    } catch {
      setEntries([]);
      setStatus({ tone: 'failure', text: "Couldn't read saved layouts." });
    }
    // A native default is independent from user-named snapshots. Ignore a
    // delayed read after a later opening of the menu.
    void layouts.previous.read().then(
      (savedId) => {
        if (request !== readId.current) return;
        setDefaultId(savedId);
        if (savedId) setSelectedId((id) => (id === 'saved' ? savedId : id));
      },
      () => {
        if (request === readId.current)
          setStatus({
            tone: 'failure',
            text: "Couldn't read the previous layout.",
          });
      },
    );
  };
  const setDefault = async (id: string): Promise<void> => {
    if (!layouts.makeDefault || busy || id === defaultId) return;
    // A pending default read must not overwrite the user's choice.
    ++readId.current;
    setBusy(true);
    setStatus(undefined);
    try {
      if (await layouts.makeDefault.save(id).catch(() => false)) {
        // The previous default may be the open layout. Its checkmark
        // should stay with that layout when the default is replaced.
        if (layouts.selection.read() === 'saved') {
          const current = selectedId === 'saved' ? null : selectedId;
          layouts.selection.set(current);
          setSelectedId(current);
        }
        setDefaultId(id);
      } else {
        setStatus({
          tone: 'failure',
          text: "Couldn't set the default layout.",
        });
      }
    } finally {
      setBusy(false);
    }
  };
  const show = (next: LayoutDialog): void => {
    changeOpen(false);
    setError(null);
    setMakeDefault(false);
    setDialog(next);
  };
  const close = (): void => setDialog(null);

  const renaming = dialog?.kind === 'rename';
  const save = async (value: string): Promise<void> => {
    const name = value.trim();
    if (!name) {
      setError('Enter a layout name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result =
        name.toLowerCase() === layouts.previous.label.toLowerCase()
          ? 'duplicate'
          : renaming
            ? layouts.rename(dialog.layout.id, name)
            : layouts.save(name);
      if (result === 'duplicate') {
        setError('A layout already has this name. Choose another name.');
        return;
      }
      if (result !== 'saved') {
        setError(
          renaming
            ? "Couldn't rename this layout. Open the list and try again."
            : "Couldn't save this layout. Make sure a Chat panel is open.",
        );
        return;
      }
      if (!renaming && makeDefault && layouts.makeDefault) {
        const saved = layouts.list().find((entry) => entry.name === name);
        if (
          saved &&
          (await layouts.makeDefault.save(saved.id).catch(() => false))
        ) {
          close();
          return;
        }
        close();
        changeOpen(true);
        setStatus({
          tone: 'failure',
          text: "Layout saved, but the default couldn't be updated.",
        });
        return;
      }
      close();
    } catch {
      setError(
        "Couldn't save this layout. Check available storage and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (): Promise<void> => {
    if (!dialog || dialog.kind === 'save' || dialog.kind === 'rename') return;
    setBusy(true);
    setError(null);
    try {
      const ok =
        dialog.kind === 'delete'
          ? layouts.remove(dialog.layout.id)
          : await layouts.apply(
              dialog.kind === 'reset' ? 'initial' : dialog.layout,
            );
      if (ok) {
        if (dialog.kind === 'switch') {
          layouts.selection.set(
            dialog.layout === 'saved' ? 'saved' : dialog.layout.id,
          );
        } else if (dialog.kind === 'reset') {
          layouts.selection.set(null);
        }
        close();
        return;
      }
    } catch {
      // Storage can become unavailable between selecting a layout and applying it.
    } finally {
      setBusy(false);
    }
    setError("Couldn't update the layout. Try again.");
  };

  const reset = dialog?.kind === 'reset';
  const deleting = dialog?.kind === 'delete';
  const action = reset
    ? 'Reset layout'
    : deleting
      ? 'Delete layout'
      : 'Switch layout';
  const selected =
    dialog?.kind === 'switch' || dialog?.kind === 'delete'
      ? dialog.layout === 'saved'
        ? layouts.previous.label
        : dialog.layout.name
      : null;
  return (
    <>
      <TitlebarIconButton
        ref={trigger}
        surface="panelChrome"
        data-testid="workspace-layout-menu-trigger"
        icon={MoreHorizontalIcon}
        aria-label="Layout options"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        holdHoverWhenExpanded
        onClick={() => changeOpen(!open)}
      />
      <Menu
        id={id}
        open={open}
        onOpenChange={changeOpen}
        anchorRef={trigger}
        placement="bottom-right"
        interaction="menu"
        aria-label="Layout options"
        data-testid="workspace-layout-menu"
        closeOnSelect={false}
        className={modePicker ? 'w-64' : undefined}
      >
        {modePicker && <WorkspaceLayoutPicker {...modePicker} />}
        {modePicker?.mode !== 'minimal' && (
          <ActionMenuRowStyle>
            <div className="flex flex-col">
              <MenuItem
                data-testid="save-layout-default-item"
                onClick={() => show({ kind: 'save' })}
              >
                <MenuItemIcon>
                  <PanelLayoutActionIcon action="save" />
                </MenuItemIcon>
                Save layout
              </MenuItem>
              <LayoutSwitcher
                entries={entries}
                selectedId={selectedId}
                defaultId={defaultId}
                setDefault={
                  layouts.makeDefault ? (id) => void setDefault(id) : undefined
                }
                busy={busy}
                previousLabel={
                  defaultId === 'saved' ? layouts.previous.label : undefined
                }
                show={show}
              />
              {status && <ActionMenuStatusLine status={status} />}
              <MenuDivider />
              <MenuItem
                data-testid="reset-workspace-layout"
                onClick={() => show({ kind: 'reset' })}
              >
                <MenuItemIcon>
                  <PanelLayoutActionIcon action="reset" />
                </MenuItemIcon>
                Reset layout
              </MenuItem>
            </div>
          </ActionMenuRowStyle>
        )}
      </Menu>
      {(dialog?.kind === 'save' || renaming) && (
        <RenameDialog
          title={renaming ? 'Rename layout' : 'Save layout'}
          label="Layout name"
          initialValue={renaming ? dialog.layout.name : suggestedName(entries)}
          helperText={renaming ? undefined : layouts.saveHint}
          submitLabel={renaming ? 'Rename' : 'Save'}
          busy={busy}
          error={error}
          onSubmit={(value) => void save(value)}
          onClose={close}
          restoreFocusRef={trigger}
          dataTestId={
            renaming ? 'rename-workspace-layout' : 'save-workspace-layout'
          }
          inputTestId="layout-name"
          submitTestId={
            renaming ? 'confirm-rename-layout' : 'confirm-save-layout'
          }
        >
          {!renaming && layouts.makeDefault && (
            <div className="flex items-center justify-between gap-2 text-xs">
              {layouts.makeDefault.label}
              <ToggleSwitch
                label={layouts.makeDefault.label}
                checked={makeDefault}
                onChange={setMakeDefault}
                disabled={busy}
                size="sm"
              />
            </div>
          )}
        </RenameDialog>
      )}
      {dialog && dialog.kind !== 'save' && !renaming && (
        <ConfirmDialog
          title={
            selected ? (
              <>
                {deleting ? 'Delete layout' : 'Switch to'} “
                <span className={REPLAY_MASK_CLASS}>{selected}</span>”?
              </>
            ) : (
              'Reset layout?'
            )
          }
          message={
            reset
              ? 'This returns the workspace to its original layout and keeps your saved layouts. ' +
                layouts.applyWarning
              : deleting
                ? 'This removes the saved layout and leaves your open panels unchanged.'
                : layouts.applyWarning
          }
          confirmLabel={action}
          confirmTestId="confirm-workspace-layout"
          destructive
          busy={busy}
          busyLabel={
            reset
              ? 'Resetting layout'
              : deleting
                ? 'Deleting layout'
                : 'Switching layout'
          }
          errorSource="workspace-restore-layout"
          errorMessage={error}
          restoreFocusRef={trigger}
          onCancel={close}
          onConfirm={() => void confirm()}
        />
      )}
    </>
  );
}
