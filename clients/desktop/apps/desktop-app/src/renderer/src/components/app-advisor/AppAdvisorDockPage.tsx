/**
 * The Orchestrator as a page in the main window, in the same layout as a
 * worktree chat. The main sidebar stays, and the main process places the
 * Orchestrator's own page in the dock slot (its WebContentsView,
 * docked; see main/app-advisor/advisor-host.ts). The page owns the chats,
 * tab strip and workspace controls.
 *
 * The slot reports its rectangle on every layout change. A native view
 * paints over this page, so while a menu, dialog or palette of this window
 * covers the slot, the slot asks for a still frame of the Orchestrator page,
 * shows it, and hides the live page until the overlay closes.
 */
import { createPortal } from 'react-dom';
import { useSidebarStore } from '@/stores/sidebarStore';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { AppAdvisorDockRect } from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  findActiveCustomBot,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { BotOpeningRegion } from '@canopy/ui-app/bots';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { TitlebarIconButton } from '@canopy/ui-shared/components';
import { SearchIcon, ShareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { liftsOverNativePages } from '@/components/overlay-layer/overlayLayerLift';
import {
  ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE,
  findBrowserNativeViewOverlays,
  publishNativePageAreaState,
  subscribeBrowserOverlayTopology,
} from '@/lib/browserNativeOverlay';
import { botHistorySearchProjectId } from '@/lib/bots/bot-history';
import {
  usePrimaryPresentationBot,
  useShownCustomBot,
} from '@/components/bots/useBotWorkspace';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotOpeningStore } from '@/stores/botOpeningStore';
import { useBotShareDialogStore } from '@/stores/botShareDialogStore';
import {
  closeBotWorkPanel,
  openBotWorkPanel,
  takeBotWorkPanelRequest,
  useBotWorkPanelStore,
} from '@/stores/botWorkPanelStore';
import {
  DesktopBotWorkPanel,
  noteBotWorkPanelOpenedFromHeader,
  useDesktopBotWorkEnabled,
} from '@/components/bots/DesktopBotWork';
import {
  BotWorkTrigger,
  botWorkNeedsYou,
  useBotWorkRecord,
} from '@canopy/ui-app/bots/work';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useNavigationStore } from '@/stores/navigationStore';

function sameRect(
  a: AppAdvisorDockRect | null,
  b: AppAdvisorDockRect | null,
): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.x === b.x &&
      a.y === b.y &&
      a.width === b.width &&
      a.height === b.height)
  );
}

/**
 * The Bot the page shows, for its Work panel: the shown custom Bot, or the
 * Orchestrator while it has a Primary chat, which it does only with Bots on
 * (BOTS-20). Null otherwise.
 */
function usePageBot(): BotRecord | null {
  const customBot = useShownCustomBot();
  const orchestrator = usePrimaryPresentationBot(APP_ADVISOR_PROJECT_ID);
  return customBot ?? orchestrator;
}

/**
 * The Work action stays with the selected Bot in the main window.
 */
function BotWorkHeaderTrigger({
  botId,
  panelId,
  children,
}: {
  botId: string | null;
  panelId: string;
  children: ReactNode;
}): JSX.Element | null {
  const enabled = useDesktopBotWorkEnabled();
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const open = useBotWorkPanelStore((s) => s.open);
  const { state } = useBotWorkRecord(
    enabled && botId !== null ? bots : undefined,
    botId ?? '',
  );
  if (!enabled || botId === null || bots?.botWork === undefined) return null;
  return (
    <span className="electron-no-drag flex min-w-0 items-center">
      <BotWorkTrigger
        open={open}
        needsYou={state.status === 'ready' && botWorkNeedsYou(state.items)}
        onToggle={(): void => {
          if (open) closeBotWorkPanel();
          else {
            openBotWorkPanel();
            noteBotWorkPanelOpenedFromHeader(botId);
          }
        }}
        panelId={panelId}
        testId="app-advisor-dock-work"
      >
        {children}
      </BotWorkTrigger>
    </span>
  );
}

function BotPageActions({
  bot,
  panelId,
}: {
  bot: BotRecord | null;
  panelId: string;
}): JSX.Element {
  const customBot = useShownCustomBot();
  const openCommandPalette = useNavigationStore((s) => s.openCommandPalette);
  const historyProjectId = botHistorySearchProjectId(
    customBot ? projectIdForBotId(customBot.botId) : APP_ADVISOR_PROJECT_ID,
    useLabsExperimentEnabled(BOTS_EXPERIMENT_ID),
  );
  return (
    <div className="electron-no-drag flex min-w-0 flex-wrap items-center gap-1">
      <BotWorkHeaderTrigger botId={bot?.botId ?? null} panelId={panelId}>
        Work
      </BotWorkHeaderTrigger>
      {historyProjectId !== null && (
        <TitlebarIconButton
          icon={SearchIcon}
          aria-label="Search history"
          data-testid="app-advisor-dock-search-history"
          onClick={() => openCommandPalette('', { historyProjectId })}
        />
      )}
      {customBot !== null && (
        <TitlebarIconButton
          icon={ShareIcon}
          aria-label="Share Bot"
          data-testid="app-advisor-dock-share"
          onClick={(): void => {
            useBotShareDialogStore.getState().open(customBot.botId);
          }}
        />
      )}
    </div>
  );
}

