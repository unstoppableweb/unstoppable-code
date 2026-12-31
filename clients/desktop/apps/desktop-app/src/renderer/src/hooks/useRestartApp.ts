import { useEffect, useRef, useState } from 'react';
import { restartLocalApp } from '@/components/background-service/useLocalBackgroundServiceNotice';

export interface RestartApp {
  readonly restarting: boolean;
  readonly unavailable: boolean;
  readonly restart: () => void;
}

export function useRestartApp(): RestartApp {
  const [restarting, setRestarting] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const restart = (): void => {
    if (restarting) return;
    setRestarting(true);
    void restartLocalApp()
      .then(
        (scheduled) => scheduled,
        () => false,
      )
      .then((scheduled) => {
        if (!mounted.current || scheduled) return;
        setUnavailable(true);
        setRestarting(false);
      });
  };

  return { restarting, unavailable, restart };
}
