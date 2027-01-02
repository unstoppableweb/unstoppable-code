import { useRemoteControlSubscription } from '@/hooks/useRemoteControlSubscription';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

export function useDesktopThisDeviceId(): string | null | undefined {
  useRemoteControlSubscription();
  const deviceId = useRemoteControlStore(
    (store) => store.state.thisDevice?.deviceId ?? null,
  );
  const hydrated = useRemoteControlStore((store) => store.hydrated);
  return hydrated || getRemoteControlApi() === null ? deviceId : undefined;
}
