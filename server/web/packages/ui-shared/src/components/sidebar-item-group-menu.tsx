import type { SidebarItemGroup } from '@canopy/protocol/sidebar';
import {
  ChevronDownMediumIcon,
  ChevronTopMediumIcon,
  FolderIcon,
  FolderPlusIcon,
  MinusIcon,
  SettingsIcon,
} from '../icons/AppIcons';
import type { WorktreeMenuItem } from './WorktreeActionsMenu';
import {
  sidebarItemGroupColor,
  type SidebarItemGroupUnitLabel,
} from './SidebarItemGroup';

function groupDestinations(
  groups: readonly SidebarItemGroup[],
  excludeId: string | undefined,
  onMove: (groupId: string) => void,
): WorktreeMenuItem[] {
  return groups
    .filter((group) => group.id !== excludeId)
    .map((group): WorktreeMenuItem => ({
      key: `sidebar-group-${group.id}`,
      label: group.name,
      userAuthoredLabel: true,
      icon: (
        <span
          aria-hidden="true"
          className="h-2 w-2 rounded-full"
          style={{ backgroundColor: sidebarItemGroupColor(group.color) }}
        />
      ),
      onSelect: (): void => onMove(group.id),
    }));
}

export function sidebarItemGroupRowMenu({
  groups,
  currentGroupId,
  eligible,
  onNewGroup,
  onMove,
  onEdit,
  onToggle,
  onRemove,
}: {
  groups: readonly SidebarItemGroup[];
  currentGroupId?: string;
  unitLabel: SidebarItemGroupUnitLabel;
  eligible: boolean;
  onNewGroup?: () => void;
  onMove: (groupId: string) => void;
  onEdit?: (groupId: string) => void;
  onToggle?: (groupId: string) => void;
  onRemove: () => void;
}): WorktreeMenuItem[] {
  if (!eligible) return [];
  const current = groups.find((group) => group.id === currentGroupId);
  const create: WorktreeMenuItem[] = onNewGroup
    ? [
        {
          key: 'sidebar-group-new',
          label: 'New group',
          icon: <FolderPlusIcon />,
          onSelect: onNewGroup,
        },
      ]
    : [];
  const destinations = groupDestinations(groups, current?.id, onMove);
  if (!current && groups.length === 0)
    return create.map((item) => ({ ...item, label: 'Add to new group' }));
  const submenu: WorktreeMenuItem[] = current
    ? [
        {
          key: 'sidebar-group-label',
          kind: 'label',
          label: current.name,
          userAuthoredLabel: true,
          icon: null,
        },
        ...(onEdit
          ? [
              {
                key: 'sidebar-group-edit',
                label: 'Edit group…',
                icon: <SettingsIcon />,
                onSelect: (): void => onEdit(current.id),
              } satisfies WorktreeMenuItem,
            ]
          : []),
        ...(onToggle
          ? [
              {
                key: 'sidebar-group-toggle',
                label: current.collapsed ? 'Expand group' : 'Collapse group',
                icon: current.collapsed ? (
                  <ChevronDownMediumIcon />
                ) : (
                  <ChevronTopMediumIcon />
                ),
                onSelect: (): void => onToggle(current.id),
              } satisfies WorktreeMenuItem,
            ]
          : []),
        {
          key: 'sidebar-group-remove',
          label: 'Remove from group',
          icon: <MinusIcon />,
          onSelect: onRemove,
        },
        ...(destinations.length > 0 || create.length > 0
          ? [
              {
                key: 'sidebar-group-move-label',
                kind: 'label',
                label: 'Move to',
                icon: null,
                separatorBefore: true,
              } satisfies WorktreeMenuItem,
            ]
          : []),
        ...destinations,
        ...create,
      ]
    : [
        ...create,
        ...destinations.map((item, index) => ({
          ...item,
          separatorBefore: index === 0 && create.length > 0,
        })),
      ];
  if (submenu.length === 0) return [];
  return [
    {
      key: 'sidebar-group-organize',
      kind: 'submenu',
      label: current ? 'Group' : 'Add to group',
      icon: current ? (
        <span
          aria-hidden="true"
          className="h-2 w-2 rounded-full"
          style={{ backgroundColor: sidebarItemGroupColor(current.color) }}
        />
      ) : (
        <FolderIcon />
      ),
      submenu,
    },
  ];
}

export function sidebarItemGroupBulkMenu({
  groups,
  currentGroupIds,
  onNewGroup,
  onMove,
  onRemove,
}: {
  groups: readonly SidebarItemGroup[];
  currentGroupIds: readonly (string | undefined)[];
  onNewGroup?: () => void;
  onMove: (groupId: string) => void;
  onRemove: () => void;
}): WorktreeMenuItem[] {
  if (currentGroupIds.length === 0) return [];
  const [first] = currentGroupIds;
  const shared =
    first !== undefined && currentGroupIds.every((id) => id === first)
      ? first
      : undefined;
  const anyGrouped = currentGroupIds.some((id) => id !== undefined);
  const create: WorktreeMenuItem[] = onNewGroup
    ? [
        {
          key: 'sidebar-group-new',
          label: 'New group',
          icon: <FolderPlusIcon />,
          onSelect: onNewGroup,
        },
      ]
    : [];
  if (groups.length === 0 && !anyGrouped) {
    return create.map((item) => ({ ...item, label: 'Add to new group' }));
  }
  const destinations = groupDestinations(groups, shared, onMove).map(
    (item, index) => ({
      ...item,
      separatorBefore: index === 0 && create.length > 0,
    }),
  );
  const remove: WorktreeMenuItem = {
    key: 'sidebar-group-remove',
    label: 'Remove from group',
    icon: <MinusIcon />,
    onSelect: onRemove,
    separatorBefore: true,
  };
  return [
    {
      key: 'sidebar-group-organize',
      kind: 'submenu',
      label: 'Move to group',
      icon: <FolderIcon />,
      submenu: [...create, ...destinations, ...(anyGrouped ? [remove] : [])],
    },
  ];
}
