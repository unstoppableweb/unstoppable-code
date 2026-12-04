import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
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
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { readBotProposalCard } from './bot-proposal-rows';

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
  // Only the person at this computer answers; a paired computer's chat or a
  // Remote Control session shows the tool call alone.
  const localChat =
    chatId !== undefined &&
    !isPairedComputerId(chatId) &&
    window.api.remoteControl.getContext().mode === 'local'
      ? chatId
      : undefined;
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
    (answer: 'accept' | 'decline'): void => {
      if (localChat === undefined || sending.current) return;
      sending.current = true;
      setLocal((current) => ({ ...current, pending: answer }));
      // CAN-8702: the checkbox goes only with Apply; main allows it only for
      // a change of one standing scope (CAN-8925), never a new Bot.
      window.api.botProposals
        .answer(
          answer === 'accept'
            ? {
                chatId: localChat,
                proposalId,
                answer,
                dontAskAgain: local.dontAskAgain === true,
              }
            : { chatId: localChat, proposalId, answer },
        )
        .then((result: BotProposalAnswerResponse) => {
          if (result.view !== null) setView(result.view);
          setLocal((current) => ({
            ...current,
            pending: null,
            error: result.error,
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
    [localChat, proposalId, local.dontAskAgain],
  );

  const onDontAskAgainChange = useCallback((checked: boolean): void => {
    setLocal((current) => ({ ...current, dontAskAgain: checked }));
  }, []);

  if (!botsEnabled || view === null) return null;
  return (
    <BotProposalCard
      model={deriveBotProposalCardModel(view, local, Date.now())}
      onAnswer={onAnswer}
      onDontAskAgainChange={onDontAskAgainChange}
    />
  );
});
