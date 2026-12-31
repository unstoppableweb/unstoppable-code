import { useCallback, useState, type JSX } from 'react';
import type {
  McpSecretRequest,
  SecretRequestSettleResponse,
} from '@canopy/desktop-shared/types';
import {
  SecretRequestPrompt,
  type SecretRequestPromptSubmission,
} from '@canopy/ui-shared/components/chat/SecretRequestPrompt';
import { useChatSurfaceScope } from '@/stores/chat/surface-store';
import { chatBackendFor } from '@/stores/chat/backend';
import { toAppError } from '@canopy/protocol/app-errors';

export interface SecretRequestComposerPromptProps {
  readonly requestId: string;
  readonly request: McpSecretRequest;
  readonly chatId: string;
  readonly projectId: string;
  readonly onDeliveryChange: (requestId: string, retained: boolean) => void;
  readonly onClose: () => void;
  readonly readOnlyHint?: string;
}

export function SecretRequestComposerPrompt({
  requestId,
  request,
  chatId,
  projectId,
  onDeliveryChange,
  onClose,
  readOnlyHint,
}: SecretRequestComposerPromptProps): JSX.Element {
  const disconnected = useChatSurfaceScope()?.disconnected === true;
  const [busy, setBusy] = useState<'submit' | 'decline' | null>(null);
  const [errorKind, setErrorKind] = useState<'submit' | 'decline' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | undefined>();
  const [settled, setSettled] = useState<'ended' | 'answered' | undefined>();

  const settle = useCallback(
    (
      kind: 'submit' | 'decline',
      send: () => Promise<SecretRequestSettleResponse>,
    ): void => {
      if (readOnlyHint !== undefined) return;
      setBusy(kind);
      setErrorKind(null);
      setErrorMessage(undefined);
      onDeliveryChange(requestId, true);
      void send()
        .then((response) => {
          if (!response.accepted) {
            setErrorKind(kind);
            setErrorMessage(response.error);
            setSettled(response.reason);
          }
        })
        .catch((error: unknown) => {
          const failure = toAppError(error);
          setErrorKind(kind);
          if (failure?.kind === 'external')
            setErrorMessage("Couldn't reach this chat.");
        })
        .finally(() => {
          onDeliveryChange(requestId, false);
          setBusy(null);
        });
    },
    [onDeliveryChange, readOnlyHint, requestId],
  );

  const submit = useCallback(
    (submission: SecretRequestPromptSubmission): void =>
      settle('submit', () =>
        chatBackendFor({ projectId }).secretRequests.submit({
          chatId,
          requestId,
          values: submission.values,
          useHeld: submission.useHeld,
        }),
      ),
    [chatId, projectId, requestId, settle],
  );

  const decline = useCallback(
    (): void =>
      settle('decline', () =>
        chatBackendFor({ projectId }).secretRequests.decline({
          chatId,
          requestId,
        }),
      ),
    [chatId, projectId, requestId, settle],
  );

  return (
    <SecretRequestPrompt
      key={requestId}
      agentName={request.agentName}
      reason={request.reason}
      items={request.secrets}
      accessMode={request.accessMode}
      storage={request.storage}
      busy={busy}
      errorKind={errorKind}
      {...(errorMessage !== undefined ? { errorMessage } : {})}
      {...(settled !== undefined ? { settled } : {})}
      {...(readOnlyHint !== undefined ? { readOnlyHint } : {})}
      disconnected={disconnected}
      onSubmit={submit}
      onDecline={decline}
      onClose={onClose}
    />
  );
}
