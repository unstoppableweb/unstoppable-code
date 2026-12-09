import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  MenuSurface,
  OverlayScrollArea,
  TabContextMenu,
  TitlebarIconButton,
  type TabContextMenuItem,
} from '@canopy/ui-shared';
import {
  BulletListIcon,
  ChatIcon,
  SidebarHiddenRightWideIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  closeActivityTab,
  isActivityInPopOut,
  isActivityTabShown,
  openActivityInSidePanel,
  openActivitySectionInSidePanel,
} from '@/lib/panels/activity-section-panel-open';
import { useWorkspaceLayoutModeStore } from '@/stores/workspaceLayoutModeStore';
import { useChatStore } from '@/stores/chatStore';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  ACTIVITY_CARD_ELEMENT_ID,
  activityCardHost,
  isActivityCardOpen,
  useActivityCardStore,
} from '@/stores/activityCardStore';
import { placeActivity } from './activity-placement';
import { usePanelPlacement } from '@/lib/panels/panel-placement-context';
import { SharedActivityPanelAdapter } from './SharedActivityPanelAdapter';

/**
 * The chat tab id of the chat that hosts the card (see
 * {@link activityCardHost}) when it is the tab `activePanelId` names, else
 * `null`. A string, not the layout, so other layout changes don't re-render.
 */
function useHostedChatTabId(
  worktreeKey: string | null,
  activePanelId: string | null,
): string | null {
  const focusedPanelId = useActivityCardStore((state) =>
    worktreeKey === null ? undefined : state.focusedChatPanels[worktreeKey],
  );
  return usePanelLayoutStore((state) => {
    if (worktreeKey === null) return null;
    const host = activityCardHost(state.layouts[worktreeKey], focusedPanelId);
    return host !== null && host.panelId === activePanelId
      ? host.chatTabId
      : null;
  });
}

/**
 * Whether Activity shows as a Side Panel tab instead of the card: the
 * person chose the Side Panel, and the layout is Minimal. Advanced has no
 * Side Panel, so it always uses the card.
 */
function useActivityInSidePanel(worktreeKey: string | null): boolean {
  const minimal = useWorkspaceLayoutModeStore(
    (state) =>
      worktreeKey !== null && state.entries[worktreeKey]?.mode === 'minimal',
  );
  const placement = useActivityCardStore((state) => state.placement);
  return minimal && placement === 'side-panel';
}

/**
 * The button that shows or hides Activity, at the right end of the title row
 * of the group whose chat hosts the card. It is a toggle, not a popover
 * trigger: the card stays put while the user works and closes only from
 * here. With Activity placed in the Side Panel (Minimal only), it shows and
 * hides the Activity tab there instead. Its right-click menu picks the
 * placement; one choice for every chat, like the card's shown state.
 *
 * Renders only where the card can show: the selected worktree's grid, in the
 * group whose shown chat hosts the card (`ActivityCardChatLayout` hosts the
 * card inside the chat). Pop-out windows render no title-row accessories, so
 * it stays in the main window.
 */
