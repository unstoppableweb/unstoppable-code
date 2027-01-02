import { type JSX, useCallback, useEffect, useState } from 'react';
import { BotUpdateNotice, BotUpdatesStoppedNotice } from '@canopy/ui-app/bots';
import {
  useBotUpdateHash,
  useBotUpdatesStopped,
  useBotUpdatesStore,
} from '@/stores/botUpdatesStore';
import { ReviewBotUpdateModal } from './ReviewBotUpdateModal';

export function BotUpdateHost({
  botId,
  name,
}: {
  readonly botId: string;
  readonly name: string;
}): JSX.Element | null {
  const latestContentHash = useBotUpdateHash(botId);
  const stopped = useBotUpdatesStopped(botId);
  const [reviewing, setReviewing] = useState(false);

  useEffect(() => {
    setReviewing(false);
    void useBotUpdatesStore.getState().check(botId);
  }, [botId]);

  const onNotNow = useCallback((): void => {
    if (latestContentHash === null) return;
    useBotUpdatesStore.getState().dismiss(botId, latestContentHash);
  }, [botId, latestContentHash]);
  const onReview = useCallback((): void => setReviewing(true), []);
  const onClose = useCallback((): void => setReviewing(false), []);
  const onUpToDate = useCallback((): void => {
    void useBotUpdatesStore.getState().check(botId);
  }, [botId]);
  const onDismissStopped = useCallback((): void => {
    useBotUpdatesStore.getState().dismissGone(botId);
  }, [botId]);

  return (
    <>
      {latestContentHash !== null && (
        <div className="px-3 pt-2">
          <BotUpdateNotice
            name={name}
            onReview={onReview}
            onNotNow={onNotNow}
          />
        </div>
      )}
      {stopped && (
        <div className="px-3 pt-2">
          <BotUpdatesStoppedNotice name={name} onDismiss={onDismissStopped} />
        </div>
      )}
      {reviewing && (
        <ReviewBotUpdateModal
          botId={botId}
          onClose={onClose}
          onUpToDate={onUpToDate}
        />
      )}
    </>
  );
}
