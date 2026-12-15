import { type JSX, useCallback, useEffect, useState } from 'react';
import { BotUpdateNotice } from '@canopy/ui-app/bots';
import { useBotUpdateHash, useBotUpdatesStore } from '@/stores/botUpdatesStore';
import { ReviewBotUpdateModal } from './ReviewBotUpdateModal';

/**
 * Update available on a shared Bot's page (CAN-9529): asks main whether the
 * creator shared a newer version when the Bot opens, then offers Review
 * update or Not now. A Bot not added from a share shows nothing.
 */
export function BotUpdateHost({
  botId,
}: {
  readonly botId: string;
}): JSX.Element | null {
  const latestContentHash = useBotUpdateHash(botId);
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

  return (
    <>
      {latestContentHash !== null && (
        <div className="px-3 pt-2">
          <BotUpdateNotice onReview={onReview} onNotNow={onNotNow} />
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
