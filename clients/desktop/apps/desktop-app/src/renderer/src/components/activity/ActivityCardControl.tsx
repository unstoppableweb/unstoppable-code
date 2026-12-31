import {
  createContext,
  memo,
  useCallback,
  useContext,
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
import { createPortal } from 'react-dom';
import { AppErrorBoundary } from '@canopy/ui-app';
import {
  PanelHostContext,
  type PanelHostState,
  PanelWorktreeContext,
} from '@canopy/ui-app/panel-contexts';
import { panelErrorBoundaryHost } from '@/lib/desktop-error-boundary-host';
import {
  MenuSurface,
  OverlayScrollArea,
  TitlebarIconButton,
} from '@canopy/ui-shared';
import { BulletListIcon } from '@canopy/ui-shared/icons/AppIcons';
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
import { usePanelPlacement } from '@/lib/panels/panel-placement-context';
import { SharedActivityPanelAdapter } from './SharedActivityPanelAdapter';

function useHostedChatTabId(
  worktreeKey: string | null,
  activePanelId?: string | null,
): string | null {
  const focusedPanelId = useActivityCardStore((state) =>
    worktreeKey === null ? undefined : state.focusedChatPanels[worktreeKey],
  );
  return usePanelLayoutStore((state) => {
    if (worktreeKey === null) return null;
    const host = activityCardHost(state.layouts[worktreeKey], focusedPanelId);
    return host !== null &&
      (activePanelId === undefined || host.panelId === activePanelId)
      ? host.chatTabId
      : null;
  });
}

export function ActivityCardToggle({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  const selected = useChatStore((state) => {
    const shown = activeChatSelection(state);
    return shown?.projectId === projectId && shown.worktreeId === worktreeId;
  });
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const hostedChatTabId = useHostedChatTabId(selected ? worktreeKey : null);
  const open = useActivityCardStore((state) =>
    isActivityCardOpen(state, worktreeKey),
  );
  const setCardShown = useActivityCardStore((state) => state.setCardShown);
  if (hostedChatTabId === null) {
    return null;
  }
  return (
    <span className="inline-flex pr-1">
      <TitlebarIconButton
        data-testid="worktree-activity-card-toggle"
        icon={BulletListIcon}
        onClick={(): void => setCardShown(!open)}
        aria-expanded={open}
        aria-controls={open ? ACTIVITY_CARD_ELEMENT_ID : undefined}
        aria-label={open ? 'Hide activity' : 'Show activity'}
        title={open ? 'Hide activity' : 'Show activity'}
      />
    </span>
  );
}

const ACTIVITY_CARD_WIDTH_PX = 272;
const CHAT_SIDE_PADDING_PX = 16;

type ActivityCardPlacement = 'beside' | 'over';

interface ActivityCardFit {
  readonly placement: ActivityCardPlacement;
  readonly chatInsetPx: number;
}

type AttachCard = (slot: HTMLDivElement | null) => void;

const ActivityCardSlot = createContext<AttachCard | null>(null);

export function ActivityCardRoot({
  children,
  ...props
}: ActivityCardContentProps & { readonly children: ReactNode }): JSX.Element {
  const [container] = useState(() => {
    const node = document.createElement('div');
    node.className = 'contents';
    return node;
  });
  const [mounted, setMounted] = useState(false);
  const attach = useCallback(
    (slot: HTMLDivElement | null) => {
      if (slot) slot.appendChild(container);
      else container.remove();
      setMounted(slot !== null);
    },
    [container],
  );

  return (
    <ActivityCardSlot.Provider value={attach}>
      {children}
      {mounted && createPortal(<ActivityCardContent {...props} />, container)}
    </ActivityCardSlot.Provider>
  );
}

interface ActivityCardContentProps {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly hostState: PanelHostState;
}

const ActivityCardContent = memo(function ActivityCardContent({
  projectId,
  worktreeId,
  hostState,
}: ActivityCardContentProps): JSX.Element {
  const selection = useMemo(
    () => ({ projectId, worktreeId }),
    [projectId, worktreeId],
  );
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  return (
    <PanelHostContext.Provider value={hostState}>
      <PanelWorktreeContext.Provider value={selection}>
        <AppErrorBoundary
          layout="inline"
          message="Couldn't show this panel."
          host={panelErrorBoundaryHost}
          context={{ panelKind: 'activity-card' }}
          resetKey={worktreeKey}
        >
          <OverlayScrollArea className="pointer-events-auto min-h-0 min-w-0 flex-1">
            <SharedActivityPanelAdapter
              key={worktreeKey}
              worktreeSelection={selection}
              layout="card"
            />
          </OverlayScrollArea>
        </AppErrorBoundary>
      </PanelWorktreeContext.Provider>
    </PanelHostContext.Provider>
  );
});

const ActivityCard = memo(function ActivityCard({
  placement,
}: {
  readonly placement: ActivityCardPlacement;
}): JSX.Element {
  const attach = useContext(ActivityCardSlot);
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
        <div ref={attach} className="relative flex min-h-0 flex-col p-1" />
      </section>
    </div>
  );
});

const UNMEASURED_CARD_FIT: ActivityCardFit = {
  placement: 'beside',
  chatInsetPx: 0,
};

function useActivityCardFit(
  layoutRef: RefObject<HTMLDivElement | null>,
  probeRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
): ActivityCardFit | null {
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
  const margin = (available - chatMax) / 2;
  const needed = ACTIVITY_CARD_WIDTH_PX + CHAT_SIDE_PADDING_PX;
  const chatInsetPx = Math.min(
    ACTIVITY_CARD_WIDTH_PX,
    Math.max(0, Math.ceil(2 * (needed - margin))),
  );
  return { placement: 'beside', chatInsetPx };
}

export function ActivityCardChatLayout({
  panelId,
  chatTabId,
  active,
  visible: panelVisible,
  children,
}: {
  readonly panelId: string;
  readonly chatTabId: string | undefined;
  readonly active: boolean;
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
  const hostPanelId = usePanelLayoutStore((state) =>
    worktreeKey === null
      ? null
      : (activityCardHost(state.layouts[worktreeKey], focusedPanelId)
          ?.panelId ?? null),
  );
  const open = useActivityCardStore((state) =>
    isActivityCardOpen(state, worktreeKey),
  );
  const hostsCard =
    chatTabId !== undefined &&
    panelVisible &&
    hostPanelId === panelId &&
    selectedWorktree !== null;
  const visible = open && hostsCard;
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
  const setCardFitsBeside = useActivityCardStore(
    (state) => state.setCardFitsBeside,
  );
  useLayoutEffect(() => {
    if (hostsCard && fit !== null) {
      setCardFitsBeside(fit.placement === 'beside' && fit.chatInsetPx === 0);
    }
  }, [fit, hostsCard, setCardFitsBeside]);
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
          <ActivityCard placement={placement} />
        </div>
      ) : null}
    </div>
  );
}
