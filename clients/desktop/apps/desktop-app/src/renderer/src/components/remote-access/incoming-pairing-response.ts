import { useState } from 'react';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { useRemoteControlStore } from '@/stores/remoteControlStore';

const ANSWER_FAILED = "Couldn't send your answer. Try again.";

export type IncomingPairingAnswer = 'allow' | 'deny';

interface PairingAnswerState {
  readonly pairingId: string;
  readonly busy: IncomingPairingAnswer | null;
  readonly error: InlineFailure | null;
}

export function useIncomingPairingResponse(pairingId: string | null): {
  readonly busy: IncomingPairingAnswer | null;
  readonly error: InlineFailure | null;
  readonly respond: (approve: boolean) => void;
} {
  const respondToPairing = useRemoteControlStore((s) => s.respondToPairing);
  const [answer, setAnswer] = useState<PairingAnswerState | null>(null);
  const current =
    answer !== null && answer.pairingId === pairingId ? answer : null;
  const busy = current?.busy ?? null;
  const respond = (approve: boolean): void => {
    if (pairingId === null || busy) return;
    setAnswer({ pairingId, busy: approve ? 'allow' : 'deny', error: null });
    void respondToPairing({ pairingId, approve })
      .then(() => setAnswer({ pairingId, busy: null, error: null }))
      .catch((cause: unknown) => {
        const appError = toAppError(resolveClientAppError(cause));
        setAnswer({
          pairingId,
          busy: null,
          error: appError ? inlineFailure(appError, ANSWER_FAILED) : null,
        });
      });
  };
  return { busy, error: current?.error ?? null, respond };
}
