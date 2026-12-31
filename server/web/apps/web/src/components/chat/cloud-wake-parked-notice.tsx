'use client';

import { useContext, useSyncExternalStore, type JSX } from 'react';
import { WakeParkedNotice } from '@canopy/ui-shared/components';
import {
  cloudWakeStore,
  requestCloudWakeResume,
  type CloudWakeStore,
} from '@/lib/cloud-client/agent-tasks/cloud-wake-store';
import { WebCoreCloudChatsContext } from './web-core-cloud-chat-thread';

export interface CloudWakeParkedNoticeProps {
  readonly chatId: string;
  readonly store?: CloudWakeStore;
  readonly resume?: typeof requestCloudWakeResume;
}

export function CloudWakeParkedNotice({
  chatId,
  store = cloudWakeStore,
  resume = requestCloudWakeResume,
}: CloudWakeParkedNoticeProps): JSX.Element | null {
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const parked = useSyncExternalStore(
    store.subscribe,
    () => store.parked(chatId),
    () => null,
  );
  if (parked === null) return null;
  return (
    <WakeParkedNotice
      reason={parked.reason}
      {...(parked.canResume
        ? {
            onContinue: async (): Promise<void> => {
              await resume(chatId, webCore);
              store.resumed(chatId, parked.since);
            },
          }
        : {})}
    />
  );
}