export function ActivityCardToggle({
  projectId,
  worktreeId,
  activePanelId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  /** The tab the group shows, or `null` for an empty group. */
  readonly activePanelId: string | null;
}): JSX.Element | null {
  // The task the window shows, a task on another computer included
  // (CAN-7777): its Activity reads only what its scope serves.
  const selected = useChatStore((state) => {
    const shown = activeChatSelection(state);
    return shown?.projectId === projectId && shown.worktreeId === worktreeId;
  });
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const hostedChatTabId = useHostedChatTabId(
    selected ? worktreeKey : null,
    activePanelId,
  );
  const minimal = useWorkspaceLayoutModeStore(
    (state) => state.entries[worktreeKey]?.mode === 'minimal',
  );
  const inSidePanel = useActivityInSidePanel(worktreeKey);
  const cardOpen = useActivityCardStore((state) =>
    isActivityCardOpen(state, worktreeKey),
  );
  // A pop-out window shows Activity whatever the Side Panel shows.
  const sidePanelOpen = usePanelLayoutStore(
    (state) =>
      isActivityTabShown(state.layouts[worktreeKey]) ||
      isActivityInPopOut(state.layouts, worktreeKey),
  );
  const setCardShown = useActivityCardStore((state) => state.setCardShown);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  if (hostedChatTabId === null) return null;
  const open = inSidePanel ? sidePanelOpen : cardOpen;
  const toggle = (): void => {
    if (!inSidePanel) {
      setCardShown(!cardOpen);
    } else if (sidePanelOpen) {
      closeActivityTab(worktreeKey);
    } else {
      openActivityInSidePanel(worktreeKey);
    }
  };
  const menuItems: readonly TabContextMenuItem[] = [
    {
      key: 'chat',
      label: 'In chat',
      icon: <ChatIcon aria-hidden="true" />,
      role: 'menuitemradio',
      checked: !inSidePanel,
      sectionLabel: 'Show activity',
      testId: 'worktree-activity-placement-chat',
      onSelect: (): void => placeActivity(worktreeKey, 'chat'),
    },
    {
      key: 'side-panel',
      label: 'In side panel',
      icon: <SidebarHiddenRightWideIcon aria-hidden="true" />,
      role: 'menuitemradio',
      checked: inSidePanel,
      testId: 'worktree-activity-placement-side-panel',
      onSelect: (): void => placeActivity(worktreeKey, 'side-panel'),
    },
  ];
  return (
    // Centered on the 36px title row, like the tabs and `+`, which leaves 4px
    // above it; as the row's last control it keeps the same 4px from the
    // card's right edge, matching the first tab's 4px on the left. The 4px
    // before it is the row's gap between controls (after the `+`).
    <span
      className="pl-1 inline-flex self-center last:pr-1"
      // Only Minimal has a Side Panel to choose.
      onContextMenu={
        minimal
          ? (event): void => {
              // The menu portals out, but React still bubbles its events here.
              const { target } = event;
              if (
                !(target instanceof Node) ||
                !event.currentTarget.contains(target)
              ) {
                return;
              }
              event.preventDefault();
              // The context-menu key and Shift+F10 report no pointer
              // position; open under the button instead.
              const rect = event.currentTarget.getBoundingClientRect();
              const fromKeyboard = event.clientX === 0 && event.clientY === 0;
              setMenuAt(
                fromKeyboard
                  ? { x: rect.left, y: rect.bottom }
                  : { x: event.clientX, y: event.clientY },
              );
            }
          : undefined
      }
    >
      {/* While Activity shows the button keeps the hover look (subtle
          surface, primary ink), like the top bar's Side Panel toggle while
          its panel shows. */}
      <TitlebarIconButton
        holdHoverWhenExpanded
        // A tab row chrome control: the row's nested corner radius.
        surface="panelChrome"
        data-testid="worktree-activity-card-toggle"
        data-placement={inSidePanel ? 'side-panel' : 'chat'}
        icon={BulletListIcon}
        onClick={toggle}
        aria-expanded={open}
        aria-controls={
          open && !inSidePanel ? ACTIVITY_CARD_ELEMENT_ID : undefined
        }
        aria-label={open ? 'Hide activity' : 'Show activity'}
        title={open ? 'Hide activity' : 'Show activity'}
      />
      {menuAt !== null ? (
        <TabContextMenu
          x={menuAt.x}
          y={menuAt.y}
          focusOnOpen
          dataTestId="worktree-activity-placement-menu"
          onClose={(): void => setMenuAt(null)}
          items={menuItems}
        />
      ) : null}
    </span>
  );
}

/** The card's width (`w-68`), which the chat gives up when the card sits beside it. */
const ACTIVITY_CARD_WIDTH_PX = 272;
/** The chat's own side padding (the transcript's and composer's `px-4`). */
const CHAT_SIDE_PADDING_PX = 16;

/**
 * Where the card goes. `beside` lays it flat in the chat's right margin,
 * clear of the chat's centered column. `over` floats it, elevated, over the
 * chat's right side when the margin is too narrow for it.
 */
type ActivityCardPlacement = 'beside' | 'over';

