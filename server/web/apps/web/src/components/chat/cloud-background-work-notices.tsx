'use client';

import {
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { BackgroundWorkCapNotice } from '@canopy/ui-shared/components';
import {
  cloudBackgroundWorkStore,
  requestCloudBackgroundWorkExtend,
  type CloudBackgroundWorkStore,
  type CloudChatBackgroundWork,
} from '@/lib/cloud-client/agent-tasks/cloud-background-work-store';
import {
  backgroundWorkCapNextChangeMs,
  backgroundWorkCapWarning,
} from '@/lib/cloud-client/agent-tasks/background-work-cap';
import { WebCoreCloudChatsContext } from './web-core-cloud-chat-thread';

function useChatBackgroundWork(
  chatId: string,
  store: CloudBackgroundWorkStore,
): CloudChatBackgroundWork | null {
  return useSyncExternalStore(
    store.subscribe,
    () => store.get(chatId),
    () => null,
  );
}

function useCapClock(
  chat: CloudChatBackgroundWork | null,
  now: () => number,
): number {
  const [nowMs, setNowMs] = useState(now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      const current = now();
      setNowMs(current);
      const delay = backgroundWorkCapNextChangeMs(chat, current);
      timer = delay === null ? undefined : setTimeout(tick, delay);
    };
    tick();
    return (): void => clearTimeout(timer);
  }, [chat, now]);
  return nowMs;
}

export interface CloudBackgroundWorkCapNoticeProps {
  readonly chatId: string;
  readonly store?: CloudBackgroundWorkStore;
  readonly extend?: typeof requestCloudBackgroundWorkExtend;
  readonly now?: () => number;
}

export function CloudBackgroundWorkCapNotice({
  chatId,
  store = cloudBackgroundWorkStore,
  extend = requestCloudBackgroundWorkExtend,
  now = Date.now,
}: CloudBackgroundWorkCapNoticeProps): JSX.Element | null {
  const chat = useChatBackgroundWork(chatId, store);
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const nowMs = useCapClock(chat, now);
  const warning = backgroundWorkCapWarning(chat, nowMs);
  if (warning === null) return null;
  return (
    <BackgroundWorkCapNotice
      capExpiresAtMs={warning.capExpiresAtMs}
      nowMs={nowMs}
      {...(warning.extendable
        ? {
            onKeepRunning: async (): Promise<void> => {
              store.extended(
                chatId,
                await extend(chatId, webCore, warning.capExpiresAtMs),
              );
            },
          }
        : {})}
    />
  );
}
