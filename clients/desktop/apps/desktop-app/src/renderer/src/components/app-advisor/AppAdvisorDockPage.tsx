import {
  usePrimaryPresentationBot,
  useShownCustomBot,
} from '@/components/bots/useBotWorkspace';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { useNavigationStore } from '@/stores/navigationStore';
import { useIsPageAvailable } from '@/lib/navigation/page-availability';
import {
  DecisionsWaitingButton,
  requestDecisionFocus,
} from '@canopy/ui-app/bots/decisions';
import { useBotOpeningStore } from '@/stores/botOpeningStore';
import { useFirstJobOpeningStore } from '@/stores/firstJobOpeningStore';
import { FirstJobOpeningChat } from './FirstJobOpeningChat';
import { useSidebarStore } from '@/stores/sidebarStore';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import type { AppAdvisorDockRect } from '@canopy/desktop-shared/types';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  findActiveCustomBot,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { BotOpeningRegion } from '@canopy/ui-app/bots';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { liftsOverNativePages } from '@/components/overlay-layer/overlayLayerLift';
import {
  ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE,
  findBrowserNativeViewOverlays,
  publishNativePageAreaState,
  subscribeBrowserOverlayTopology,
} from '@/lib/browserNativeOverlay';

function openBotDecisions(botId: string): void {
  requestDecisionFocus({ botId });
  useNavigationStore.getState().navigate('decisions');
}

function BotDecisionsWaiting(): JSX.Element | null {
  const customBot = useShownCustomBot();
  const orchestrator = usePrimaryPresentationBot(APP_ADVISOR_PROJECT_ID);
  const bot = customBot ?? orchestrator;
  const decisionsAvailable = useIsPageAvailable('decisions');
  const client = useOptionalCanopyClient();
  const bots =
    decisionsAvailable && client?.capabilities.bots === true
      ? client.bots
      : undefined;
  return bot === null ? null : (
    <span className="electron-no-drag flex">
      <DecisionsWaitingButton
        bots={bots}
        botId={bot.botId}
        onOpen={openBotDecisions}
      />
    </span>
  );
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

function useOpeningBot(): { readonly name: string | null } | null {
  const openingBotId = useBotOpeningStore((s) => s.openingBotId);
  const snapshot = useSharedBotsSnapshot();
  const orchestratorName = useOrchestratorName();
  if (openingBotId === null) return null;
  if (openingBotId === APP_ADVISOR_BOT_ID) return { name: orchestratorName };
  return { name: findActiveCustomBot(snapshot, openingBotId)?.name ?? null };
}

function AppAdvisorDockSlot(): JSX.Element {
  const openingBot = useOpeningBot();
  const firstJob = useFirstJobOpeningStore((s) => s.opening);
  const holdsChat = firstJob !== null && firstJob.phase !== 'shown';
  const holdsChatRef = useRef(holdsChat);
  const updateRef = useRef<(() => void) | null>(null);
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
    let queue: Promise<void> = Promise.resolve();
    let latest = 0;

    const send = (
      rect: AppAdvisorDockRect | null,
      visible: boolean,
      captureFrame: boolean,
    ): void => {
      latest += 1;
      const request = latest;
      queue = queue.then(async (): Promise<void> => {
        if (disposed) return;
        if (visible) publishNativePageAreaState(slot, 'frozen', false);
        if (captureFrame) {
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
        if (applied && !visible && !disposed && request === latest) {
          publishNativePageAreaState(slot, 'frozen', true);
        }
        if (visible && !disposed) {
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
      const hasBox = box.width > 0 && box.height > 0;
      const visible =
        hasBox &&
        !holdsChatRef.current &&
        !findBrowserNativeViewOverlays(document, {
          left: box.left,
          top: box.top,
          right: box.right,
          bottom: box.bottom,
          width: box.width,
          height: box.height,
        }).some((overlay) => !liftsOverNativePages(overlay));
      publishNativePageAreaState(slot, 'covered', !visible);
      if (visible) publishNativePageAreaState(slot, 'frozen', false);
      const previous = reported.current;
      if (sameRect(previous.rect, rect) && previous.visible === visible) {
        return;
      }
      reported.current = { rect, visible };
      send(
        rect,
        visible,
        previous.visible && !visible && hasBox && !holdsChatRef.current,
      );
    };

    update();
    updateRef.current = update;
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(slot);
    window.addEventListener('resize', update);
    const unsubscribeOverlays = subscribeBrowserOverlayTopology(update, {
      everyChange: () => !reported.current.visible,
    });
    return (): void => {
      disposed = true;
      updateRef.current = null;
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
  useLayoutEffect(() => {
    if (holdsChatRef.current === holdsChat) return;
    holdsChatRef.current = holdsChat;
    updateRef.current?.();
  }, [holdsChat]);

  return (
    <div
      ref={slotRef}
      className="relative min-h-0 min-w-0 flex-1"
      data-testid="app-advisor-dock-slot"
      {...{ [ABOVE_BROWSER_NATIVE_PAGE_ATTRIBUTE]: 'true' }}
    >
      {firstJob !== null && <FirstJobOpeningChat opening={firstJob} />}
      {openingBot !== null && firstJob === null && (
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
          className={`${POSTHOG_REPLAY_BLOCK_CLASS} pointer-events-none absolute inset-0 size-full select-none`}
          data-testid="app-advisor-dock-frame"
        />
      )}
    </div>
  );
}

export function AppAdvisorDockPage(): JSX.Element {
  const sidebarHidden = useSidebarStore((state) => state.hidden);
  return (
    <section
      className="flex h-full flex-col"
      data-worktree-grid=""
      data-testid="app-advisor-dock-page"
    >
      <div
        className={
          sidebarHidden
            ? 'electron-drag flex min-h-10.75 shrink-0 items-center'
            : 'flex shrink-0 items-center'
        }
      >
        {sidebarHidden && <CollapsedTitlebarToggle />}
        <BotDecisionsWaiting />
      </div>
      <AppAdvisorDockSlot />
    </section>
  );
}
