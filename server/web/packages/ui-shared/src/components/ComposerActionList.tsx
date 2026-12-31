'use client';

import { Button } from '../primitives/Button';
import {
  COMPOSER_MENU_ROW_STYLE,
  MenuItem,
  MenuItemIcon,
  MenuItemTrailing,
  MenuRowStyleProvider,
} from '../primitives/MenuItem';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import {
  useId,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  CheckIcon,
  ChevronLeftMediumIcon,
  ChevronRightMediumIcon,
} from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { groupContiguousRuns } from '../lib/group-runs';
import {
  SlashCommandAvailabilityTag,
  SlashCommandGroupHeading,
  SlashCommandPendingSpinner,
} from './SlashCommandPrimitives';
import { Notice } from '../primitives/Notice';
import { Tooltip } from '../primitives/Tooltip';
import { EmptyStateRow, ErrorBanner } from '../primitives/StatusBlocks';

export interface ComposerActionRow {
  id: string;
  label: string;
  description?: string;
  icon: ReactNode;
  group: string;
  value?: string;
  shortcut?: string;
  opensMenu?: boolean;
  popupRole?: 'menu' | 'dialog';
  disabled?: boolean;
  selected?: boolean;
  ariaChecked?: boolean;
  checked?: boolean;
  dataTestId?: string;
  completion?: boolean;
  available?: boolean;
  busy?: boolean;
  onSelect: () => void;
}

export interface ComposerActionListError {
  message: string;
  title?: string;
  tone?: 'error' | 'attention';
  onRetry?: () => void;
  retrying?: boolean;
  recorded?: boolean;
}

export interface ComposerShowAllControl {
  label: string;
  onSelect: () => void;
  dataTestId?: string;
}

const COMPOSER_SHOW_ALL_ROW_ID = 'show-all';

function isRadioRow(row: ComposerActionRow): boolean {
  return row.checked !== undefined;
}

