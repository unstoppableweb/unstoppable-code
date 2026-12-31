'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { RemoteControlAskUserQuestionState } from '@canopy/protocol/remote-control/shell';
import type { SecretRequestPromptSubmission } from '@canopy/ui-shared/components/chat/SecretRequestPrompt';
import { useBrandOptional } from '@/components/brand-provider';
import { useSelectedDirectComputerClient } from '@/components/chat/direct-remote-control-provider';
import type {
  ChatInputQuestion,
  ChatInputSecretRequest,
} from '@/components/remote-control/chat/chat-input';
import {
  useDirectComposerClient,
  useDirectSecretRequestSupport,
} from '@/components/remote-control/chat/direct-composer-client';
import {
  forgetSecretRequest,
  isSecretRequestAnswered,
  markSecretRequestAnswered,
  rememberSecretRequest,
  rememberedSecretRequest,
  subscribeRememberedSecretRequests,
} from '@/lib/remote-control/remembered-secret-requests';
import {
  PAIRED_SECRET_OTHER_TAB_HINT,
  PAIRED_SECRET_UNREADABLE_HINT,
  isPairedSecretUnsupported,
  pairedSecretFailureMessage,
  pairedSecretRequestOf,
  pairedSecretUpdateHint,
} from '@/lib/remote-control/paired-secret-request';

export interface PairedSecretTarget {
  readonly workspaceLocalId: string | undefined;
  readonly chatId: string | null | undefined;
  readonly offline: boolean;
}

type SecretSend =
  | { readonly action: 'provide' | 'decline'; readonly state: 'sending' }
  | {
      readonly action: 'provide' | 'decline';
      readonly state: 'failed';
      readonly message: string;
      readonly settled?: 'ended' | 'answered';
    }
  | { readonly state: 'unsupported' }
  | { readonly state: 'accepted' };

type SettleArgs =
  | {
      readonly action: 'provide';
      readonly values: Record<string, string>;
      readonly useHeld: string[];
    }
  | { readonly action: 'decline' };

export function usePairedSecretQuestion(
  pending: RemoteControlAskUserQuestionState | undefined,
  target: PairedSecretTarget | undefined,
): ChatInputQuestion | null {
  const client = useDirectComposerClient();
  const support = useDirectSecretRequestSupport();
  const appName = useBrandOptional()?.displayName ?? 'the desktop app';
  const computerName = useSelectedDirectComputerClient().selection?.name;
  const [sends, setSends] = useState<Readonly<Record<string, SecretSend>>>({});
  const chatId = target?.chatId ?? null;
  const live =
    pending !== undefined && pairedSecretRequestOf(pending.questions) !== null
      ? pending
      : undefined;
  const offline = target?.offline === true;
  const remembered = useSyncExternalStore(
    subscribeRememberedSecretRequests,
    () => (chatId === null ? undefined : rememberedSecretRequest(chatId)),
    () => undefined,
  );
  useEffect(() => {
    if (chatId === null) return;
    if (live !== undefined) rememberSecretRequest(chatId, live);
    else if (!offline) forgetSecretRequest(chatId);
  }, [chatId, live, offline]);
  const shown = live ?? (offline ? remembered : undefined);
  const answered = useSyncExternalStore(
    subscribeRememberedSecretRequests,
    () =>
      chatId !== null &&
      shown !== undefined &&
      isSecretRequestAnswered(chatId, shown.requestId),
    () => false,
  );

  return useMemo(() => {
    if (shown === undefined || target === undefined || answered) return null;
    const request = pairedSecretRequestOf(shown.questions);
    if (request === null) return null;
    const { requestId } = shown;
    const send = sends[requestId];
    if (send?.state === 'accepted') return null;
    const { workspaceLocalId } = target;
    const settle = (args: SettleArgs): void => {
      if (client === null || workspaceLocalId === undefined) return;
      const { action } = args;
      setSends((current) => ({
        ...current,
        [requestId]: { action, state: 'sending' },
      }));
      const sent =
        args.action === 'provide'
          ? client.command('chat.secretRequest.settle', {
              workspaceLocalId,
              action: 'provide',
              requestId,
              values: args.values,
              useHeld: args.useHeld,
            })
          : client.command('chat.secretRequest.settle', {
              workspaceLocalId,
              action: 'decline',
              requestId,
            });
      void sent.then(
        (result) => {
          if (result.accepted && target.chatId)
            markSecretRequestAnswered(target.chatId, requestId);
          setSends((current) => {
            if (result.accepted)
              return { ...current, [requestId]: { state: 'accepted' } };
            return {
              ...current,
              [requestId]: {
                action,
                state: 'failed',
                message:
                  result.error ??
                  (action === 'decline'
                    ? "Couldn't decline. The request is still waiting."
                    : "Couldn't send the secrets."),
                ...(result.reason === undefined
                  ? {}
                  : { settled: result.reason }),
              },
            };
          });
        },
        (error: unknown) =>
          setSends((current) => ({
            ...current,
            [requestId]: isPairedSecretUnsupported(error)
              ? { state: 'unsupported' }
              : {
                  action,
                  state: 'failed',
                  message: pairedSecretFailureMessage(error),
                },
          })),
      );
    };

    const readOnlyHint =
      request === 'invalid'
        ? PAIRED_SECRET_UNREADABLE_HINT
        : offline
          ? undefined
          : client === null || workspaceLocalId === undefined
            ? PAIRED_SECRET_UNREADABLE_HINT
            : support === 'unsupported' || send?.state === 'unsupported'
              ? pairedSecretUpdateHint(appName, computerName)
              : support === 'other-tab'
                ? PAIRED_SECRET_OTHER_TAB_HINT
                : undefined;
    const form = request === 'invalid' ? null : request;
    const secretRequest: ChatInputSecretRequest = {
      agentName: form?.agentName ?? 'The agent',
      reason: form?.reason ?? '',
      items: form?.items ?? [],
      accessMode: form?.accessMode ?? 'ask',
      storage: form?.storage ?? 'encrypted',
      computerOffline: offline && readOnlyHint === undefined,
      ...(computerName === undefined ? {} : { computerName }),
      busy:
        send?.state === 'sending'
          ? send.action === 'decline'
            ? 'decline'
            : 'submit'
          : null,
      errorKind:
        send?.state === 'failed'
          ? send.action === 'decline'
            ? 'decline'
            : 'submit'
          : null,
      ...(send?.state === 'failed' ? { errorMessage: send.message } : {}),
      ...(send?.state === 'failed' && send.settled !== undefined
        ? { settled: send.settled }
        : {}),
      onSubmit: ({ values, useHeld }: SecretRequestPromptSubmission): void =>
        settle({
          action: 'provide',
          values: { ...values },
          useHeld: [...useHeld],
        }),
      onDecline: (): void => settle({ action: 'decline' }),
    };
    const unused = (): void => undefined;
    return {
      requestId,
      ...(shown.toolUseId === undefined ? {} : { toolUseId: shown.toolUseId }),
      questions: shown.questions,
      busy: null,
      errorKind: null,
      locked: false,
      ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
      onAnswer: unused,
      onSkip: unused,
      onRetry: unused,
      secretRequest,
    };
  }, [
    shown,
    answered,
    target,
    sends,
    client,
    support,
    appName,
    computerName,
    offline,
  ]);
}
