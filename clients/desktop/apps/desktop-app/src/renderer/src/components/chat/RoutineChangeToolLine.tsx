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
  deriveRoutineChangeLineModel,
  type RoutineChangeCall,
  type RoutineChangeLineState,
} from '@canopy/ui-shared/components/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { openAgentArtifactNavigation } from './agent-artifact-navigation';
import { localProposalChat, noteBotProposalRead } from './bot-proposal-rows';

const UNREAD: RoutineChangeLineState = {
  state: null,
  pending: false,
  error: null,
};

/**
 * The line under a Bot's routine change that applied without a card
 * (CAN-9953), with the button that takes it back. Main says whether it still
 * can and does it; nothing shows with Bots off or for another computer's
 * chat.
 */
export const RoutineChangeToolLine = memo(function RoutineChangeToolLine({
  call,
  chatId,
}: {
  call: RoutineChangeCall;
  chatId: string | undefined;
}): JSX.Element | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const localChat = localProposalChat(chatId);
  const [line, setLine] = useState<RoutineChangeLineState>(UNREAD);
  // Blocks a second click before React re-renders the busy button.
  const sending = useRef(false);
  const { undoId, routineId } = call;

  useEffect(() => {
    if (!botsEnabled || chatId === undefined) return;
    if (localChat === undefined) {
      noteBotProposalRead(chatId, undoId, false);
      return;
    }
    let live = true;
    window.api.botProposals
      .readRoutineUndo({ chatId: localChat, undoId })
      .then(({ state }) => {
        // As a proposal's read does: the turn's fold keeps this row only
        // while its button is offered.
        noteBotProposalRead(
          localChat,
          undoId,
          state === 'available' || state === 'open',
        );
        if (live) setLine({ state, pending: false, error: null });
      })
      .catch(reportClientAppError);
    return (): void => {
      live = false;
    };
  }, [botsEnabled, chatId, localChat, undoId]);

  const { state } = line;
  const onUndo = useCallback((): void => {
    if (localChat === undefined || sending.current) return;
    if (state === 'open') {
      void openAgentArtifactNavigation({
        kind: 'automation_editor',
        activityId: routineId,
      });
      return;
    }
    sending.current = true;
    setLine((current) => ({ ...current, pending: true }));
    window.api.botProposals
      .undoRoutineChange({ chatId: localChat, undoId })
      .then((view) =>
        setLine((current) => ({
          state: view.state ?? current.state,
          pending: false,
          error: view.error,
        })),
      )
      .catch((error: unknown) => {
        reportClientAppError(error);
        setLine((current) => ({
          ...current,
          pending: false,
          error: 'try_again',
        }));
      })
      .finally(() => {
        sending.current = false;
      });
  }, [localChat, routineId, state, undoId]);

  if (!botsEnabled || localChat === undefined) return null;
  return (
    <BotProposalCard
      model={deriveRoutineChangeLineModel(call, line)}
      onUndo={onUndo}
      testId="routine-change-line"
    />
  );
});
