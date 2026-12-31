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

/**
 * CAN-8894 — the refusal rows whose turn stopped partway, keyed as the
 * transcript's own rows are. Only stop lines read it; without a provider every
 * line keeps the before-work copy.
 */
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

/**
 * Supplies each transcript's interrupted refusal ids to its stop lines. Keeps
 * the previous set while its membership is unchanged, so a streaming update
 * that adds no refusal doesn't re-render them.
 */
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
  /**
   * The refusal row this line renders, keyed as the transcript's
   * {@link InterruptedCreditRefusalsProvider} keys it. Without one the line
   * says the message wasn't sent.
   */
  readonly refusalMessageId?: string;
}

/**
 * The transcript's record of a message nothing could pay for (CAN-5160):
 * plain text, no panel and no action. Every transcript renders it, desktop
 * and replayed, so the payment choice lives only in the composer's banner.
 * A turn that had already used tools says it stopped partway and that its
 * changes stay (CAN-8894); queue and wallet state never change it.
 *
 * Secondary rather than tertiary text, unlike other minor transcript notes: a
 * stopped turn is an outcome the person acts on (docs/design/chat-blocks.md).
 *
 * No live region: the composer banner announces the same stop, and a second
 * announcement from the transcript would repeat it.
 */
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
