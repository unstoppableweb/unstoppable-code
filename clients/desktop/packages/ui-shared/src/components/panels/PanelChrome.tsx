import { WorkspaceChrome } from './WorkspaceChrome';
import { WorkspaceLayoutTools } from './WorkspaceLayoutTools';
import {
  memo,
  useContext,
  useId,
  useRef,
  useState,
  type JSX,
  type NamedExoticComponent,
} from 'react';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  type ActionMenuItem,
} from '../../primitives/ActionMenuItems';
import { Menu } from '../../primitives/Menu';
import {
  ChevronDownMediumIcon,
  ChevronLeftMediumIcon,
  ChevronRightMediumIcon,
  ChevronTopMediumIcon,
  CloseIcon,
  MaximizeIcon,
  RestoreIcon,
} from '../../icons/AppIcons';
import { TitlebarIconButton } from '../TitlebarIconButton';
import {
  PanelCloseIcon,
  PanelFullScreenIcon,
  PanelNewWindowIcon,
  PanelSplitDirectionIcon,
} from '../../icons/PanelMenuIcons';
import { PanelLayoutIcon, type AppIcon } from '../../icons/AppIcons';
import type {
  PanelCollapseEdge,
  PanelIntentCallbacks,
  PanelSplitDirection,
} from '../../panels/registry-types';
import type { PanelTabStyle } from './PanelTabBar';

/**
 * All user-visible copy for the group chrome, injected via props because the
 * shared package cannot import the brand runtime. Apps that need branded or
 * localized copy pass their own labels; {@link DEFAULT_PANEL_CHROME_LABELS}
 * provides neutral English defaults.
 */
export interface PanelChromeLabels {
  /** Maximize ("Full screen") menu item label. */
  maximize: string;
  /** Restore direct-button label, shown only while maximized. */
  restore: string;
  /** Overflow ("…") menu trigger label. */
  more: string;
  /** Close-group menu item label (closes every tab in the group). */
  close: string;
  /** Split submenu section label. */
  split: string;
  splitUp: string;
  splitDown: string;
  splitLeft: string;
  splitRight: string;
  /** Pop-out menu item label; only used when the item renders. */
  popOut?: string;
  /** Why `popOut` is unavailable (the layout has a single group). */
  popOutBlocked?: string;
  /** Direct expand-button label/tooltip, shown while the group is collapsed. */
  expand: string;
  /** Empty-group placeholder copy (group with zero tabs). */
  emptyGroup?: string;
  /** Close a single panel, including an empty one. */
  closeGroup?: string;
}

const DEFAULT_POP_OUT_LABEL = 'New window';

/** Neutral English defaults for {@link PanelChromeLabels}. */
export const DEFAULT_PANEL_CHROME_LABELS: PanelChromeLabels = {
  maximize: 'Full screen',
  restore: 'Exit full screen',
  more: 'More group actions',
  close: 'Close all tabs in panel',
  split: 'Split group',
  splitUp: 'Split up',
  splitDown: 'Split down',
  splitLeft: 'Split left',
  splitRight: 'Split right',
  popOut: DEFAULT_POP_OUT_LABEL,
  popOutBlocked: 'Split the layout first — the last group cannot pop out',
  expand: 'Expand',
  emptyGroup: 'No panels in this group',
  closeGroup: 'Close panel',
};

export interface PanelChromeProps {
  groupId: string;
  /** Whether this group is currently maximized (drives `aria-pressed`). */
  isMaximized: boolean;
  /**
   * Whether the layout has more than one group. Closing the last root group
   * and maximizing a lone group are both disabled (the grid engine always
   * holds at least one view, and maximize requires >= 2 views).
   */
  hasMultipleGroups: boolean;
  /** A collapsed drawer does not give the workspace anything to hide. */
  canMaximize?: boolean;
  callbacks: PanelIntentCallbacks;
  /** @defaultValue {@link DEFAULT_PANEL_CHROME_LABELS} */
  labels?: PanelChromeLabels;
  /**
   * Whether the pop-out affordance should render. The button also requires
   * `callbacks.onPopOutGroup` to be present (optional until Phase 9).
   */
  canPopOut?: boolean;
  /** Expanded tab bars expose a direct close button scoped to their tabs. */
  tabCount?: number;
  /** A saved, collapsed horizontal strip can still be reopened. */
  expand?: { edge: PanelCollapseEdge } | null;
  /** @deprecated Menus always use the shared owner-document floating layer. */
  floating?: boolean;
  /** Fixed-layout presentation: direct Full screen/Exit full screen and Hide buttons. */
  minimal?: { hideLabel: string };
  /**
   * The group's tab style. Both tab styles use the shared Lucide glyphs.
   * @defaultValue 'classic'
   */
  tabStyle?: PanelTabStyle;
}

