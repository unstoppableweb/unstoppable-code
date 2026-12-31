'use client';

import { useMemo, useRef } from 'react';
import type { AskUserQuestionInteraction } from '@canopy/ui-app';
import type { RemoteControlAskUserQuestionAnswer } from '@canopy/protocol/remote-control/shell';
import type { ChatInputQuestion } from '@/components/remote-control/chat/chat-input';
import {
  usePairedSecretQuestion,
  type PairedSecretTarget,
} from './use-paired-secret-question';

export const REMOTE_CONTROL_QUESTION_DISCONNECTED_HINT =
  'Reconnect to your computer to answer.';

export function useRemoteControlComposerQuestion(
  interaction: AskUserQuestionInteraction | null | undefined,
  secretTarget?: PairedSecretTarget,
): ChatInputQuestion | null {
  const lastAnswers = useRef(
    new Map<string, RemoteControlAskUserQuestionAnswer[]>(),
  );
  const secretQuestion = usePairedSecretQuestion(
    interaction?.states.find((state) => !state.answered),
    secretTarget,
  );
  const question = useMemo(() => {
    if (!interaction) return null;
    const pending = interaction.states.find((state) => !state.answered);
    if (!pending) return null;
    if (pending.questions[0]?.secretRequest !== undefined) return null;
    const { requestId } = pending;
    const status = interaction.getRequestStatus?.(requestId);
    const answer = (answers: RemoteControlAskUserQuestionAnswer[]): void => {
      lastAnswers.current.set(requestId, answers);
      interaction.onAnswer(requestId, answers);
    };
    const skip = (): void => {
      lastAnswers.current.delete(requestId);
      interaction.onDismiss(requestId);
    };
    return {
      requestId,
      ...(pending.toolUseId === undefined
        ? {}
        : { toolUseId: pending.toolUseId }),
      questions: pending.questions,
      busy: status?.busy ?? null,
      errorKind: status?.errorKind ?? null,
      locked: false,
      ...(interaction.disconnected || interaction.disabled
        ? { readOnlyHint: REMOTE_CONTROL_QUESTION_DISCONNECTED_HINT }
        : {}),
      onAnswer: answer,
      onSkip: skip,
      onRetry: (): void => {
        const answers = lastAnswers.current.get(requestId);
        if (status?.errorKind === 'submit' && answers) answer(answers);
        else if (status?.errorKind === 'dismiss') skip();
      },
    };
  }, [interaction]);
  return secretQuestion ?? question;
}
