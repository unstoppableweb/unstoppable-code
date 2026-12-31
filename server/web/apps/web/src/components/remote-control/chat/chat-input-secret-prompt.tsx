'use client';

import type { JSX } from 'react';
import { SecretRequestPrompt } from '@canopy/ui-shared/components/chat/SecretRequestPrompt';
import type { ChatInputQuestion, ChatInputSecretRequest } from './chat-input';

export function ChatInputSecretPrompt({
  question,
  secretRequest,
  onClose,
}: {
  readonly question: ChatInputQuestion;
  readonly secretRequest: ChatInputSecretRequest;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <SecretRequestPrompt
      key={question.requestId}
      agentName={secretRequest.agentName}
      reason={secretRequest.reason}
      items={secretRequest.items}
      accessMode={secretRequest.accessMode ?? 'cloud'}
      storage={secretRequest.storage ?? 'encrypted'}
      computerOffline={secretRequest.computerOffline === true}
      {...(secretRequest.computerName === undefined
        ? {}
        : { computerName: secretRequest.computerName })}
      busy={secretRequest.busy}
      errorKind={secretRequest.errorKind}
      {...(secretRequest.errorMessage === undefined
        ? {}
        : { errorMessage: secretRequest.errorMessage })}
      {...(secretRequest.settled === undefined
        ? {}
        : { settled: secretRequest.settled })}
      {...(question.readOnlyHint === undefined
        ? {}
        : { readOnlyHint: question.readOnlyHint })}
      onSubmit={secretRequest.onSubmit}
      onDecline={secretRequest.onDecline}
      onClose={onClose}
    />
  );
}