const SPLIT_DIRECTIONS: readonly PanelSplitDirection[] = [
  'up',
  'down',
  'left',
  'right',
];

function splitDirectionLabel(
  labels: PanelChromeLabels,
  direction: PanelSplitDirection,
): string {
  switch (direction) {
    case 'up':
      return labels.splitUp;
    case 'down':
      return labels.splitDown;
    case 'left':
      return labels.splitLeft;
    case 'right':
      return labels.splitRight;
  }
}

/** Pointing AWAY from the collapse edge (expand direction). */
const EXPAND_ICONS: Record<PanelCollapseEdge, AppIcon> = {
  left: ChevronRightMediumIcon,
  right: ChevronLeftMediumIcon,
  top: ChevronDownMediumIcon,
  bottom: ChevronTopMediumIcon,
};

interface ChromeIcons {
  maximize: AppIcon;
  restore: AppIcon;
  close: AppIcon;
  /** Size of the maximize/restore arrows. */
  arrowSize: number;
}

const CHROME_ICONS: ChromeIcons = {
  maximize: MaximizeIcon,
  restore: RestoreIcon,
  close: CloseIcon,
  arrowSize: 14,
};

/**
 * The workspace controls follow a visible group. Hosting them doesn't
 * prevent that group from closing when another panel remains.
 * Display-only; every gesture routes through {@link PanelIntentCallbacks}.
 */
