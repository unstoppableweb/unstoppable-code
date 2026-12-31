import { useEffect } from 'react';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

export function useRemoteControlSubscription(): void {
  const hydrate = useRemoteControlStore((s) => s.hydrate);
  const setState = useRemoteControlStore((s) => s.setState);

  useEffect(() => {
    const api = getRemoteControlApi();
    if (!api) return undefined;
    let disposed = false;

    void hydrate();

    const dispose = api.onStateChanged((next) => {
      if (disposed) return;
      setState(next);
    });

    return (): void => {
      disposed = true;
      dispose();
    };
  }, [hydrate, setState]);
}