export function ComposerActionList({
  rows,
  menuRef,
  activeId,
  onActiveIdChange,
  onHoveredIdChange,
  onBack,
  scope,
  loading,
  dataTestIdPrefix,
  blockRowsFromReplay = false,
  groupRuns = false,
  flat = false,
  showAll,
  error = null,
}: {
  rows: ComposerActionRow[];
  menuRef?: RefObject<HTMLDivElement | null>;
  activeId?: string | null;
  onActiveIdChange?: (id: string | null) => void;
  onHoveredIdChange?: (id: string | null) => void;
  onBack?: () => void;
  scope?: string;
  loading?: boolean;
  dataTestIdPrefix: string;
  blockRowsFromReplay?: boolean;
  groupRuns?: boolean;
  flat?: boolean;
  showAll?: ComposerShowAllControl;
  error?: ComposerActionListError | null;
}): JSX.Element {
  const listId = useId();
  const [localActiveId, setLocalActiveId] = useState<string | null>(null);
  const highlightedId = activeId === undefined ? localActiveId : activeId;
  const setHighlightedId = onActiveIdChange ?? setLocalActiveId;
  const deferOffscreenContents = rows.length > 30;
  const groups = flat
    ? rows.length > 0
      ? [{ key: 'Search results', occurrence: 0, rows }]
      : []
    : groupRuns
      ? groupContiguousRuns(rows, (row) => row.group)
      : Array.from(new Set(rows.map((row) => row.group))).map((group) => ({
          key: group,
          occurrence: 0,
          rows: rows.filter((row) => row.group === group),
        }));
  const showAllId = `${listId}-${COMPOSER_SHOW_ALL_ROW_ID}`;
  const showsEmptyLine =
    rows.length === 0 && (error === null || error.tone === 'attention');
  return (
    <div
      ref={menuRef}
      id={listId}
      className="flex min-h-0 flex-col"
      onPointerMove={(event) => {
        if (event.movementX !== 0 || event.movementY !== 0)
          setHighlightedId(null);
      }}
      onKeyDown={(event) => {
        if (
          !['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(
            event.key,
          )
        )
          return;
        const radioGroup =
          event.target instanceof Element
            ? event.target.closest('[role="radiogroup"]')
            : null;
        if (!radioGroup && ['ArrowLeft', 'ArrowRight'].includes(event.key))
          return;
        const buttons = Array.from(
          (
            radioGroup ?? event.currentTarget
          ).querySelectorAll<HTMLButtonElement>(
            '[data-action-row]:not(:disabled)',
          ),
        );
        if (!buttons.length) return;
        event.preventDefault();
        if (radioGroup) event.stopPropagation();
        const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
        const index =
          event.target instanceof HTMLButtonElement
            ? buttons.indexOf(event.target)
            : -1;
        const next =
          index < 0
            ? forward
              ? 0
              : buttons.length - 1
            : (index + (forward ? 1 : -1) + buttons.length) % buttons.length;
        setHighlightedId(buttons[next].id);
        buttons[next].focus();
        buttons[next].scrollIntoView?.({ block: 'nearest' });
        if (radioGroup) buttons[next].click();
      }}
    >
      {onBack && (
        <div
          className="flex shrink-0 items-center gap-2 px-2 py-1"
          onMouseDown={(event) => event.preventDefault()}
        >
          <Button
            variant="ghost"
            size="compact"
            onClick={onBack}
            aria-label="Back to all actions"
          >
            <ChevronLeftMediumIcon size="sm" aria-hidden className="shrink-0" />
            {scope}
          </Button>
        </div>
      )}
      {error && (
        <div
          className="shrink-0 px-2 pt-2"
          onMouseDown={(event) => event.preventDefault()}
        >
          {error.tone === 'attention' ? (
            <Notice
              intent="attention"
              {...(error.title ? { title: error.title } : {})}
              data-testid={`${dataTestIdPrefix}-menu-notice`}
            >
              {error.message}
            </Notice>
          ) : (
            <ErrorBanner
              errorSource="composer-action-list"
              className=""
              error={error.message}
              {...(error.onRetry ? { onRetry: error.onRetry } : {})}
              retrying={error.retrying ?? false}
              errorRecordingDisabled={error.recorded ?? false}
              testId={`${dataTestIdPrefix}-menu-error`}
            />
          )}
        </div>
      )}
      <OverlayScrollArea
        className="min-h-0 flex-1"
        viewport="menu"
        contentClassName="flex min-w-0 flex-col gap-1.5 py-1"
        railClassName="-right-1"
        thumbEndInset={20}
        edgeFadeSize={8}
        viewportProps={{ 'data-testid': `${dataTestIdPrefix}-menu-scroll` }}
      >
        <MenuRowStyleProvider value={COMPOSER_MENU_ROW_STYLE}>
          {groups.map(({ key: group, occurrence, rows: groupRows }) => {
            const radioGroup = groupRows.every(isRadioRow);
            const tabStop = radioGroup
              ? (groupRows.find((row) => row.checked && !row.disabled) ??
                groupRows.find((row) => !row.disabled))
              : undefined;
            return (
              <div
                key={`${group}:${occurrence}`}
                role={radioGroup ? 'radiogroup' : 'group'}
                aria-label={group}
                data-testid={`${dataTestIdPrefix}-plus-${group === 'Current settings' ? 'settings' : group.toLowerCase().replace(/ /g, '-')}${occurrence > 0 ? `-${occurrence}` : ''}`}
              >
                {!flat && <SlashCommandGroupHeading label={group} compact />}
                <div
                  className={
                    blockRowsFromReplay ? REPLAY_BLOCK_CLASS : undefined
                  }
                >
                  {groupRows.map((row) => (
                    <MenuItem
                      key={row.id}
                      asButton
                      id={`${listId}-${encodeURIComponent(row.id)}`}
                      data-action-row
                      data-row-id={row.id}
                      data-completion-row={row.completion || undefined}
                      data-testid={row.dataTestId}
                      disabled={row.disabled}
                      aria-disabled={row.busy || undefined}
                      aria-busy={row.busy || undefined}
                      role={isRadioRow(row) ? 'radio' : undefined}
                      tabIndex={
                        radioGroup ? (row === tabStop ? 0 : -1) : undefined
                      }
                      aria-checked={row.checked}
                      aria-pressed={
                        isRadioRow(row) ? undefined : row.ariaChecked
                      }
                      aria-haspopup={row.popupRole}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={row.busy ? undefined : row.onSelect}
                      onPointerEnter={(event) =>
                        onHoveredIdChange?.(
                          row.disabled ? null : event.currentTarget.id,
                        )
                      }
                      onPointerLeave={() => onHoveredIdChange?.(null)}
                      deferOffscreen={deferOffscreenContents}
                      highlight={
                        highlightedId
                          ? highlightedId ===
                            `${listId}-${encodeURIComponent(row.id)}`
                            ? 'active'
                            : 'quiet'
                          : row.selected
                            ? 'active'
                            : undefined
                      }
                    >
                      <MenuItemIcon
                        tone={row.disabled ? 'inherit' : 'tertiary'}
                      >
                        {row.icon}
                      </MenuItemIcon>
                      <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
                        <span className="max-w-full shrink-0 truncate">
                          {row.label}
                        </span>
                        {row.description && (
                          <Tooltip
                            whenClipped
                            label={row.description}
                            clamp
                            allowShrink
                            delay="long"
                            replayBlock
                          >
                            <span
                              data-action-description
                              className={`min-w-0 truncate ${row.disabled ? '' : 'fg-tertiary'}`}
                            >
                              {row.description}
                            </span>
                          </Tooltip>
                        )}
                      </span>
                      {row.available && <SlashCommandAvailabilityTag />}
                      {row.busy && <SlashCommandPendingSpinner />}
                      {(row.value !== undefined || row.opensMenu) && (
                        <span
                          data-menu-trailing
                          className="ml-auto flex max-w-2/5 shrink-0 items-center gap-1 fg-tertiary"
                        >
                          {row.value !== undefined && (
                            <span
                              data-menu-value
                              className="min-w-0 truncate text-right fg-tertiary"
                              title={row.value}
                            >
                              {row.value}
                            </span>
                          )}
                          {row.opensMenu && (
                            <ChevronRightMediumIcon
                              size="sm"
                              data-menu-chevron
                              aria-hidden
                              className="shrink-0 fg-tertiary"
                            />
                          )}
                        </span>
                      )}
                      {row.shortcut !== undefined && (
                        <MenuItemTrailing tone="quaternary" data-menu-shortcut>
                          {row.shortcut}
                        </MenuItemTrailing>
                      )}
                      {isRadioRow(row) && (
                        <span
                          aria-hidden
                          className="ml-auto flex h-4 w-4 shrink-0 items-center justify-center fg-primary"
                        >
                          {row.checked && (
                            <CheckIcon
                              data-radio-check
                              data-menu-check
                              size="sm"
                            />
                          )}
                        </span>
                      )}
                    </MenuItem>
                  ))}
                </div>
              </div>
            );
          })}
          {showAll && rows.length > 0 && (
            <MenuItem
              asButton
              id={showAllId}
              data-action-row
              data-show-all-row
              data-testid={showAll.dataTestId}
              onMouseDown={(event) => event.preventDefault()}
              onClick={showAll.onSelect}
              onPointerEnter={(event) =>
                onHoveredIdChange?.(event.currentTarget.id)
              }
              onPointerLeave={() => onHoveredIdChange?.(null)}
              highlight={
                highlightedId === showAllId
                  ? 'active'
                  : highlightedId
                    ? 'quiet'
                    : undefined
              }
            >
              <span className="fg-secondary">{showAll.label}</span>
            </MenuItem>
          )}
        </MenuRowStyleProvider>
        {showsEmptyLine && (
          <div className="px-2">
            <EmptyStateRow
              title={
                loading
                  ? 'Discovering skills and commands…'
                  : 'No matching actions, skills, or plugins'
              }
            />
          </div>
        )}
      </OverlayScrollArea>
    </div>
  );
}
