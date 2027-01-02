import { useId, type JSX, type ReactNode } from 'react';
type SidebarSortMode = 'manual' | 'last-updated';
import {
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
  MenuItemTrailing,
} from '../primitives/MenuItem';
import { CheckIcon, ShareIcon, DownloadIcon } from '../icons/AppIcons';

const SORT_MODE_OPTIONS: { mode: SidebarSortMode; label: string }[] = [
  { mode: 'manual', label: 'Manual order' },
  { mode: 'last-updated', label: 'Last updated' },
];

export interface SidebarSortMenuItemsProps {
  mode: SidebarSortMode | undefined;
  onSelect: (mode: SidebarSortMode) => void;
  testIdPrefix: string;
  label?: string;
  divider?: boolean;
  dividerAfter?: boolean;
}

export function SidebarSortMenuItems({
  mode,
  onSelect,
  testIdPrefix,
  label = 'Sort by',
  divider = true,
  dividerAfter = false,
}: SidebarSortMenuItemsProps): JSX.Element {
  const resolved = mode === 'last-updated' ? mode : 'manual';
  const labelId = useId();
  return (
    <>
      {divider && <MenuDivider />}
      <MenuLabel id={labelId}>{label}</MenuLabel>
      <div role="group" aria-labelledby={labelId} className="contents">
        {SORT_MODE_OPTIONS.map((option) => (
          <MenuItem
            key={option.mode}
            data-testid={`${testIdPrefix}-${option.mode}`}
            aria-checked={resolved === option.mode}
            role="menuitemradio"
            onClick={(): void => onSelect(option.mode)}
          >
            <MenuItemIcon>
              {resolved === option.mode ? <CheckIcon size="md" /> : null}
            </MenuItemIcon>
            <span className="truncate">{option.label}</span>
          </MenuItem>
        ))}
      </div>
      {dividerAfter && <MenuDivider />}
    </>
  );
}

export interface SidebarChatsSectionMenuItemsProps {
  readonly mode?: SidebarSortMode;
  readonly sortLabel?: string;
  readonly onSort: (mode: SidebarSortMode) => void;
  readonly onShare?: () => void;
  readonly onImport?: () => void;
}

export function SidebarChatsSectionMenuItems({
  mode,
  onSort,
  sortLabel = 'Sort chats by',
  onShare,
  onImport,
}: SidebarChatsSectionMenuItemsProps): JSX.Element {
  const hasActions = onShare !== undefined || onImport !== undefined;
  return (
    <>
      <SidebarSortMenuItems
        mode={mode}
        testIdPrefix="workspace-item-sort"
        label={sortLabel}
        onSelect={onSort}
        divider={false}
        dividerAfter={hasActions}
      />
      {onShare && (
        <MenuItem
          data-testid="workspace-share-template-menu-item"
          onClick={onShare}
        >
          <MenuItemIcon>
            <ShareIcon />
          </MenuItemIcon>
          <span className="truncate">Share template</span>
        </MenuItem>
      )}
      {onImport && (
        <MenuItem
          data-testid="workspace-import-session-menu-item"
          onClick={onImport}
        >
          <MenuItemIcon>
            <DownloadIcon />
          </MenuItemIcon>
          <span className="truncate">Import session…</span>
        </MenuItem>
      )}
    </>
  );
}

export interface SidebarProjectVisibilityOption {
  readonly id: string;
  readonly name: string;
  readonly worktreeCount: number;
  readonly icon: ReactNode;
}

export interface SidebarProjectVisibilityMenuItemsProps {
  readonly options: readonly SidebarProjectVisibilityOption[];
  readonly hiddenWorkspaceIds: readonly string[];
  readonly onChange: (ids: string[]) => void;
}

export function SidebarProjectVisibilityMenuItems({
  options,
  hiddenWorkspaceIds,
  onChange,
}: SidebarProjectVisibilityMenuItemsProps): JSX.Element | null {
  const labelId = useId();
  if (options.length < 2) return null;
  const hidden = new Set(hiddenWorkspaceIds);
  return (
    <>
      <MenuDivider />
      <MenuLabel id={labelId}>Show projects</MenuLabel>
      <div role="group" aria-labelledby={labelId} className="contents">
        {options.map((option) => {
          const visible = !hidden.has(option.id);
          return (
            <MenuItem
              key={option.id}
              role="menuitemcheckbox"
              aria-checked={visible}
              data-testid={`sidebar-projects-show-${option.id}`}
              onClick={(): void => {
                const next = new Set(hidden);
                if (next.has(option.id)) next.delete(option.id);
                else next.add(option.id);
                onChange([...next]);
              }}
            >
              <MenuItemIcon
                data-testid={`sidebar-projects-show-check-${option.id}`}
              >
                {visible ? <CheckIcon /> : null}
              </MenuItemIcon>
              <MenuItemIcon
                data-testid={`sidebar-projects-show-icon-${option.id}`}
              >
                {option.icon}
              </MenuItemIcon>
              <span
                className="min-w-0 flex-1 truncate"
                data-testid={`sidebar-projects-show-label-${option.id}`}
              >
                {option.name}
              </span>
              <MenuItemTrailing
                tone="quaternary"
                data-testid={`sidebar-projects-show-count-${option.id}`}
              >
                {option.worktreeCount}
              </MenuItemTrailing>
            </MenuItem>
          );
        })}
      </div>
    </>
  );
}
