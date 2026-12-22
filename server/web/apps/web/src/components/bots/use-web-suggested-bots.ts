'use client';

/**
 * The organization's suggested Bots in the web Bots section (CAN-9877), as
 * the paired computer lists them: not hidden by this person and not added
 * there. Anything the computer can't answer shows no rows and no error.
 *
 * Rows show only for the account, organization and computer (its Bots
 * client) whose answer produced them, compared on every render. Hide is this
 * browser's own `core.catalog.suggestedBots.hide`; Turn on opens the Bot's
 * Portal page, which offers Add to the desktop. Clicking the row opens that
 * same page as the preview (CAN-10751); it is a page of its own with no
 * suggestion to hide, so Hide stays on the row.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { BotsClient } from '@canopy/app-core';
import { BOT_SHARE_PATH_PREFIX } from '@canopy/protocol/bots';
import type { RemoteSuggestedBotsReply } from '@canopy/protocol/remote-control/suggested-bots';
import type {
  BotsSidebarSuggestions,
  SuggestedBotHideState,
} from '@canopy/ui-app/bots';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  keyedParams,
  webCoreRequest,
} from '@/components/chat/web-core-requests';

const HIDE = 'core.catalog.suggestedBots.hide';
const NO_HIDES: ReadonlyMap<string, SuggestedBotHideState> = new Map();
const noSubscription = (): (() => void) => () => undefined;

/** What a list was read for; rows never show for anything else. */
interface SuggestionsScope {
  readonly bots: BotsClient;
  readonly accountId: string;
  readonly organizationId: string;
}

interface SuggestionsView {
  readonly scope: SuggestionsScope;
  readonly bots: RemoteSuggestedBotsReply['bots'];
  readonly hides: ReadonlyMap<string, SuggestedBotHideState>;
}

export interface WebSuggestedBotsInput {
  /** The Bots section shows: Labs Bots is on and the computer lists Bots. */
  readonly enabled: boolean;
  /** The paired computer's Bots client; one object per computer. */
  readonly bots: BotsClient | undefined;
  /** The viewer's external id, as the computer's account names it. */
  readonly accountId: string | undefined;
  /** The organization this browser shows; null for Personal. */
  readonly organization: { readonly id: string; readonly name: string } | null;
  /** This browser's own web core connection, for Hide. */
  readonly webCore: WebCoreConnection | null;
  readonly openPath: (path: string) => void;
}

export function useWebSuggestedBots({
  enabled,
  bots,
  accountId,
  organization,
  webCore,
  openPath,
}: WebSuggestedBotsInput): BotsSidebarSuggestions | undefined {
  const organizationId = organization?.id;
  const scope = useMemo(
    (): SuggestionsScope | null =>
      enabled &&
      bots?.suggestedBots !== undefined &&
      accountId !== undefined &&
      organizationId !== undefined
        ? { bots, accountId, organizationId }
        : null,
    [accountId, bots, enabled, organizationId],
  );
  const [view, setView] = useState<SuggestionsView | null>(null);
  const readAgain = useRef<() => void>(() => undefined);

  // Every trigger reads at once and only the newest read's answer shows, so
  // a read that hangs on a dropped link can't keep old rows on screen.
  useEffect(() => {
    if (scope === null) return undefined;
    let newest = 0;
    const read = async (): Promise<void> => {
      newest += 1;
      const started = newest;
      const listed = await scope.bots.suggestedBots?.({
        organizationId: scope.organizationId,
        expectedAccountId: scope.accountId,
      });
      if (started !== newest) return;
      setView((shown) => ({
        scope,
        bots: listed ?? [],
        hides: shown?.scope === scope ? shown.hides : NO_HIDES,
      }));
    };
    const trigger = (): void => void read();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') trigger();
    };
    readAgain.current = trigger;
    // The computer's cue, and every change of the link to it.
    const unsubscribe = scope.bots.subscribe(trigger);
    document.addEventListener('visibilitychange', onVisible);
    trigger();
    return (): void => {
      newest += 1;
      readAgain.current = () => undefined;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [scope]);

  const servesHide = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        webCore?.subscribe(listener) ?? noSubscription(),
      [webCore],
    ),
    () => webCore?.serves?.(HIDE) === true,
    () => false,
  );

  const onTurnOn = useCallback(
    (botId: string): void =>
      openPath(`${BOT_SHARE_PATH_PREFIX}/${encodeURIComponent(botId)}`),
    [openPath],
  );

  const onHide = useCallback(
    (botId: string): void => {
      if (scope === null || webCore === null) return;
      // Touches only the rows this Hide was pressed on.
      const settle = (
        change: (shown: SuggestionsView) => SuggestionsView,
      ): void =>
        setView((shown) => (shown?.scope === scope ? change(shown) : shown));
      const mark = (state: SuggestedBotHideState): void =>
        settle((shown) => ({
          ...shown,
          hides: new Map(shown.hides).set(botId, state),
        }));
      mark('pending');
      void webCoreRequest(
        webCore,
        HIDE,
        keyedParams({
          organizationId: scope.organizationId,
          botId,
          hidden: true,
        }),
      )
        .then(
          () =>
            settle((shown) => {
              const hides = new Map(shown.hides);
              hides.delete(botId);
              return {
                ...shown,
                hides,
                bots: shown.bots.filter((bot) => bot.botId !== botId),
              };
            }),
          // A lost reply may have hidden it: the read below finds out.
          () => mark('failed'),
        )
        .finally(() => readAgain.current());
    },
    [scope, webCore],
  );

  const organizationName = organization?.name ?? null;
  return useMemo((): BotsSidebarSuggestions | undefined => {
    if (scope === null || view?.scope !== scope || view.bots.length === 0)
      return undefined;
    return {
      organizationName,
      bots: view.bots,
      hideStateFor: (botId) => view.hides.get(botId),
      onTurnOn,
      onPreview: onTurnOn,
      ...(servesHide ? { onHide } : {}),
    };
  }, [onHide, onTurnOn, organizationName, scope, servesHide, view]);
}
