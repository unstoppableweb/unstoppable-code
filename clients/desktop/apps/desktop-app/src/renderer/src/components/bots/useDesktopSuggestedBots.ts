/**
 * The organization's suggested Bots in the desktop Bots section (CAN-9818).
 * Main decides which suggestions this member sees (rule V: not hidden, not
 * added on this computer, Labs Bots on); this hook only shows the newest
 * answer (rule N: the highest `sequence` wins) and hands Turn on and Hide to
 * main, Hide as `core.catalog.suggestedBots.hide` on the renderer relay.
 * Turn on opens the normal Add dialog (CAN-9527); nothing is written on
 * this computer before the person confirms there. Clicking the row opens
 * that same dialog as a preview with Hide suggestion beside Add
 * (CAN-10751), Hide there being the row's own.
 */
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

/** Which Bot copies exist here, so an added or deleted copy reads again. */
function copiesKey(snapshot: BotsSnapshot): string {
  return snapshot.status === 'ready'
    ? snapshot.bots
        .map((bot) => bot.botId)
        .sort()
        .join(',')
    : '';
}

/** The suggested Bot's Add dialog; with a suggestion, it offers Hide too. */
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
    openSuggestedBot(botId);
  }, []);

  const accountId = view?.accountId ?? null;
  const organizationId = view?.organizationId ?? null;
  // Rule A: Hide names the account and organization this view was read for;
  // main sends nothing unless they are still the ones selected. Resolves
  // true once the suggestion is hidden.
  const hide = useCallback(
    (botId: string): Promise<boolean> => {
      if (accountId === null || organizationId === null)
        return Promise.resolve(false);
      setHideStates((states) => new Map(states).set(botId, 'pending'));
      // Started inside the chain, so a throw before the request is sent
      // marks the row failed instead of leaving it pending.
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
          // Once main sent the Hide it reads the list again and sends it. A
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
  // The preview keeps the binding it opened with: after an account or
  // organization switch main refuses its Hide, and the dialog says so.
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
            onPreview,
            onHide,
          },
    [enabled, hideStateFor, onHide, onPreview, onTurnOn, organizationKey, view],
  );
}
