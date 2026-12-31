'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

export interface RemoteControlTranscriptReadsAvailability {
  readonly available: boolean;
  readonly v2Available: boolean;
  readonly epoch: number;
}

const RemoteControlTranscriptReadsContext =
  createContext<RemoteControlTranscriptReadsAvailability>({
    available: false,
    v2Available: false,
    epoch: 0,
  });

export function RemoteControlTranscriptReadsProvider({
  value,
  children,
}: {
  readonly value: RemoteControlTranscriptReadsAvailability;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <RemoteControlTranscriptReadsContext.Provider value={value}>
      {children}
    </RemoteControlTranscriptReadsContext.Provider>
  );
}

export function useRemoteControlTranscriptReads(): RemoteControlTranscriptReadsAvailability {
  return useContext(RemoteControlTranscriptReadsContext);
}
