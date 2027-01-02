import { useCallback, useEffect, useState } from 'react';
import type {
  AgentSecretSummary,
  AgentSecretsChatScope,
  AgentSecretsListResponse,
} from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import { localChatBackend } from '@/stores/chat/backend';

const EMPTY: AgentSecretsListResponse = { secrets: [], ambient: 'none' };

function sameScope(
  a: AgentSecretsChatScope,
  b: AgentSecretsChatScope,
): boolean {
  return (
    a.projectId === b.projectId &&
    a.worktreeId === b.worktreeId &&
    a.chatId === b.chatId
  );
}

const REVOKE_FAILED = "Couldn't revoke the secret. Try again.";

export interface ComposerAgentSecrets {
  readonly state: {
    readonly secrets: readonly Pick<
      AgentSecretSummary,
      'name' | 'scope' | 'lastUsedAt'
    >[];
    readonly ambient: AgentSecretsListResponse['ambient'];
  };
  readonly revoke: (name: string) => Promise<string | undefined>;
  readonly restart: () => Promise<void>;
  readonly refresh?: () => void;
}

export interface ChatAgentSecrets extends ComposerAgentSecrets {
  readonly state: AgentSecretsListResponse;
}

export function useChatAgentSecrets(
  scope: AgentSecretsChatScope | undefined,
): ChatAgentSecrets {
  const [state, setState] = useState<AgentSecretsListResponse>(EMPTY);
  const projectId = scope?.projectId;
  const worktreeId = scope?.worktreeId;
  const chatId = scope?.chatId;

  useEffect(() => {
    setState(EMPTY);
    if (!projectId || !worktreeId || !chatId) return undefined;
    const target = { projectId, worktreeId, chatId };
    const chat = localChatBackend().chat;
    let cancelled = false;
    let generation = 0;
    const load = (): void => {
      const current = (generation += 1);
      void chat
        .listAgentSecrets(target)
        .then((next) => {
          if (!cancelled && current === generation) {
            setState((previous) =>
              JSON.stringify(previous) === JSON.stringify(next)
                ? previous
                : next,
            );
          }
        })
        .catch((error: unknown) => {
          toAppError(error);
        });
    };
    load();
    const stop = chat.onAgentSecretsChanged((changed) => {
      if (sameScope(changed, target)) load();
    });
    return (): void => {
      cancelled = true;
      stop();
    };
  }, [projectId, worktreeId, chatId]);

  const revoke = useCallback(
    async (name: string): Promise<string | undefined> => {
      if (!projectId || !worktreeId || !chatId) return REVOKE_FAILED;
      return localChatBackend()
        .chat.revokeAgentSecret({ projectId, worktreeId, chatId, name })
        .then((response) =>
          response.ok ? undefined : (response.error ?? REVOKE_FAILED),
        )
        .catch((error: unknown): string => {
          toAppError(error);
          return REVOKE_FAILED;
        });
    },
    [projectId, worktreeId, chatId],
  );
  const restart = useCallback(async (): Promise<void> => {
    if (!projectId || !worktreeId || !chatId) return;
    await localChatBackend()
      .chat.restartForAgentSecrets({ projectId, worktreeId, chatId })
      .catch((error: unknown) => {
        toAppError(error);
      });
  }, [projectId, worktreeId, chatId]);

  return { state, revoke, restart };
}
