'use client';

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
  readonly enabled: boolean;
  readonly bots: BotsClient | undefined;
  readonly accountId: string | undefined;
  readonly organization: { readonly id: string; readonly name: string } | null;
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
    const unsubscribe =
      scope.bots.subscribeSuggestedBots?.(trigger) ??
      scope.bots.subscribe(trigger);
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
