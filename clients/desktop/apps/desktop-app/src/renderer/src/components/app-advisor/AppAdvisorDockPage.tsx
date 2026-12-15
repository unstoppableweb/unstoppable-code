/**
 * The Orchestrator as a page in the main window, in the same layout as a
 * cowork chat: the main sidebar stays, this page draws the cowork top bar
 * (`CoworkTopBar` in its custom-slot mode), and below it a slot where the
 * main process places the Orchestrator's own page (its `WebContentsView`,
 * docked; see `main/app-advisor/advisor-host.ts`). That page keeps the
 * single writer for Orchestrator chats and draws the panel grid: tabs, Side
 * Panel and composer.
 *
 * The slot reports its rectangle on every layout change. A native view
 * paints over this page, so while a menu, dialog or palette of this window
 * covers the slot, the slot asks for a still frame of the Orchestrator page,
 * shows it, and hides the live page until the overlay closes.
 */
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  POSTHOG_REPLAY_BLOCK_CLASS,
  POSTHOG_REPLAY_MASK_CLASS,
} from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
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
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import {
  OrchestratorName,
  useOrchestratorName,
} from '@canopy/ui-app/orchestrator/OrchestratorName';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BotGlyph,
  Heading,
  TitlebarIconButton,
} from '@canopy/ui-shared/components';
import {
  AppAdvisorIcon,
  ArchiveBoxIcon,
  SearchIcon,
  SettingsIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { CoworkTopBar } from '@/components/panels/CoworkTopBar';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { OpenDropdown } from '@/components/worktree/OpenDropdown';
import { APP_ADVISOR_DOCK_EDGE_ROOM_PX } from '@/lib/appAdvisorDockEdgeRoom';
import {
  ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE,
  hasBrowserNativeViewOverlay,
  publishNativePageAreaState,
  subscribeBrowserOverlayTopology,
} from '@/lib/browserNativeOverlay';
import { botHistorySearchProjectId } from '@/lib/bots/bot-history';
import { useShownCustomBot } from '@/components/bots/useBotWorkspace';
import { DesktopBotModeControl } from '@/components/bots/DesktopBotModeControl';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotOpeningStore } from '@/stores/botOpeningStore';
import { useBotShareDialogStore } from '@/stores/botShareDialogStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

/** The Orchestrator's active Work Entry, as its page last reported it. */
function useActiveWorkEntryId(): string | null {
  return useCurrentUiStateStore((s) => {
    const slice = s.slices['appAdvisor.window'];
    if (typeof slice !== 'object' || slice === null || Array.isArray(slice)) {
      return null;
    }
    const id = slice.activeWorkEntryId;
    return typeof id === 'string' ? id : null;
  });
}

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
 * The custom Bot the top bar names: the opening Bot while one opens (null for
 * the Orchestrator), else the shown one. An opening Bot the Bots list does
 * not have yet keeps the shown Bot's title.
 */
function useOpeningTitleBot(shown: BotRecord | null): BotRecord | null {
  const openingBotId = useBotOpeningStore((s) => s.openingBotId);
  const snapshot = useSharedBotsSnapshot();
  if (openingBotId === null) return shown;
  if (openingBotId === APP_ADVISOR_BOT_ID) return null;
  return findActiveCustomBot(snapshot, openingBotId) ?? shown;
}