/**
 * The Bot whose chat a Bot row's click is opening (CAN-8917), with its name
 * when the Bots list has it; null when no Bot is opening.
 */
function useOpeningBot(): { readonly name: string | null } | null {
  const openingBotId = useBotOpeningStore((s) => s.openingBotId);
  const snapshot = useSharedBotsSnapshot();
  const orchestratorName = useOrchestratorName();
  if (openingBotId === null) return null;
  if (openingBotId === APP_ADVISOR_BOT_ID) return { name: orchestratorName };
  return { name: findActiveCustomBot(snapshot, openingBotId)?.name ?? null };
}

/** Where the Orchestrator's page goes, kept in step with this element. */
function AppAdvisorDockSlot(): JSX.Element {
  const openingBot = useOpeningBot();
  const slotRef = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const reported = useRef<{
    rect: AppAdvisorDockRect | null;
    visible: boolean;
  }>({ rect: null, visible: true });

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (slot === null) return undefined;
    let disposed = false;
    // Requests go out in order: a covered-then-uncovered pair must not land
    // reversed.
    let queue: Promise<void> = Promise.resolve();
    // Only the newest request publishes the page's state: a hide that
    // resolves after a later show was queued must not mark the live page
    // frozen, or the mirror stops drawing menus over it.
    let latest = 0;

    const send = (
      rect: AppAdvisorDockRect | null,
      visible: boolean,
      captureFrame: boolean,
    ): void => {
      latest += 1;
      const request = latest;
      queue = queue.then(async (): Promise<void> => {
        // A request queued by a page that has since closed does nothing: its
        // late visibility would overwrite the reopened page's.
        if (disposed) return;
        // The live page is never frozen, whatever an earlier hide published.
        if (visible) publishNativePageAreaState(slot, 'frozen', false);
        if (captureFrame) {
          // The still frame first, while the page still shows, then hide it
          // once the frame stands in, so nothing flashes.
          const result = await window.api.appAdvisor
            .setDock({ rect, visible: true, captureFrame: true })
            .catch((error: unknown) => {
              reportClientAppError(error);
              return null;
            });
          if (disposed) return;
          setFrame(result?.frame ?? null);
        }
        const applied = await window.api.appAdvisor
          .setDock({ rect, visible })
          .then(
            () => true,
            (error: unknown) => {
              reportClientAppError(error);
              return false;
            },
          );
        // The page is hidden behind its still frame now, unless a later
        // request is queued: the mirror stops drawing over it, and the
        // overlays show as themselves.
        if (applied && !visible && !disposed && request === latest) {
          publishNativePageAreaState(slot, 'frozen', true);
        }
        if (visible && !disposed) {
          // The live page is back over the frame; drop it a frame later,
          // unless a newer hide has captured a frame of its own by then.
          requestAnimationFrame(() => {
            if (!disposed && request === latest) setFrame(null);
          });
        }
      });
    };

    const update = (): void => {
      const box = slot.getBoundingClientRect();
      const rect: AppAdvisorDockRect = {
        x: box.left,
        y: box.top,
        width: box.width,
        height: box.height,
      };
      // A slot with no box is hidden: an open live share hides the pages
      // it covers, this one included (CAN-10474).
      const hasBox = box.width > 0 && box.height > 0;
      // A toast is drawn here for a frame before its layer lifts it over
      // the page; hiding the page for it would take the composer's keyboard
      // focus, so only overlays that stay here cover it.
      const visible =
        hasBox &&
        !findBrowserNativeViewOverlays(document, {
          left: box.left,
          top: box.top,
          right: box.right,
          bottom: box.bottom,
          width: box.width,
          height: box.height,
        }).some((overlay) => !liftsOverNativePages(overlay));
      // Published at once, as a Browser page does: until the page is hidden
      // behind its still frame, the above-browser mirror draws the covering
      // overlay (a sidebar menu reaching over the page) over the live page.
      publishNativePageAreaState(slot, 'covered', !visible);
      if (visible) publishNativePageAreaState(slot, 'frozen', false);
      const previous = reported.current;
      if (sameRect(previous.rect, rect) && previous.visible === visible) {
        return;
      }
      reported.current = { rect, visible };
      // No still frame for a slot with no box: nothing shows it.
      send(rect, visible, previous.visible && !visible && hasBox);
    };

    update();
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(slot);
    window.addEventListener('resize', update);
    // While an overlay hides the page, any reflow can uncover it again.
    const unsubscribeOverlays = subscribeBrowserOverlayTopology(update, {
      everyChange: () => !reported.current.visible,
    });
    return (): void => {
      disposed = true;
      resizeObserver.disconnect();
      window.removeEventListener('resize', update);
      unsubscribeOverlays();
      reported.current = { rect: null, visible: true };
      void window.api.appAdvisor
        .setDock({ rect: null, visible: false })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    };
  }, []);

  return (
    <div
      ref={slotRef}
      className="relative min-h-0 min-w-0 flex-1"
      data-testid="app-advisor-dock-slot"
      // The Orchestrator's native view paints over this slot: tooltips of
      // this window, and menus while the page's still frame is captured, are
      // drawn above it, not cut off at its edge.
      {...{ [ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE]: 'true' }}
    >
      {/* Under the native view: it shows until the Bot's page paints over
          it, and ends once that page reports ready. */}
      {openingBot !== null && (
        <div className="pointer-events-none absolute inset-0">
          <BotOpeningRegion
            botName={openingBot.name}
            testId="app-advisor-dock-opening"
          />
        </div>
      )}
      {frame !== null && (
        <img
          src={frame}
          alt=""
          aria-hidden="true"
          // A picture of the Orchestrator page, chats and files included:
          // its pixels never reach session replay.
          className={`${POSTHOG_REPLAY_BLOCK_CLASS} pointer-events-none absolute inset-0 size-full select-none`}
          data-testid="app-advisor-dock-frame"
        />
      )}
    </div>
  );
}