interface ActivityCardFit {
  readonly placement: ActivityCardPlacement;
  /**
   * How much width the chat gives up on its right, under the card. Zero
   * while the margin beside the centered column fits the card, so the column
   * and composer stay where they are; as the margin narrows, just enough to
   * keep the column clear of the card; the card's whole width for a
   * full-width chat, which has no margin.
   */
  readonly chatInsetPx: number;
}

interface ActivityCardProps {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly placement: ActivityCardPlacement;
}

/**
 * The Activity card itself: the shared ActivityPanel in its `card` layout, so
 * it shows the same sections, counts, and actions as the rail.
 *
 * It is pinned to the chat's right edge, as tall as its rows; only the card
 * takes pointer input, so the chat below a short card stays usable. `beside`,
 * it has no fill or shadow and reads as part of the chat surface it sits in.
 * `over`, it sits on the shared menu surface with the floating shadow. Its
 * right edge sits 4px in, lined up with the right edge of the top bar's •••
 * button above it.
 *
 * Both places share one geometry: the same 4px right inset and 8px top inset
 * around the card, and the same 4px padding inside it (`p-1` here, the menu
 * surface's own `p-1` there). So the rows stay put when the card switches
 * between the two as the window resizes.
 */
const ActivityCard = memo(function ActivityCard({
  projectId,
  worktreeId,
  placement,
}: ActivityCardProps): JSX.Element {
  const selection = useMemo(
    () => ({ projectId, worktreeId }),
    [projectId, worktreeId],
  );
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  // Only Minimal has a Side Panel to move Activity into.
  const minimal = useWorkspaceLayoutModeStore(
    (state) => state.entries[worktreeKey]?.mode === 'minimal',
  );
  const content = (
    <OverlayScrollArea className="pointer-events-auto min-h-0 min-w-0 flex-1">
      <SharedActivityPanelAdapter
        key={`${projectId}/${worktreeId}`}
        worktreeSelection={selection}
        layout="card"
        // A row opens its section as a Side Panel tab, so the card stays a
        // short list.
        onOpenCardSection={(sectionId): boolean =>
          openActivitySectionInSidePanel(worktreeKey, sectionId)
        }
        {...(minimal
          ? {
              onMoveCardToSidePanel: (): void =>
                placeActivity(worktreeKey, 'side-panel'),
            }
          : {})}
      />
    </OverlayScrollArea>
  );
  // One element tree for both placements, so switching only restyles it: a
  // different root element would remount the Activity panel and reload its
  // sections (the MCP server count flickered back from zero). The floating
  // surface is a layer behind the rows, drawn only when the card floats.
  const over = placement === 'over';
  return (
    <div
      className="pointer-events-none absolute inset-y-0 right-0 z-40 flex w-68 flex-col py-2 pr-1"
      data-testid="activity-card-slot"
      data-placement={placement}
    >
      <section
        id={ACTIVITY_CARD_ELEMENT_ID}
        aria-label="Activity"
        data-testid="activity-card"
        data-style={over ? 'elevated' : 'flat'}
        // Flat, the card has no surface, and the chat's scrollbar runs under
        // its 4px edge padding: only the rows (8px in, clear of the thumb)
        // take the pointer, so the thumb stays draggable beside the card.
        className={`${over ? 'pointer-events-auto' : 'pointer-events-none'} relative flex min-h-0 flex-col`}
      >
        {over ? (
          <MenuSurface
            role="presentation"
            aria-hidden="true"
            data-testid="activity-card-surface"
            className="absolute inset-0"
          />
        ) : null}
        {/* 4px in, as the menu surface pads its rows. */}
        <div className="relative flex min-h-0 flex-col p-1">{content}</div>
      </section>
    </div>
  );
});

/** Laid out as if the card fits beside, until the chat measures. */
const UNMEASURED_CARD_FIT: ActivityCardFit = {
  placement: 'beside',
  chatInsetPx: 0,
};

