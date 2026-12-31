'use client';

import { useMemo, useSyncExternalStore } from 'react';
import type { RemoteControlAskUserQuestionState } from '@canopy/protocol/remote-control/shell';
import type { ChatInputQuestion } from '@/components/remote-control/chat/chat-input';
import {
  cloudInteractionStore,
  questionAnswerOf,
  type CloudChatInteractionState,
  type CloudInteractionStore,
} from '@/lib/cloud-client/cloud-interaction-store';
import { useBrowserAgentSecretRequests } from '@/lib/cloud-client/agent-secret-requests';
import {
  CLOUD_SECRET_REQUEST_AGENT_NAME,
  secretRequestAsQuestions,
  type CloudChatInteraction,
} from '@/lib/cloud/agent-interaction-wire';

export function composerQuestionStates(
  question: ChatInputQuestion | null | undefined,
): RemoteControlAskUserQuestionState[] {
  if (!question) return [];
  return [
    {
      requestId: question.requestId,
      ...(question.toolUseId === undefined
        ? {}
        : { toolUseId: question.toolUseId }),
      questions: [...question.questions],
      answered: false,
    },
  ];
}

export const CLOUD_QUESTION_READ_ONLY_HINT =
  'Only people who can send messages in this chat can answer.';

export function useCloudComposerQuestion(
  chatId: string | undefined,
  store: CloudInteractionStore = cloudInteractionStore,
): ChatInputQuestion | null {
  const enabled = useBrowserAgentSecretRequests();
  const state = useSyncExternalStore(
    store.subscribe,
    () => (chatId === undefined ? null : store.get(chatId)),
    () => null,
  );
  return useMemo(() => {
    const current = state?.interactions.find(
      (item) => !state.hidden.includes(item.id),
    );
    if (chatId === undefined || !state || current === undefined) return null;
    if (current.kind === 'secret_request')
      return secretRequestQuestion(chatId, current, state, store, enabled);
    if (current.kind !== 'question') return null;
    const send = state.sends[current.id];
    const kind = send?.answer.kind === 'dismiss' ? 'dismiss' : 'answer';
    const respond = (
      answer: Parameters<CloudInteractionStore['respond']>[2],
    ): void => {
      void store.respond(chatId, current.id, answer);
    };
    return {
      requestId: current.id,
      ...(current.toolCallId === null ? {} : { toolUseId: current.toolCallId }),
      questions: current.questions,
      busy: send?.state === 'sending' ? kind : null,
      errorKind:
        send === undefined || send.state === 'sending'
          ? null
          : kind === 'dismiss'
            ? 'dismiss'
            : 'submit',
      locked: send?.state === 'failed',
      ...(state.canAnswerQuestions
        ? {}
        : { readOnlyHint: CLOUD_QUESTION_READ_ONLY_HINT }),
      onAnswer: (answers): void =>
        respond(questionAnswerOf(current.questions, answers)),
      onSkip: (): void => respond({ kind: 'dismiss' }),
      onRetry: (): void => {
        if (send) respond(send.answer);
      },
    };
  }, [chatId, state, store, enabled]);
}

export const CLOUD_SECRET_REQUEST_SIGN_IN_HINT = 'Log in to provide secrets.';
export const CLOUD_SECRET_REQUEST_UNAVAILABLE_HINT =
  "Secret requests aren't available for your account yet.";

function secretRequestQuestion(
  chatId: string,
  current: Extract<CloudChatInteraction, { kind: 'secret_request' }>,
  state: CloudChatInteractionState,
  store: CloudInteractionStore,
  enabled: boolean,
): ChatInputQuestion {
  const send = state.secretSends[current.id];
  const readOnlyHint = !state.canAnswerQuestions
    ? CLOUD_QUESTION_READ_ONLY_HINT
    : !state.canApprove
      ? CLOUD_SECRET_REQUEST_SIGN_IN_HINT
      : !enabled
        ? CLOUD_SECRET_REQUEST_UNAVAILABLE_HINT
        : undefined;
  const busy =
    send?.state === 'sending'
      ? send.action === 'decline'
        ? 'decline'
        : 'submit'
      : null;
  const errorKind =
    send === undefined || send.state === 'sending'
      ? null
      : send.action === 'decline'
        ? 'decline'
        : 'submit';
  const unused = (): void => undefined;
  return {
    requestId: current.id,
    ...(current.toolCallId === null ? {} : { toolUseId: current.toolCallId }),
    questions: secretRequestAsQuestions(current),
    busy: null,
    errorKind: null,
    locked: false,
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
    onAnswer: unused,
    onSkip: unused,
    onRetry: unused,
    secretRequest: {
      agentName: CLOUD_SECRET_REQUEST_AGENT_NAME,
      reason: current.reason,
      items: current.secrets,
      busy,
      errorKind,
      ...(send?.message === undefined ? {} : { errorMessage: send.message }),
      onSubmit: ({ values }): void => {
        void store.submitSecrets(chatId, current.id, {
          action: 'provide',
          values,
        });
      },
      onDecline: (): void => {
        void store.submitSecrets(chatId, current.id, { action: 'decline' });
      },
    },
  };
}