/**
 * The shown Bot's Work panel beside its page: a side panel when the page is
 * wide, above the page when it is narrow.
 */
function BotWorkAside({
  id,
  bot,
}: {
  id: string;
  bot: BotRecord | null;
}): JSX.Element | null {
  const open = useBotWorkPanelStore((s) => s.open);
  const enabled = useDesktopBotWorkEnabled();
  if (bot === null || !open || !enabled) return null;
  return (
    <div
      id={id}
      className="flex h-1/2 min-h-0 w-full shrink-0 flex-col @3xl:order-last @3xl:h-auto @3xl:w-80"
      data-testid="bot-work-aside"
    >
      <DesktopBotWorkPanel botId={bot.botId} />
    </div>
  );
}

export function AppAdvisorDockPage(): JSX.Element {
  const workPanelId = useId();
  const bot = usePageBot();
  // The Work panel belongs to the Bot it opened on and to this page: it
  // closes when the page shows another Bot or none, and when the page closes.
  const botId = bot?.botId ?? null;
  useEffect(() => {
    closeBotWorkPanel();
  }, [botId]);
  useEffect(
    () => (): void => {
      closeBotWorkPanel();
    },
    [],
  );
  // Open on a tracking line or the check-in card asked for this Bot's Work
  // panel (after the reset above, so a Bot change doesn't close it again),
  // or for another Bot's: the page moves to that Bot first, once.
  const workRequest = useBotWorkPanelStore((s) => s.request);
  const movedForRequest = useRef<number | null>(null);
  useEffect(() => {
    if (botId === null || workRequest === null) return;
    if (takeBotWorkPanelRequest(botId)) return;
    if (
      workRequest.botId !== botId &&
      movedForRequest.current !== workRequest.requestedAt
    ) {
      movedForRequest.current = workRequest.requestedAt;
      useAppAdvisorStore
        .getState()
        .openBot(workRequest.botId, { docked: true });
    }
  }, [botId, workRequest]);
  // Main-window actions stay in the sidebar. The docked renderer owns
  // the tab strip and Activity, including the archive and settings actions.
  const sidebarHidden = useSidebarStore((state) => state.hidden);
  const navHost = useAppAdvisorStore((state) => state.dockActionsHost);
  const navigation = <BotPageActions bot={bot} panelId={workPanelId} />;
  return (
    <section
      className="flex h-full flex-col"
      data-worktree-grid=""
      data-testid="app-advisor-dock-page"
    >
      {sidebarHidden ? (
        <div className="electron-drag flex min-h-10.75 shrink-0 items-center">
          <CollapsedTitlebarToggle />
          {navigation}
        </div>
      ) : navHost && navigation ? (
        createPortal(navigation, navHost)
      ) : null}
      <div className="@container flex min-h-0 flex-1 flex-col">
        {/* A container query styles what is inside the container, never the
            container itself, so the layout is one level in. The panel comes
            first, so its place in the reading order matches
            where it shows when narrow (above the page); wide, it moves to
            the page's end. */}
        <div className="flex min-h-0 flex-1 flex-col @3xl:flex-row">
          <BotWorkAside id={workPanelId} bot={bot} />
          <AppAdvisorDockSlot />
        </div>
      </div>
    </section>
  );
}
