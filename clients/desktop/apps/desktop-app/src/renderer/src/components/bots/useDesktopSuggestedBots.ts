/**
 * The organization's suggested Bots in the desktop Bots section (CAN-9818).
 * Main decides which suggestions this member sees (rule V: not hidden, not
 * added on this computer, Labs Bots on); this hook only shows the newest
 * answer (rule N: the highest `sequence` wins) and hands Turn on and Hide to
 * main, Hide as `core.catalog.suggestedBots.hide` on the renderer relay.
 * Turn on opens the normal Add dialog (CAN-9527); nothing is written on
 * this computer before the person confirms there.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { MemberSuggestedBotsView } from '@canopy/desktop-shared/lib/organization-capabilities';
import type {
  BotsSidebarSuggestions,
  SuggestedBotHideState,
} from '@canopy/ui-app/bots';
import { useNavigationStore } from '@/stores/navigationStore';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';

/** Which Bot copies exist here, so an added or deleted copy reads again. */
function copiesKey(snapshot: BotsSnapshot): string {
  return snapshot.status === 'ready'
    ? snapshot.bots
        .map((bot) => bot.botId)
        .sort()
        .join(',')
    : '';
}

export function useDesktopSuggestedBots(
  enabled: boolean,
  snapshot: BotsSnapshot,
): BotsSidebarSuggestions | undefined {
  const [view, setView] = useState<MemberSuggestedBotsView | null>(null);
  const [hideStates, setHideStates] = useState<
    ReadonlyMap<string, SuggestedBotHideState>
  >(() => new Map());
  // Rule N: a view numbered below the newest one shown is older; drop it.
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
    // A failed read keeps the rows last shown.
    void api
      .list()
      .then(accept)
      .catch((error: unknown) => reportClientAppError(error));
  }, [accept, enabled, organizationKey, copies]);

  const onTurnOn = useCallback((botId: string): void => {
    useNavigationStore.getState().openShareInstall(
      {
        entity: 'bot',
        externalId: botId,
        intent: 'install',
        audience: 'ORGANIZATION',
      },
      'in-app',
    );
  }, []);

  const accountId = view?.accountId ?? null;
  const organizationId = view?.organizationId ?? null;
  // Rule A: Hide names the account and organization this view was read for;
  // main sends nothing unless they are still the ones selected.
  const onHide = useCallback(
    (botId: string): void => {
      if (accountId === null || organizationId === null) return;
      setHideStates((states) => new Map(states).set(botId, 'pending'));
      // Started inside the chain, so a throw before the request is sent
      // marks the row failed instead of leaving it pending.
      void Promise.resolve()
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
          // Main reads the list again and sends it whatever the outcome. A
          // Hide that committed takes the row away here too, in case that
          // read failed; the next view read already leaves it out.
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
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          setHideStates((states) => new Map(states).set(botId, 'failed'));
        });
    },
    [accountId, organizationId],
  );
  const hideStateFor = useCallback(
    (botId: string): SuggestedBotHideState | undefined => hideStates.get(botId),
    [hideStates],
  );

  return useMemo(
    (): BotsSidebarSuggestions | undefined =>
      // A view read for another organization (the read for the one
      // selected now failed or is still on its way) shows nothing.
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
            onHide,
          },
    [enabled, hideStateFor, onHide, onTurnOn, organizationKey, view],
  );
}
