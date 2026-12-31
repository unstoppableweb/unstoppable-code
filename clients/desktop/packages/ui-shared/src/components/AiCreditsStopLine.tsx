'use client';

import {
  createContext,
  useContext,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { NO_INTERRUPTED_CREDIT_REFUSALS } from '../lib/recovered-credit-hold';
import {
  AI_CREDITS_INTERRUPTED_STOP_COPY,
  AI_CREDITS_STOP_COPY,
} from './creditsPromptCopy';

const InterruptedCreditRefusalsContext = createContext<ReadonlySet<string>>(
  NO_INTERRUPTED_CREDIT_REFUSALS,
);

function sameMembers(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

export function InterruptedCreditRefusalsProvider({
  ids,
  children,
}: {
  readonly ids: ReadonlySet<string>;
  readonly children: ReactNode;
}): JSX.Element {
  const [stable, setStable] = useState(ids);
  if (stable !== ids && !sameMembers(stable, ids)) setStable(ids);
  return (
    <InterruptedCreditRefusalsContext.Provider value={stable}>
      {children}
    </InterruptedCreditRefusalsContext.Provider>
  );
}

export interface AiCreditsStopLineProps {
  readonly dataTestId?: string;
  readonly refusalMessageId?: string;
}

export function AiCreditsStopLine({
  dataTestId = 'chat-ai-credits-stop-line',
  refusalMessageId,
}: AiCreditsStopLineProps): JSX.Element {
  const interrupted = useContext(InterruptedCreditRefusalsContext);
  const partway =
    refusalMessageId !== undefined && interrupted.has(refusalMessageId);
  return (
    <p
      data-testid={dataTestId}
      data-credits-stop={partway ? 'interrupted' : 'before-work'}
      className="py-1 text-xs fg-secondary"
    >
      {partway ? AI_CREDITS_INTERRUPTED_STOP_COPY : AI_CREDITS_STOP_COPY}
    </p>
  );
}
