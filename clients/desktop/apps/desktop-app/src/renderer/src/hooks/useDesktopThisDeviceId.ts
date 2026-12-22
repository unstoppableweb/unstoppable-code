import { useRemoteControlSubscription } from '@/hooks/useRemoteControlSubscription';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

/**
 * This computer's relay device id, which names it among the person's
 * computers: undefined until main's remote access state has loaded (the
 * tab waits), null when it has none (Remote Control never used here).
 */
export function useDesktopThisDeviceId(): string | null | undefined {
  useRemoteControlSubscription();
  const deviceId = useRemoteControlStore(
    (store) => store.state.thisDevice?.deviceId ?? null,
  );
  const hydrated = useRemoteControlStore((store) => store.hydrated);
  return hydrated || getRemoteControlApi() === null ? deviceId : undefined;
}