function AppAdvisorDockTopBar(): JSX.Element {
  const openDocked = useAppAdvisorStore((s) => s.openDocked);
  const activeWorkEntryId = useActiveWorkEntryId();
  const openCommandPalette = useNavigationStore((s) => s.openCommandPalette);
  // A custom Bot shows its own glyph and name, and its controls act on its
  // own project (BOTS-09, 02-product-and-ux.md › Bot workspace).
  const customBot = useShownCustomBot();
  // While a Bot row's click opens a Bot, the title names that Bot rather
  // than the one shown before it (CAN-8917); the controls act on the shown
  // Bot until the opening one shows.
  const titleBot = useOpeningTitleBot(customBot);
  const orchestratorName = useOrchestratorName();
  const shownProjectId =
    customBot === null
      ? APP_ADVISOR_PROJECT_ID
      : projectIdForBotId(customBot.botId);
  // The Orchestrator is the default Bot: with Bots on, Search history reads
  // its own chats (CAN-7402).
  const historyProjectId = botHistorySearchProjectId(
    shownProjectId,
    useLabsExperimentEnabled(BOTS_EXPERIMENT_ID),
  );
  return (
    <CoworkTopBar
      workspaceId={shownProjectId}
      readOnlyContent={{
        leadingAccessory: <CollapsedTitlebarToggle />,
        statusContent: (
          <div
            className="flex min-w-0 items-center gap-2 pl-1"
            data-testid="app-advisor-dock-title"
          >
            {titleBot === null ? (
              <>
                <OrchestratorGlyph
                  size="xs"
                  fallback={
                    <AppAdvisorIcon
                      size={16}
                      aria-hidden="true"
                      className="shrink-0 fg-secondary"
                    />
                  }
                />
                <Heading level={1} variant="title" truncate className="min-w-0">
                  <OrchestratorName />
                </Heading>
                <DesktopBotModeControl
                  botId={APP_ADVISOR_BOT_ID}
                  botName={orchestratorName}
                />
              </>
            ) : (
              <>
                <BotGlyph value={titleBot.glyph} size="xs" />
                <Heading level={1} variant="title" truncate className="min-w-0">
                  <span className={POSTHOG_REPLAY_MASK_CLASS}>
                    {titleBot.name}
                  </span>
                </Heading>
                <DesktopBotModeControl
                  botId={titleBot.botId}
                  botName={titleBot.name}
                />
              </>
            )}
          </div>
        ),
        trailingAccessory: (
          <div className="electron-drag flex shrink-0 items-center gap-1 pr-2.25">
            <div className="electron-no-drag flex items-center gap-1">
              {historyProjectId !== null && (
                <TitlebarIconButton
                  icon={SearchIcon}
                  aria-label="Search history"
                  data-testid="app-advisor-dock-search-history"
                  onClick={(): void =>
                    openCommandPalette('', { historyProjectId })
                  }
                />
              )}
              {/* The shown Bot's own Archived and deleted view, where its
                  archived Tasks and chats are restored: a custom Bot names
                  itself so the view never opens on another Bot (CAN-9797). */}
              <TitlebarIconButton
                icon={ArchiveBoxIcon}
                aria-label="Archived and deleted"
                data-testid="app-advisor-dock-archived"
                onClick={(): void =>
                  openDocked(
                    customBot === null
                      ? { archivedOverview: {} }
                      : { botId: customBot.botId, archivedOverview: {} },
                  )
                }
              />
              {/* CAN-9525: the same Share dialog as the sidebar row menu;
                  the Orchestrator is never shared. */}
              {customBot !== null && (
                <TitlebarIconButton
                  icon={ShareIcon}
                  // A static name: the Bot's own name is masked from
                  // session replay, and labels and tooltips aren't.
                  aria-label="Share Bot"
                  data-testid="app-advisor-dock-share"
                  onClick={(): void => {
                    useBotShareDialogStore.getState().open(customBot.botId);
                  }}
                />
              )}
              {/* The settings of the Bot this header shows, a custom Bot
                  (BOTS-26) or the Orchestrator: the Bot page opens that
                  Bot's settings and keeps showing it (CAN-7405). A custom
                  Bot's name stays out of the label (session replay). */}
              <TitlebarIconButton
                icon={SettingsIcon}
                aria-label={
                  customBot === null
                    ? `${ORCHESTRATOR_LABEL} settings`
                    : 'Bot settings'
                }
                data-testid="app-advisor-dock-settings"
                onClick={(): void =>
                  openDocked({
                    botId: customBot?.botId ?? APP_ADVISOR_BOT_ID,
                    openSettings: true,
                  })
                }
              />
            </div>
            {activeWorkEntryId !== null && (
              <OpenDropdown
                projectId={shownProjectId}
                worktreeId={activeWorkEntryId}
              />
            )}
          </div>
        ),
      }}
    />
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
      const visible = !hasBrowserNativeViewOverlay(document, {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      });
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
      send(rect, visible, previous.visible && !visible);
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
      className="relative min-h-0 flex-1"
      // Reaches up over the top bar's bottom edge, which draws nothing
      // there, so the docked page's cards have room for their top edge line
      // (the page starts its cards this far down).
      style={{ marginTop: -APP_ADVISOR_DOCK_EDGE_ROOM_PX }}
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

export function AppAdvisorDockPage(): JSX.Element {
  return (
    <section
      className="flex h-full flex-col"
      data-testid="app-advisor-dock-page"
    >
      <AppAdvisorDockTopBar />
      <AppAdvisorDockSlot />
    </section>
  );
}
