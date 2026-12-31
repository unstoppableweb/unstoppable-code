import { ListRowFrame } from '../primitives/ListRow';
import { ControlButton } from '../primitives/Button';
import { Dot } from '../primitives/Badge';
import {
  useCallback,
  useRef,
  useState,
  type JSX,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { MenuItem, MenuItemIcon } from '../primitives/MenuItem';
import { ActionMenuRowStyle } from '../primitives/ActionMenuItems';
import { Menu, MenuPointAnchor } from '../primitives/Menu';
import {
  CHAT_UNIT_LABEL,
  CHAT_UNIT_LABEL_PLURAL,
  CLOUD_BACKEND_LABEL,
  REMOTE_CONTROL_LABEL,
  WORKSPACE_LABEL,
  WORKTREE_UNIT_LABEL,
  WORKTREE_UNIT_LABEL_PLURAL,
} from '@canopy/protocol';
import {
  ArchiveIcon,
  ChevronDownIcon,
  MoreHorizontalIcon,
  PlusMediumIcon,
  SettingsIcon,
  TrashIcon,
} from '../icons/AppIcons';
import { CloudBackendIcon } from '../icons/CloudBackendIcon';
import { DeviceBackendIcon } from '../icons/DeviceBackendIcon';
import { RailIconButton } from './RailIconButton';
import { HoverCard } from '../primitives/HoverCard';
import { useMediaQuery } from '../primitives/useMediaQuery';
import { ProjectAvatarBadge } from './ProjectAvatarBadge';
import { WorkspaceIconDisclosureSwap } from './WorkspaceIconDisclosureSwap';
import { SIDEBAR_ROW_TRAILING_CELL_CLASSNAME } from '../primitives/sidebar-item-classes';
import { SidebarPinnedBadge, SIDEBAR_PINNED_LABEL } from './SidebarPinnedBadge';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { useSidebarHeaderRest } from '../lib/useSidebarHeaderRest';

export type WorkspaceSectionWarning = 'settings-warning' | null;
export type WorkspaceSectionType = 'single-repo' | 'multi-repo' | 'cowork';

export function workspaceChildUnitLabel(
  workspaceType: WorkspaceSectionType,
  grammaticalNumber: 'singular' | 'plural' = 'singular',
):
  | typeof CHAT_UNIT_LABEL
  | typeof CHAT_UNIT_LABEL_PLURAL
  | typeof WORKTREE_UNIT_LABEL
  | typeof WORKTREE_UNIT_LABEL_PLURAL {
  if (workspaceType === 'cowork') {
    return grammaticalNumber === 'plural'
      ? CHAT_UNIT_LABEL_PLURAL
      : CHAT_UNIT_LABEL;
  }
  return grammaticalNumber === 'plural'
    ? WORKTREE_UNIT_LABEL_PLURAL
    : WORKTREE_UNIT_LABEL;
}

export type WorkspaceSectionBackend = 'remote-control' | 'cloud';

const BACKEND_PIP = {
  'remote-control': { Icon: DeviceBackendIcon, label: REMOTE_CONTROL_LABEL },
  cloud: { Icon: CloudBackendIcon, label: CLOUD_BACKEND_LABEL },
} as const;

export interface WorkspaceSectionHeaderContextAction {
  readonly id: string;
  readonly label: string;
  readonly onSelect: () => void;
  readonly testId?: string;
  readonly icon?: ReactNode;
}

export interface WorkspaceSectionHeaderProps {
  workspaceId?: string;
  name: string;
  nameTone?: 'primary' | 'secondary';
  colorHex?: string;
  fallbackColorHex?: string;
  workspaceType: WorkspaceSectionType;
  avatarUrl?: string;
  backend?: WorkspaceSectionBackend;
  temporary?: boolean;
  worktreeCount: number;
  pinnedToTop?: boolean;
  countPresentation?: 'at-rest' | 'collapsed-only' | 'hidden';
  textScale?: 'default' | 'sidebar';
  repoCount?: number;
  repoNames?: string[];
  collapsed: boolean;
  warning?: WorkspaceSectionWarning;
  canToggleCollapse?: boolean;
  disableDrag?: boolean;
  showCollapseChevron?: boolean;
  inlineCollapseChevron?: boolean;
  addDisabled?: boolean;
  addDisabledTitle?: string;
  onToggleCollapse: () => void;
  onSelectBadge?: () => void;
  onSelectName?: () => void;
  onAdd?: () => void;
  onSettings?: () => void;
  onOptions?: (event: MouseEvent<HTMLButtonElement>) => void;
  onDelete?: () => void;
  removalPresentation?: 'archive' | 'delete';
  dragHandleSlot?: ReactNode;
  dataTestId?: string;
  testIdSuffix?: string;
  addButtonDataAttrs?: Record<`data-${string}`, string>;
  optionsButtonDataAttrs?: Record<`data-${string}`, string>;
  primaryButtonDataAttrs?: Record<`data-${string}`, string>;
  forceShowAddButton?: boolean;
  forceShowControls?: boolean;
  deferHoverActions?: boolean;
  touchTarget?: boolean;
  contextMenuActions?: readonly WorkspaceSectionHeaderContextAction[];
  renderContextMenuItems?: (close: () => void) => ReactNode;
  optionsOpensContextMenu?: boolean;
  hideOptionsForFinePointer?: boolean;
  contextMenuLabel?: string;
  contextMenuTestId?: string;
}

export function WorkspaceSectionHeader({
  workspaceId,
  name,
  nameTone = 'primary',
  colorHex,
  fallbackColorHex,
  workspaceType,
  avatarUrl,
  backend,
  temporary,
  worktreeCount,
  pinnedToTop = false,
  countPresentation = 'at-rest',
  textScale = 'default',
  repoCount,
  repoNames,
  collapsed,
  warning,
  canToggleCollapse,
  disableDrag,
  showCollapseChevron = true,
  inlineCollapseChevron = false,
  addDisabled,
  addDisabledTitle,
  onToggleCollapse,
  onSelectBadge,
  onSelectName,
  onAdd,
  onSettings,
  onOptions: onOptionsProp,
  onDelete,
  removalPresentation = 'delete',
  dragHandleSlot,
  dataTestId,
  testIdSuffix = '',
  addButtonDataAttrs,
  optionsButtonDataAttrs,
  primaryButtonDataAttrs,
  forceShowAddButton,
  forceShowControls,
  deferHoverActions,
  touchTarget = false,
  contextMenuActions,
  renderContextMenuItems,
  optionsOpensContextMenu = false,
  hideOptionsForFinePointer = false,
  contextMenuLabel = `${WORKSPACE_LABEL} actions`,
  contextMenuTestId = 'workspace-section-context-menu',
}: WorkspaceSectionHeaderProps): JSX.Element {
  const hasContextMenu =
    (contextMenuActions?.length ?? 0) > 0 ||
    renderContextMenuItems !== undefined;
  const contextMenuReturnFocusRef = useRef<HTMLElement | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const headerRest = useSidebarHeaderRest(
    collapsed === true,
    contextMenu !== null,
  );
  const onOptions:
    | ((event: MouseEvent<HTMLButtonElement>) => void)
    | undefined =
    onOptionsProp ??
    (optionsOpensContextMenu && hasContextMenu
      ? (event): void => {
          const rect = event.currentTarget.getBoundingClientRect();
          contextMenuReturnFocusRef.current = event.currentTarget;
          setContextMenu({ x: rect.left, y: rect.bottom });
        }
      : undefined);
  const displayName =
    typeof name === 'string' && name.trim().length > 0
      ? name
      : 'Untitled project';
  const isMultiRepo = workspaceType === 'multi-repo';
  const childUnitLabel = workspaceChildUnitLabel(workspaceType).toLowerCase();
  const childUnitLabelPlural = workspaceChildUnitLabel(
    workspaceType,
    'plural',
  ).toLowerCase();
  const computedCanToggle = canToggleCollapse ?? worktreeCount > 0;
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const nameTogglesCollapse = isCoarsePointer || onSelectName === undefined;
  const collapseLabel = computedCanToggle
    ? collapsed
      ? `Expand ${displayName}`
      : `Collapse ${displayName}`
    : `${displayName} has no ${childUnitLabelPlural}`;
  const hasSettingsWarning = warning === 'settings-warning';
  const hasPersistentControls =
    Boolean(forceShowControls) ||
    Boolean(onSettings && hasSettingsWarning) ||
    Boolean(onOptions && forceShowControls) ||
    Boolean(onAdd && (addDisabled || forceShowAddButton)) ||
    Boolean(showCollapseChevron && computedCanToggle && !deferHoverActions);
  const defersPointerHoverActions =
    Boolean(deferHoverActions) && !hasPersistentControls;
  const deferredControlCount =
    [
      onDelete,
      onSettings,
      hideOptionsForFinePointer ? undefined : onOptions,
      onAdd,
    ].filter((handler) => handler !== undefined).length +
    (showCollapseChevron ? 1 : 0);

  const usesInlineChevron =
    inlineCollapseChevron && nameTogglesCollapse && computedCanToggle;
  const primaryButtonIsDragActivator =
    primaryButtonDataAttrs?.['data-workspace-drag-activator'] !== undefined;
  const guardsPointerHoverActions =
    defersPointerHoverActions &&
    worktreeCount > 0 &&
    computedCanToggle &&
    !usesInlineChevron;
  const actionSlotRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const contextMenuAnchorRef = useRef<HTMLSpanElement | null>(null);
  const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
    if (!hasContextMenu) return;
    event.preventDefault();
    event.stopPropagation();
    rootRef.current?.focus({ preventScroll: true });
    contextMenuReturnFocusRef.current = rootRef.current;
    setContextMenu({ x: event.clientX, y: event.clientY });
  };
  const pointerHoverActionsInteractiveRef = useRef(false);
  const suppressGuardedActionClickRef = useRef(false);
  const isPointWithinActionSlot = useCallback(
    (clientX: number, clientY: number): boolean => {
      const rect = actionSlotRef.current?.getBoundingClientRect();
      return Boolean(
        rect &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom,
      );
    },
    [],
  );
  const handlePointerEnter = useCallback(
    (event: PointerEvent): void => {
      if (!guardsPointerHoverActions) return;
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }
      pointerHoverActionsInteractiveRef.current = !isPointWithinActionSlot(
        event.clientX,
        event.clientY,
      );
    },
    [guardsPointerHoverActions, isPointWithinActionSlot],
  );
  const handlePointerMove = useCallback(
    (event: PointerEvent): void => {
      if (
        !guardsPointerHoverActions ||
        pointerHoverActionsInteractiveRef.current
      ) {
        return;
      }
      if (!isPointWithinActionSlot(event.clientX, event.clientY)) {
        pointerHoverActionsInteractiveRef.current = true;
        suppressGuardedActionClickRef.current = false;
      }
    },
    [guardsPointerHoverActions, isPointWithinActionSlot],
  );

  const handlePointerLeave = useCallback(
    (event: PointerEvent): void => {
      if (!guardsPointerHoverActions) return;
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }
      pointerHoverActionsInteractiveRef.current = false;
      suppressGuardedActionClickRef.current = false;
    },
    [guardsPointerHoverActions],
  );
  const handleActionPointerDownCapture = useCallback(
    (event: PointerEvent): void => {
      if (!guardsPointerHoverActions || event.button !== 0) {
        return;
      }
      if (
        pointerHoverActionsInteractiveRef.current ||
        event.pointerType === 'touch'
      ) {
        suppressGuardedActionClickRef.current = false;
        return;
      }
      if (
        event.target instanceof Element &&
        event.target.closest('button, a, [role="button"]')
      ) {
        suppressGuardedActionClickRef.current = false;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      suppressGuardedActionClickRef.current = true;
      onToggleCollapse();
    },
    [guardsPointerHoverActions, onToggleCollapse],
  );
  const handleActionKeyDownCapture = useCallback((): void => {
    suppressGuardedActionClickRef.current = false;
  }, []);
  const handleActionPointerCancelCapture = useCallback((): void => {
    suppressGuardedActionClickRef.current = false;
  }, []);
  const handleActionClickCapture = useCallback((event: MouseEvent): void => {
    if (!suppressGuardedActionClickRef.current) return;
    suppressGuardedActionClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const clearPointerFocus = (): void => {
    const root = rootRef.current;
    const active = root?.ownerDocument.activeElement;
    if (root && active instanceof HTMLElement && root.contains(active)) {
      active.blur();
    }
  };
  const handleRowBackgroundClick = (
    event: MouseEvent<HTMLDivElement>,
  ): void => {
    if (!computedCanToggle) return;
    if (event.target instanceof Element) {
      if (event.target.closest('[data-workspace-header-actions]')) {
        return;
      }
      const button = event.target.closest('button');
      if (
        button &&
        (button.dataset.workspaceDragActivator !== 'icon' || event.detail === 0)
      ) {
        return;
      }
    }
    onToggleCollapse();
    if (event.detail > 0) clearPointerFocus();
  };

  const badgeClickable = !disableDrag || onSelectBadge !== undefined;
  const badgeBaseClass = `focus-ring relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
    onSelectBadge && disableDrag ? 'cursor-pointer' : 'cursor-default'
  }`;

  const badgeKind = (
    <ProjectAvatarBadge
      workspaceId={workspaceId}
      testIdSuffix={testIdSuffix}
      kind={workspaceType}
      temporary={temporary}
      color={colorHex}
      fallbackColor={fallbackColorHex}
      avatarUrl={avatarUrl}
    />
  );
  const badgeContent = usesInlineChevron ? (
    <WorkspaceIconDisclosureSwap
      collapsed={collapsed}
      testIdSuffix={testIdSuffix}
    >
      {badgeKind}
    </WorkspaceIconDisclosureSwap>
  ) : (
    badgeKind
  );

  const countVisible =
    worktreeCount > 0 &&
    countPresentation !== 'hidden' &&
    (countPresentation === 'at-rest' || collapsed === true);
  const atRestTrailingClassName = defersPointerHoverActions
    ? 'pointer-fine:group-hover/sidebar-item:hidden pointer-fine:group-focus-within/sidebar-item:hidden pointer-fine:workspace-header-actions-focused:hidden'
    : onDelete || onSettings || onOptions || onAdd || showCollapseChevron
      ? 'group-hover/sidebar-item:hidden group-focus-within/sidebar-item:hidden pointer-coarse:hidden'
      : '';
  const sidebarCounter =
    textScale === 'sidebar' && countVisible ? (
      <span
        className={`${SIDEBAR_ROW_TRAILING_CELL_CLASSNAME} mr-0.5 pointer-coarse:w-5 ${atRestTrailingClassName}`}
        data-testid={`workspace-section-counter${testIdSuffix}`}
      >
        {worktreeCount}
      </span>
    ) : null;
  const backendPip = ((): JSX.Element | null => {
    if (backend === undefined) return null;
    const { Icon, label } = BACKEND_PIP[backend];
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        data-testid={`workspace-backend-pip${testIdSuffix}`}
        data-backend={backend}
        className={`inline-flex shrink-0 items-center fg-tertiary ${
          defersPointerHoverActions
            ? 'pointer-fine:group-hover/sidebar-item:hidden pointer-fine:group-focus-within/sidebar-item:hidden pointer-fine:workspace-header-actions-focused:hidden'
            : onDelete ||
                onSettings ||
                onOptions ||
                onAdd ||
                showCollapseChevron
              ? 'group-hover/sidebar-item:hidden group-focus-within/sidebar-item:hidden'
              : ''
        }`}
      >
        <Icon size="sm" />
      </span>
    );
  })();

  const nameLabel = (
    <span
      className={`${REPLAY_MASK_CLASS} min-w-0 truncate-fade ${textScale === 'sidebar' ? 'text-s font-normal' : 'text-m font-semibold'} leading-snug ${isMultiRepo && textScale !== 'sidebar' ? 'fg-info' : nameTone === 'secondary' ? 'fg-secondary transition-colors group-hover/sidebar-item:fg-primary' : 'fg-primary'}`}
      title={displayName}
    >
      {displayName}
    </span>
  );

  const iconToggleLabel = collapsed
    ? `Expand project ${displayName}`
    : `Collapse project ${displayName}`;
  const badge =
    usesInlineChevron && !onSelectBadge ? (
      <ControlButton
        type="button"
        presentation="workspace-header-badge"
        appearance={{ clickable: true }}
        aria-label={iconToggleLabel}
        onClick={onToggleCollapse}
      >
        {badgeContent}
      </ControlButton>
    ) : badgeClickable ? (
      <ControlButton
        type="button"
        presentation="workspace-header-badge"
        appearance={{ clickable: !!onSelectBadge && !!disableDrag }}
        aria-label={
          onSelectBadge ? `Select ${displayName}` : `Reorder ${displayName}`
        }
        onClick={onSelectBadge}
      >
        {badgeContent}
      </ControlButton>
    ) : (
      <span className={badgeBaseClass} aria-hidden="true">
        {badgeContent}
      </span>
    );

  return (
    <ListRowFrame
      layout={
        textScale !== 'sidebar'
          ? 'workspace-header'
          : touchTarget
            ? 'workspace-header-sidebar-touch'
            : 'workspace-header-sidebar'
      }
      ref={rootRef}
      data-testid={
        dataTestId === undefined ? undefined : `${dataTestId}${testIdSuffix}`
      }
      className={headerRest.resting ? undefined : 'group group/sidebar-item'}
      data-sidebar-header-resting={headerRest.resting || undefined}
      onPointerEnter={(event): void => {
        headerRest.onPointerEnter(event);
        handlePointerEnter(event);
      }}
      onFocusCapture={headerRest.onFocusCapture}
      onKeyDownCapture={headerRest.onKeyDownCapture}
      onPointerMove={(event): void => {
        headerRest.onPointerMove(event);
        handlePointerMove(event);
      }}
      onPointerLeave={handlePointerLeave}
      onClick={usesInlineChevron ? handleRowBackgroundClick : undefined}
      onContextMenu={hasContextMenu ? handleContextMenu : undefined}
      tabIndex={hasContextMenu ? -1 : undefined}
    >
      <div
        className={`${REPLAY_MASK_CLASS} group/workspace-header relative flex items-center ${textScale === 'sidebar' ? 'h-full gap-1.5' : 'gap-1'} ${touchTarget ? 'min-h-11' : textScale === 'sidebar' ? '' : 'min-h-6'}`}
      >
        {dragHandleSlot !== undefined ? dragHandleSlot : badge}

        <ControlButton
          type="button"
          onClick={(event): void => {
            if (nameTogglesCollapse) onToggleCollapse();
            else onSelectName?.();
            if (event.detail > 0) clearPointerFocus();
          }}
          disabled={nameTogglesCollapse && !computedCanToggle}
          onKeyDown={(event): void => {
            if (
              !hasContextMenu ||
              !(
                event.key === 'ContextMenu' ||
                (event.shiftKey && event.key === 'F10')
              )
            )
              return;
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            contextMenuReturnFocusRef.current = event.currentTarget;
            setContextMenu({ x: bounds.left, y: bounds.bottom });
          }}
          {...(primaryButtonDataAttrs ?? {})}
          presentation="workspace-header-primary"
          appearance={{
            primaryButtonIsDragActivator: !!primaryButtonIsDragActivator,
            defersPointerHoverActions,
            deferredControlCount,
            touchTarget: !!touchTarget,
          }}
          aria-label={`${nameTogglesCollapse ? collapseLabel : `Select ${displayName}`}${
            pinnedToTop ? `, ${SIDEBAR_PINNED_LABEL}` : ''
          }`}
          aria-expanded={
            nameTogglesCollapse && computedCanToggle ? !collapsed : undefined
          }
        >
          {nameLabel}
          {textScale !== 'sidebar' && countVisible && (
            <span className="shrink-0 text-s fg-secondary">
              {worktreeCount}
            </span>
          )}
          {textScale === 'sidebar' && pinnedToTop ? (
            <span className="ml-auto flex shrink-0 items-center gap-2">
              <SidebarPinnedBadge
                testId={`workspace-section-pinned-badge${testIdSuffix}`}
                fadeOnRowHover={false}
                className={atRestTrailingClassName}
              />
              {onSettings &&
              onOptions &&
              onAdd &&
              !hideOptionsForFinePointer &&
              !hasPersistentControls ? (
                <span
                  aria-hidden="true"
                  className={`w-5 shrink-0 pointer-coarse:hidden ${atRestTrailingClassName}`}
                />
              ) : null}
              {sidebarCounter ??
                (onAdd && !hasPersistentControls ? (
                  <span
                    aria-hidden="true"
                    className={`${SIDEBAR_ROW_TRAILING_CELL_CLASSNAME} mr-0.5 pointer-coarse:hidden ${atRestTrailingClassName}`}
                  />
                ) : null)}
            </span>
          ) : (
            sidebarCounter
          )}
        </ControlButton>

        {backendPip}

        <div
          ref={actionSlotRef}
          data-testid={`workspace-section-actions${testIdSuffix}`}
          data-workspace-header-actions="true"
          className={`${
            hasPersistentControls
              ? 'flex shrink-0 items-center -mr-0.5'
              : defersPointerHoverActions
                ? 'flex shrink-0 items-center pointer-fine:invisible pointer-fine:absolute pointer-fine:inset-y-0 pointer-fine:-right-0.5 pointer-fine:group-hover/sidebar-item:visible pointer-fine:group-focus-within/sidebar-item:visible pointer-fine:focus-within:visible'
                : 'hidden shrink-0 items-center -mr-0.5 group-hover/sidebar-item:flex group-focus-within/sidebar-item:flex focus-within:flex pointer-coarse:flex'
          } pointer-coarse:gap-0`}
          onPointerDownCapture={handleActionPointerDownCapture}
          onPointerCancelCapture={handleActionPointerCancelCapture}
          onKeyDownCapture={handleActionKeyDownCapture}
          onClickCapture={handleActionClickCapture}
        >
          {onDelete && (
            <RailIconButton
              icon={removalPresentation === 'archive' ? ArchiveIcon : TrashIcon}
              onClick={onDelete}
              data-testid={`workspace-section-remove${testIdSuffix}`}
              revealOnItemHover={!forceShowControls}
              coarsePointerTarget
              aria-label={
                removalPresentation === 'archive'
                  ? `Archive project ${displayName}`
                  : `Delete ${displayName}`
              }
              tooltipLabel={
                removalPresentation === 'archive'
                  ? 'Archive project'
                  : undefined
              }
            />
          )}

          {onSettings && (
            <span className="relative inline-flex">
              <RailIconButton
                icon={SettingsIcon}
                onClick={onSettings}
                revealOnItemHover={!hasSettingsWarning && !forceShowControls}
                coarsePointerTarget
                aria-label={
                  hasSettingsWarning
                    ? `Settings for ${displayName}, needs attention`
                    : `Settings for ${displayName}`
                }
                tooltipLabel="Settings"
              />
              {hasSettingsWarning && (
                <Dot
                  tone="unread"
                  data-testid={`workspace-settings-warning-dot${testIdSuffix}`}
                  className="pointer-events-none absolute right-0.5 top-0.5"
                />
              )}
            </span>
          )}

          {onOptions && (
            <span
              className={
                hideOptionsForFinePointer
                  ? 'contents pointer-fine:hidden'
                  : 'contents'
              }
            >
              <RailIconButton
                icon={MoreHorizontalIcon}
                onClick={onOptions}
                {...(optionsButtonDataAttrs ?? {})}
                aria-haspopup="menu"
                revealOnItemHover={!forceShowControls}
                coarsePointerTarget
                aria-label={`More actions for ${displayName}`}
                tooltipLabel="More actions"
              />
            </span>
          )}

          {onAdd && (
            <RailIconButton
              icon={PlusMediumIcon}
              onClick={onAdd}
              disabled={addDisabled}
              {...(addButtonDataAttrs ?? {})}
              revealOnItemHover={
                !addDisabled && !(forceShowAddButton || forceShowControls)
              }
              coarsePointerTarget
              aria-label={`Create ${childUnitLabel} for ${displayName}`}
              tooltipLabel={
                addDisabled ? addDisabledTitle : `Create ${childUnitLabel}`
              }
            />
          )}

          {showCollapseChevron && !isCoarsePointer && (
            <RailIconButton
              icon={ChevronDownIcon}
              iconClassName={collapsed ? '-rotate-90' : 'rotate-0'}
              onClick={(event): void => {
                onToggleCollapse();
                if (event.detail > 0) clearPointerFocus();
              }}
              disabled={!computedCanToggle}
              revealOnItemHover={!computedCanToggle && !forceShowControls}
              coarsePointerTarget
              touchTarget={touchTarget}
              aria-label={collapseLabel}
            />
          )}
        </div>
      </div>
      {isMultiRepo && repoCount !== undefined && textScale !== 'sidebar' && (
        <div className={`${REPLAY_MASK_CLASS} -mt-1.5 pl-6`}>
          <RepoCountWithTooltip
            count={repoCount}
            repoNames={repoNames}
            textScale={textScale}
          />
        </div>
      )}
      {contextMenu !== null &&
        hasContextMenu &&
        rootRef.current?.ownerDocument.body !== undefined && (
          <>
            <MenuPointAnchor
              ref={contextMenuAnchorRef}
              x={contextMenu.x}
              y={contextMenu.y}
              ownerDocument={rootRef.current.ownerDocument}
              data-testid={`${contextMenuTestId}-anchor`}
            />
            <Menu
              open
              onOpenChange={(open): void => {
                if (!open) setContextMenu(null);
              }}
              anchorRef={contextMenuAnchorRef}
              returnFocusRef={contextMenuReturnFocusRef}
              placement="bottom-left"
              className="w-45"
              aria-label={contextMenuLabel}
              data-testid={contextMenuTestId}
              onContextMenu={(event): void => event.preventDefault()}
            >
              <ActionMenuRowStyle>
                {contextMenuActions?.map((action) => (
                  <MenuItem
                    key={action.id}
                    data-testid={action.testId}
                    onClick={(): void => {
                      setContextMenu(null);
                      action.onSelect();
                    }}
                  >
                    {action.icon && <MenuItemIcon>{action.icon}</MenuItemIcon>}
                    <span className="truncate">{action.label}</span>
                  </MenuItem>
                ))}
                {renderContextMenuItems?.((): void => setContextMenu(null))}
              </ActionMenuRowStyle>
            </Menu>
          </>
        )}
    </ListRowFrame>
  );
}

const REPO_TOOLTIP_MAX_NAMES = 12;
const REPO_TOOLTIP_GAP = 6;

function RepoCountWithTooltip({
  count,
  repoNames,
  textScale,
}: {
  count: number;
  repoNames?: string[];
  textScale: 'default' | 'sidebar';
}): JSX.Element {
  const label = `${count} ${count === 1 ? 'repo' : 'repos'}`;
  const hasNames = Array.isArray(repoNames) && repoNames.length > 0;
  if (!hasNames) {
    return <span className="text-xs fg-tertiary">{label}</span>;
  }
  return (
    <RepoTooltipTrigger
      label={label}
      repoNames={repoNames}
      textScale={textScale}
    />
  );
}

function RepoTooltipTrigger({
  label,
  repoNames,
  textScale,
}: {
  label: string;
  repoNames: string[];
  textScale: 'default' | 'sidebar';
}): JSX.Element {
  const visibleNames = repoNames.slice(0, REPO_TOOLTIP_MAX_NAMES);
  const remaining = repoNames.length - visibleNames.length;

  return (
    <HoverCard
      placement="below-start"
      placementGap={REPO_TOOLTIP_GAP}
      surfacePadding="relaxed"
      surfaceClassName="min-w-35 max-w-65"
      content={
        <div className="flex flex-col text-xs gap-1">
          <span
            className={`block ${textScale === 'sidebar' ? 'text-xs' : 'text-3xs'} font-normal fg-secondary`}
          >
            Repositories
          </span>
          <ul className="flex flex-col gap-0.5">
            {visibleNames.map((repoName, index) => (
              <li key={`${repoName}-${index}`} className="truncate">
                {repoName}
              </li>
            ))}
            {remaining > 0 && (
              <li className="fg-secondary/80">+ {remaining} more</li>
            )}
          </ul>
        </div>
      }
    >
      <ControlButton
        type="button"
        aria-label={`Repositories: ${repoNames.join(', ')}`}
        presentation="agent-block-output"
        appearance={{ touch: 'contained' }}
      >
        {label}
      </ControlButton>
    </HoverCard>
  );
}
