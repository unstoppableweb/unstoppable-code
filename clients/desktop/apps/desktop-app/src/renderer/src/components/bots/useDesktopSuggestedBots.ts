import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { MemberSuggestedBotsView } from '@canopy/desktop-shared/lib/organization-capabilities';
import type {
  BotsSidebarSuggestions,
  SuggestedBotHideState,
} from '@canopy/ui-app/bots';
import {
  type ShareInstallSuggestion,
  useNavigationStore,
} from '@/stores/navigationStore';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';

function copiesKey(snapshot: BotsSnapshot): string {
  return snapshot.status === 'ready'
    ? snapshot.bots
        .map((bot) => bot.botId)
        .sort()
        .join(',')
    : '';
}

function openSuggestedBot(
  botId: string,
  suggestion?: ShareInstallSuggestion,
): void {
  useNavigationStore.getState().openShareInstall(
    {
      entity: 'bot',
      externalId: botId,
      intent: 'install',
      audience: 'ORGANIZATION',
    },
    'in-app',
    undefined,
    suggestion,
  );
}

export function useDesktopSuggestedBots(
  enabled: boolean,
  snapshot: BotsSnapshot,
): BotsSidebarSuggestions | undefined {
  const [view, setView] = useState<MemberSuggestedBotsView | null>(null);
  const [hideStates, setHideStates] = useState<
    ReadonlyMap<string, SuggestedBotHideState>
  >(() => new Map());
  const newest = useRef(0);
  const accept = useCallback((next: MemberSuggestedBotsView | null): void => {
    if (next === null || next.sequence < newest.current) return;
    newest.current = next.sequence;
    setView(next);
  }, []);
  const scope = useSidebarScopingContext();
  const organizationKey =
    scope?.kind === 'organization' ? scope.organizationId : '';
  const copies = copiesKey(snapshot);

  useEffect(() => {
    const api = window.api.organizationSuggestedBots;
    if (!enabled || api === undefined) return undefined;
    return api.onChanged(accept);
  }, [accept, enabled]);

  useEffect(() => {
    const api = window.api.organizationSuggestedBots;
    if (!enabled || api === undefined) return;
    void api
      .list()
      .then(accept)
      .catch((error: unknown) => reportClientAppError(error));
  }, [accept, enabled, organizationKey, copies]);

  const onTurnOn = useCallback((botId: string): void => {
    openSuggestedBot(botId);
  }, []);

  const accountId = view?.accountId ?? null;
  const organizationId = view?.organizationId ?? null;
  const hide = useCallback(
    (botId: string): Promise<boolean> => {
      if (accountId === null || organizationId === null)
        return Promise.resolve(false);
      setHideStates((states) => new Map(states).set(botId, 'pending'));
      return Promise.resolve()
        .then(() =>
          window.canopyCore.invoke({
            kind: 'request',
            method: 'core.catalog.suggestedBots.hide',
            params: {
              organizationId,
              botId,
              hidden: true,
              expectedAccountId: accountId,
              _meta: { idempotencyKey: crypto.randomUUID() },
            },
          }),
        )
        .then((reply) => {
          if (reply.ok)
            setView((current) =>
              current === null || current.organizationId !== organizationId
                ? current
                : {
                    ...current,
                    bots: current.bots.filter((bot) => bot.botId !== botId),
                  },
            );
          setHideStates((states) => {
            const next = new Map(states);
            if (reply.ok) next.delete(botId);
            else next.set(botId, 'failed');
            return next;
          });
          return reply.ok;
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          setHideStates((states) => new Map(states).set(botId, 'failed'));
          return false;
        });
    },
    [accountId, organizationId],
  );
  const onHide = useCallback((botId: string): void => void hide(botId), [hide]);
  const onPreview = useCallback(
    (botId: string): void =>
      openSuggestedBot(
        botId,
        accountId === null || organizationId === null
          ? undefined
          : { hide: () => hide(botId) },
      ),
    [accountId, hide, organizationId],
  );
  const hideStateFor = useCallback(
    (botId: string): SuggestedBotHideState | undefined => hideStates.get(botId),
    [hideStates],
  );

  return useMemo(
    (): BotsSidebarSuggestions | undefined =>
      !enabled ||
      view === null ||
      view.organizationId !== organizationKey ||
      view.bots.length === 0
        ? undefined
        : {
            organizationName: view.organizationName,
            bots: view.bots,
            hideStateFor,
            onTurnOn,
            onPreview,
            onHide,
          },
    [enabled, hideStateFor, onHide, onPreview, onTurnOn, organizationKey, view],
  );
}
