'use client';

import { useEffect, useMemo, useRef } from 'react';

export interface ChannelSetupAttempts {
  readonly begin: () => () => boolean;
  readonly cancel: () => void;
}

export function useChannelSetupAttempts(): ChannelSetupAttempts {
  const generation = useRef(0);
  useEffect(
    () => (): void => {
      generation.current += 1;
    },
    [],
  );
  return useMemo(
    (): ChannelSetupAttempts => ({
      begin: (): (() => boolean) => {
        const mine = ++generation.current;
        return (): boolean => generation.current === mine;
      },
      cancel: (): void => {
        generation.current += 1;
      },
    }),
    [],
  );
}
