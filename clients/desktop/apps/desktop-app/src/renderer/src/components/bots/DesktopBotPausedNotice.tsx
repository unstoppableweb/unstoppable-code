import { useEffect, useState, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { BOT_PAUSE_COPY, BotPausedNotice } from '@canopy/ui-app/bots';
import { isRemoteWindow } from '@/client/relay-call';
import { useBotPauseStore } from '@/stores/botPauseStore';

/**
 * CAN-10682: in a paused Bot's settings, "Paused" with Resume (and Try
 * again for a pause that didn't finish). Nothing while the Bot runs.
 */
export function DesktopBotPausedNotice({
  botId,
}: {
  readonly botId: string;
}): JSX.Element | null {
  const remote = isRemoteWindow();
  useEffect(() => {
    if (!remote) useBotPauseStore.getState().load();
  }, [remote]);
  const entry = useBotPauseStore((s) => s.paused.get(botId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (remote || entry === undefined) return null;
  const run = (paused: boolean): void => {
    setBusy(true);
    setError(null);
    useBotPauseStore
      .getState()
      .setPaused(botId, paused)
      .catch((failure: unknown) => {
        reportClientAppError(failure);
        setError(
          paused ? BOT_PAUSE_COPY.pauseFailed : BOT_PAUSE_COPY.resumeFailed,
        );
      })
      .finally(() => setBusy(false));
  };
  return (
    <BotPausedNotice
      complete={entry.complete}
      busy={busy}
      error={error}
      onResume={(): void => run(false)}
      onPauseAgain={(): void => run(true)}
    />
  );
}
