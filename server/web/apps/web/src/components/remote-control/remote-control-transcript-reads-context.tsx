'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

/** Whether this session reads delegate transcripts, and their generation. */
export interface RemoteControlTranscriptReadsAvailability {
  readonly available: boolean;
  /** Delegate block pages and logical field reads (`delegationBlockReads`). */
  readonly v2Available: boolean;
  /** Bumps when the session reopens, so readers refetch. */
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

/** Reactive even beneath memoized rows; the stable client getter is not a UI signal. */
export function useRemoteControlTranscriptReads(): RemoteControlTranscriptReadsAvailability {
  return useContext(RemoteControlTranscriptReadsContext);
}
