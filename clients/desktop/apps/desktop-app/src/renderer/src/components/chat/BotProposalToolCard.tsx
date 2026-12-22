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
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { BotCreateProposalCard } from '@canopy/ui-app/bots';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { localProposalChat, readBotProposalCard } from './bot-proposal-rows';

const IDLE: BotProposalCardLocal = { pending: null, error: null };

/**
 * CAN-10626: a create proposal shows as one card that opens the New Bot
 * setup: while it is open, and once that (or Apply) made its Bot. An Apply
 * that was interrupted keeps the Apply card, whose Try again finishes it.
 */
function showsCreateCard(view: BotProposalView): boolean {
  if (view.kind !== 'create') return false;
  if (view.state === 'open') return !view.acceptInterrupted;
  return (
    view.state === 'accepted' &&
    view.createdBotId !== undefined &&
    view.appliedWithoutAsking !== true
  );
}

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
  // CAN-10626: an open create card reads again when its window comes back,
  // so a Bot set up in the main window shows here as Open.
  const [reads, setReads] = useState(0);
  const watchesSetUp = view?.kind === 'create' && view.state === 'open';
  useEffect(() => {
    if (!watchesSetUp) return;
    const readAgain = (): void => {
      if (document.visibilityState === 'visible') setReads((n) => n + 1);
    };
    window.addEventListener('focus', readAgain);
    document.addEventListener('visibilitychange', readAgain);
    return (): void => {
      window.removeEventListener('focus', readAgain);
      document.removeEventListener('visibilitychange', readAgain);
    };
  }, [watchesSetUp]);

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
  }, [botsEnabled, chatId, localChat, proposalId, reads]);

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

  const bots = useSharedBotsSnapshot();
  /**
   * Set up opens the setup in the main window, prefilled; main checks the
   * prefill again. The proposal is read first: once it made its Bot, that
   * Bot opens instead (R-B6b), even on a card read before.
   */
  const onSetUp = useCallback((): void => {
    if (localChat === undefined) return;
    const proposalRef = { chatId: localChat, proposalId };
    void window.api.botProposals
      .get(proposalRef)
      .then(async (latest): Promise<void> => {
        if (latest === null) return;
        setView(latest);
        if (latest.createdBotId !== undefined) {
          useAppAdvisorStore
            .getState()
            .openBot(latest.createdBotId, { docked: true });
          return;
        }
        if (latest.state !== 'open') return;
        await window.api.appAdvisor.openNewBotSetup({
          proposalRef,
          prefill: {
            name: latest.name ?? null,
            glyph: latest.glyph ?? null,
            job: latest.description ?? latest.brief ?? null,
            pins: latest.pinIds ?? [],
          },
        });
      })
      .catch(reportClientAppError);
  }, [localChat, proposalId]);

  if (!botsEnabled || view === null) return null;
  if (showsCreateCard(view)) {
    const created =
      view.createdBotId === undefined || bots.status !== 'ready'
        ? undefined
        : bots.bots.find((bot) => bot.botId === view.createdBotId);
    return (
      <BotCreateProposalCard
        name={created?.name ?? view.name ?? null}
        glyph={created?.glyph ?? view.glyph ?? null}
        job={created?.description ?? view.description ?? view.brief ?? null}
        applied={view.createdBotId !== undefined}
        onAction={onSetUp}
      />
    );
  }
  return (
    <BotProposalCard
      model={deriveBotProposalCardModel(view, local, Date.now())}
      onAnswer={onAnswer}
      onUndo={onUndo}
    />
  );
});