/**
 * Where the card fits, given the layout's width and the chat's widest column
 * (the composer shell, `--chat-composer-shell-width`). A probe as wide as that
 * variable measures it, so it follows the Chat width setting. At full width
 * (the variables are `100%`) the chat has no column to keep centered, so the
 * card always takes its own width beside it; that is read from the variable
 * itself, since a narrow layout also makes the probe as wide as the layout.
 */
function useActivityCardFit(
  layoutRef: RefObject<HTMLDivElement | null>,
  probeRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
): ActivityCardFit | null {
  // `null` until measured: no fit is reported before the first measure.
  const [fit, setFit] = useState<ActivityCardFit | null>(null);
  useLayoutEffect(() => {
    const layout = layoutRef.current;
    const probe = probeRef.current;
    if (!enabled || !layout || !probe) return undefined;
    const measure = (): void => {
      const fullWidth = getComputedStyle(probe)
        .getPropertyValue('--chat-composer-shell-width')
        .trim()
        .endsWith('%');
      const available = layout.getBoundingClientRect().width;
      const chatMax = probe.getBoundingClientRect().width;
      const next = activityCardFit(available, chatMax, fullWidth);
      setFit((current) =>
        current !== null &&
        current.placement === next.placement &&
        current.chatInsetPx === next.chatInsetPx
          ? current
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    observer.observe(probe);
    return (): void => observer.disconnect();
  }, [enabled, layoutRef, probeRef]);
  return fit;
}

function activityCardFit(
  available: number,
  chatMax: number,
  fullWidth: boolean,
): ActivityCardFit {
  if (fullWidth || available - ACTIVITY_CARD_WIDTH_PX < chatMax) {
    return fullWidth
      ? { placement: 'beside', chatInsetPx: ACTIVITY_CARD_WIDTH_PX }
      : { placement: 'over', chatInsetPx: 0 };
  }
  // The centered column leaves this much on each side. The card needs its
  // width plus the chat's own side padding, so the column keeps the gap from
  // the card it has from the chat's edge.
  const margin = (available - chatMax) / 2;
  const needed = ACTIVITY_CARD_WIDTH_PX + CHAT_SIDE_PADDING_PX;
  // Narrowing the chat by twice the shortfall moves its column left by the
  // shortfall, which is just enough to clear the card.
  const chatInsetPx = Math.min(
    ACTIVITY_CARD_WIDTH_PX,
    Math.max(0, Math.ceil(2 * (needed - margin))),
  );
  return { placement: 'beside', chatInsetPx };
}

/**
 * Lays a chat panel out with the Activity card. The card lives inside the
 * chat surface, not in a column of its own: in the margin beside the chat's
 * centered column, which stays where it is while the margin fits the card,
 * or over the chat's right side when the margin is too narrow. It shows and
 * hides at once, with no motion.
 *
 * Only the chat that hosts the card ({@link activityCardHost}: the last
 * focused chat, else the main chat group's) shows it, so there is one card
 * at a time: a split layout or a group of many chats never runs a copy per
 * chat. The wrapper is always present, so showing or hiding the card, or
 * moving it to another chat, never remounts the chat.
 */
export function ActivityCardChatLayout({
  panelId,
  chatTabId,
  active,
  visible: panelVisible,
  children,
}: {
  readonly panelId: string;
  /** The chat this panel shows; a panel without one never hosts the card. */
  readonly chatTabId: string | undefined;
  /** Whether this panel is the active tab of the focused group. */
  readonly active: boolean;
  /** Whether this chat's tab is the one shown in its group. */
  readonly visible: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const selectedWorktree = useChatStore(activeChatSelection);
  const worktreeKey = selectedWorktree
    ? makeWorktreePanelKey(
        selectedWorktree.projectId,
        selectedWorktree.worktreeId,
      )
    : null;
  const setFocusedChatPanel = useActivityCardStore(
    (state) => state.setFocusedChatPanel,
  );
  // The card follows the focused chat; the store only records chats, so it
  // stays with the last one while focus sits on another kind of panel. Only
  // a chat in the selected worktree's own layout records itself: a pop-out
  // window's chat stays active there across worktree switches.
  const layoutKey = usePanelPlacement()?.layoutKey ?? null;
  useEffect(() => {
    if (
      active &&
      worktreeKey !== null &&
      layoutKey === worktreeKey &&
      chatTabId !== undefined
    ) {
      setFocusedChatPanel(worktreeKey, panelId);
    }
  }, [active, chatTabId, layoutKey, panelId, setFocusedChatPanel, worktreeKey]);
  const focusedPanelId = useActivityCardStore((state) =>
    worktreeKey === null ? undefined : state.focusedChatPanels[worktreeKey],
  );
  // A string, not the layout, so other layout changes don't re-render chats.
  const hostPanelId = usePanelLayoutStore((state) =>
    worktreeKey === null
      ? null
      : (activityCardHost(state.layouts[worktreeKey], focusedPanelId)
          ?.panelId ?? null),
  );
  const open = useActivityCardStore((state) =>
    isActivityCardOpen(state, worktreeKey),
  );
  // With Activity in the Side Panel, no chat hosts the card, so it is not
  // rendered ahead of time either.
  const inSidePanel = useActivityInSidePanel(worktreeKey);
  const hostsCard =
    !inSidePanel &&
    chatTabId !== undefined &&
    panelVisible &&
    hostPanelId === panelId &&
    selectedWorktree !== null;
  const visible = open && hostsCard;
  // Rendering the Activity panel is the expensive part of showing the card,
  // and doing it on the click stalled it. So the card is rendered ahead of
  // time, once the browser is idle, and stays rendered after it closes;
  // showing it then only reveals it. It hides with `display: none`, not
  // React's `<Activity>`: its sections keep their subscriptions and effects
  // while hidden, so they miss no updates (a summary finishing) and resume
  // as they were.
  const [rendered, setRendered] = useState(visible);
  useEffect(() => {
    if (visible) setRendered(true);
  }, [visible]);
  useEffect(() => {
    if (rendered || !hostsCard) return undefined;
    if (typeof window.requestIdleCallback === 'function') {
      const idle = window.requestIdleCallback(() => setRendered(true), {
        timeout: 2000,
      });
      return (): void => window.cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(() => setRendered(true), 200);
    return (): void => window.clearTimeout(timer);
  }, [rendered, hostsCard]);
  const layoutRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<HTMLDivElement>(null);
  const fit = useActivityCardFit(layoutRef, probeRef, hostsCard);
  const { placement, chatInsetPx } = fit ?? UNMEASURED_CARD_FIT;
  // Before the person shows or hides the card, it shows only where it fits
  // in the margin without moving the chat, never floating over it.
  const setCardFitsBeside = useActivityCardStore(
    (state) => state.setCardFitsBeside,
  );
  // Before paint, so a narrow window never flashes the card.
  useLayoutEffect(() => {
    if (hostsCard && fit !== null) {
      setCardFitsBeside(fit.placement === 'beside' && fit.chatInsetPx === 0);
    }
  }, [fit, hostsCard, setCardFitsBeside]);
  // While the card shows, the chat gives up only the width it must. Its
  // scroll area (and so its scrollbar) still reaches the pane's right edge,
  // past that inset: the card's rows sit 8px in, clear of the resting thumb.
  const chatInset = visible ? chatInsetPx : 0;
  const chatStyle: CSSProperties & Record<'--chat-scrollbar-inset', string> = {
    paddingRight: chatInset,
    '--chat-scrollbar-inset': `${-chatInset}px`,
  };
  return (
    <div
      ref={layoutRef}
      className="relative flex min-h-0 min-w-0 flex-1"
      data-testid="chat-activity-card-layout"
    >
      <div
        key="probe"
        ref={probeRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 h-0 w-[var(--chat-composer-shell-width)]"
      />
      <div
        key="chat"
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        style={chatStyle}
      >
        {children}
      </div>
      {(rendered || visible) && hostsCard && selectedWorktree ? (
        <div
          data-testid="activity-card-host"
          className={visible ? 'contents' : 'hidden'}
        >
          <ActivityCard
            projectId={selectedWorktree.projectId}
            worktreeId={selectedWorktree.worktreeId}
            placement={placement}
          />
        </div>
      ) : null}
    </div>
  );
}