function PanelChromeComponent({
  groupId,
  isMaximized,
  hasMultipleGroups,
  canMaximize = hasMultipleGroups,
  callbacks,
  labels,
  canPopOut,
  tabCount,
  expand,
  minimal,
}: PanelChromeProps): JSX.Element {
  const slots = useContext(WorkspaceChrome);
  const workspace = slots?.groupId === groupId ? slots : null;
  const resolvedLabels = labels ?? DEFAULT_PANEL_CHROME_LABELS;
  const icons = CHROME_ICONS;
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  const popOutLabel = resolvedLabels.popOut ?? DEFAULT_POP_OUT_LABEL;
  const showPopOut =
    (canPopOut ?? false) && callbacks.onPopOutGroup !== undefined;

  const showMaximize = canMaximize && !isMaximized;
  const toggleLabel = isMaximized
    ? resolvedLabels.restore
    : resolvedLabels.maximize;
  const fullScreenButton = (isMaximized ||
    (showMaximize && (slots || minimal !== undefined))) && (
    <TitlebarIconButton
      surface="panelChrome"
      data-testid={
        isMaximized
          ? `panel-group-restore-${groupId}`
          : `panel-group-maximize-${groupId}`
      }
      icon={isMaximized ? icons.restore : icons.maximize}
      iconSize={icons.arrowSize}
      aria-label={toggleLabel}
      title={toggleLabel}
      onClick={() => callbacks.onMaximizeGroup(groupId, !isMaximized)}
    />
  );

  if (minimal !== undefined) {
    return (
      <div className="canopy-panel-chrome">
        {fullScreenButton}
        <TitlebarIconButton
          surface="panelChrome"
          data-testid={`panel-group-hide-${groupId}`}
          icon={icons.close}
          aria-label={minimal.hideLabel}
          title={minimal.hideLabel}
          disabled={callbacks.onCollapseGroup === undefined}
          onClick={(): void => {
            if (isMaximized) callbacks.onMaximizeGroup(groupId, false);
            callbacks.onCollapseGroup?.(groupId, true);
          }}
        />
      </div>
    );
  }

  const showClose = tabCount !== undefined && hasMultipleGroups && !isMaximized;
  const closeLabel =
    tabCount !== undefined && tabCount > 1
      ? resolvedLabels.close
      : (resolvedLabels.closeGroup ?? 'Close panel');
  const closeGroup = (): void => callbacks.onCloseGroup(groupId);
  const menuItems: ActionMenuItem[] = [
    ...SPLIT_DIRECTIONS.map(
      (direction): ActionMenuItem => ({
        key: `split-${direction}`,
        label: splitDirectionLabel(resolvedLabels, direction),
        icon: <PanelSplitDirectionIcon direction={direction} />,
        testId: `panel-group-split-${groupId}-${direction}`,
        onSelect: (): void => {
          callbacks.onSplitGroup(groupId, direction);
        },
      }),
    ),
    ...(showPopOut
      ? [
          {
            key: 'pop-out',
            label: popOutLabel,
            icon: <PanelNewWindowIcon />,
            separatorBefore: true,
            testId: `panel-group-pop-out-${groupId}`,
            // Popping out the ONLY group would empty the main grid, which the
            // layout engine refuses — so the row must read as unavailable
            // instead of silently doing nothing (same gate as Full screen).
            disabled: !hasMultipleGroups,
            tooltip: hasMultipleGroups
              ? undefined
              : resolvedLabels.popOutBlocked,
            onSelect: (): void => {
              callbacks.onPopOutGroup?.(groupId);
            },
          },
        ]
      : []),
    ...(showMaximize
      ? [
          {
            key: 'maximize',
            label: resolvedLabels.maximize,
            icon: <PanelFullScreenIcon />,
            separatorBefore: !showPopOut,
            testId: `panel-group-maximize-${groupId}`,
            onSelect: (): void => {
              callbacks.onMaximizeGroup(groupId, true);
            },
          },
        ]
      : []),
  ];
  if (!showClose) {
    menuItems.push({
      key: 'close',
      label: resolvedLabels.close,
      icon: <PanelCloseIcon />,
      separatorBefore: true,
      testId: `panel-group-close-${groupId}`,
      disabled: !hasMultipleGroups,
      onSelect: closeGroup,
    });
  }

  const menuLabel = resolvedLabels.more;
  const menuBody = (
    <Menu
      id={menuId}
      open={menuOpen}
      onOpenChange={setMenuOpen}
      anchorRef={triggerRef}
      placement="bottom-right"
      aria-label={menuLabel}
      data-testid={`panel-group-actions-menu-${groupId}`}
      className="w-max min-w-30 max-w-[calc(100vw-16px)]"
    >
      <ActionMenuRowStyle>
        <ActionMenuItems
          items={menuItems}
          onSelect={(item): void => {
            if (item.disabled || !item.onSelect) return;
            item.onSelect();
            setMenuOpen(false);
            // Hand focus back to the trigger, as a Menu pick does.
            triggerRef.current?.focus({ preventScroll: true });
          }}
        />
      </ActionMenuRowStyle>
    </Menu>
  );

  return (
    <div className="canopy-panel-chrome">
      {fullScreenButton}
      {workspace?.toggles}
      {workspace?.layouts && !isMaximized && callbacks.onMoveGroup && (
        <WorkspaceLayoutTools
          key={workspace.layouts.scope}
          layouts={workspace.layouts}
        />
      )}
      {!slots && (
        <div className="canopy-panel-chrome-menu-root">
          <TitlebarIconButton
            ref={triggerRef}
            surface="panelChrome"
            data-testid={`panel-group-menu-${groupId}`}
            // Layout, not generic overflow: this menu is the four split
            // directions plus window placement, so it takes the canvas-grid
            // glyph rather than the "…" every other overflow trigger uses.
            icon={PanelLayoutIcon}
            aria-label={menuLabel}
            title={menuLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            onClick={(): void => {
              setMenuOpen((open) => !open);
            }}
          />
          {menuBody}
        </div>
      )}
      {showClose ? (
        <TitlebarIconButton
          surface="panelChrome"
          data-testid={`panel-group-close-${groupId}`}
          icon={icons.close}
          aria-label={closeLabel}
          title={closeLabel}
          onClick={closeGroup}
        />
      ) : expand !== null &&
        expand !== undefined &&
        callbacks.onCollapseGroup !== undefined ? (
        <TitlebarIconButton
          surface="panelChrome"
          data-testid={`panel-group-expand-${groupId}`}
          icon={EXPAND_ICONS[expand.edge]}
          aria-label={resolvedLabels.expand}
          title={resolvedLabels.expand}
          onClick={(): void => {
            callbacks.onCollapseGroup?.(groupId, false);
          }}
        />
      ) : null}
    </div>
  );
}

export const PanelChrome: NamedExoticComponent<PanelChromeProps> =
  memo(PanelChromeComponent);
