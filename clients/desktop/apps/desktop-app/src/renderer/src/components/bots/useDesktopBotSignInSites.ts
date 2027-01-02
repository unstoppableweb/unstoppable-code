import { useEffect, useRef, useState } from 'react';
import { botSignInSite } from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

const NONE: ReadonlyMap<string, readonly string[]> = new Map();

export function useDesktopBotSignInSites(
  enabled: boolean,
): ReadonlyMap<string, readonly string[]> {
  const [sites, setSites] = useState(NONE);
  const generation = useRef(0);
  useEffect(() => {
    const route = window.api?.botSignIns;
    if (!enabled || route === undefined) {
      setSites(NONE);
      return;
    }
    const refresh = (): void => {
      const current = ++generation.current;
      void route.list({}).then(
        (reply) => {
          if (current !== generation.current) return;
          if (reply.kind !== 'ok') {
            setSites(NONE);
            return;
          }
          const next = new Map<string, string[]>();
          for (const item of reply.items) {
            const list = next.get(item.botId) ?? [];
            list.push(botSignInSite(item.origin));
            next.set(item.botId, list);
          }
          setSites(next);
        },
        (error: unknown) => {
          reportClientAppError(error);
        },
      );
    };
    refresh();
    const stop = window.api?.bots?.onChanged(refresh);
    return (): void => {
      generation.current += 1;
      stop?.();
    };
  }, [enabled]);
  return sites;
}
