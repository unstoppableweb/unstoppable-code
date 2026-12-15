import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BotProposalCard,
  deriveBotProposalCardModel,
  type BotProposalCardLocal,
} from '@canopy/ui-shared/components/bots';
import type {
  BotProposalAnswerResponse,
  BotProposalView,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { localProposalChat, readBotProposalCard } from './bot-proposal-rows';

const IDLE: BotProposalCardLocal = { pending: null, error: null };

/**
 * The Create Bot / Apply changes card under a bots.propose call (CAN-8133).
 * Main owns the proposal: this reads its state from the record and sends the
 * person's answer. Nothing shows with Bots off, for another computer's chat,
 * or when main has no proposal for this chat.
 */
export const BotProposalToolCard = memo(function BotProposalToolCard({
  proposalId,
  chatId,
}: {
  proposalId: string;
  chatId: string | undefined;
}): JSX.Element | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const localChat = localProposalChat(chatId);
  const [view, setView] = useState<BotProposalView | null>(null);
  const [local, setLocal] = useState<BotProposalCardLocal>(IDLE);
  // Blocks a second answer before React re-renders the disabled buttons.
  const sending = useRef(false);

  useEffect(() => {
    if (!botsEnabled) {
      setView(null);
      return;
    }
    let live = true;
    // Only reads decide whether the turn's fold keeps this row (CAN-8163): an
    // answer shows its final state here until the next read, a reopen.
    readBotProposalCard(
      { chatId, localChat, proposalId },
      (request) => window.api.botProposals.get(request),
      Date.now,
    )
      .then((next) => {
        if (live) setView(next);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (live) setView(null);
      });
    return (): void => {
      live = false;
    };
  }, [botsEnabled, chatId, localChat, proposalId]);

  const onAnswer = useCallback(
    (answer: 'accept' | 'always_allow' | 'decline' | 'undo'): void => {
      if (localChat === undefined || sending.current) return;
      sending.current = true;
      const alwaysAllow = answer === 'always_allow';
      setLocal((current) => ({
        ...current,
        pending: alwaysAllow ? 'accept' : answer,
      }));
      // CAN-9953: Always allow goes only with Apply, on a card main offered
      // it on; main checks again.
      window.api.botProposals
        .answer(
          alwaysAllow
            ? { chatId: localChat, proposalId, answer: 'accept', alwaysAllow }
            : { chatId: localChat, proposalId, answer },
        )
        .then((result: BotProposalAnswerResponse) => {
          if (result.view !== null) setView(result.view);
          setLocal((current) => ({
            ...current,
            pending: null,
            // A Not now that landed has nothing left to say (CAN-9969).
            error:
              answer === 'decline' && result.view?.state === 'declined'
                ? null
                : result.error,
          }));
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          setLocal((current) => ({
            ...current,
            pending: null,
            error: 'try_again',
          }));
        })
        .finally(() => {
          sending.current = false;
        });
    },
    [localChat, proposalId],
  );

  const createdBotId = view?.createdBotId;
  const onUndo = useCallback((): void => {
    if (createdBotId === undefined) onAnswer('undo');
    else
      useAppAdvisorStore
        .getState()
        .openBot(createdBotId, { docked: true, openSettings: true });
  }, [createdBotId, onAnswer]);

  if (!botsEnabled || view === null) return null;
  return (
    <BotProposalCard
      model={deriveBotProposalCardModel(view, local, Date.now())}
      onAnswer={onAnswer}
      onUndo={onUndo}
    />
  );
});
