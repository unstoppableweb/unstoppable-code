import type {
  AgentSecretStorePastedRequest,
  AgentSecretsActionResponse,
} from '@canopy/desktop-shared/types';
import { settleAmbientSecretEnv } from './ambient-env';
import { getChatSecretStore, type ChatSecretScope } from './chat-secret-store';

async function chatIsOpen(scope: ChatSecretScope): Promise<boolean> {
  const { getActiveDesktopRuntimeIfAccepting } =
    await import('../canopy-runtime/desktop-runtime');
  const port = getActiveDesktopRuntimeIfAccepting()?.daemonChatStatePort;
  if (!port) throw new Error('The open chats could not be read.');
  const { tabsFile } = await port.getState({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
  return tabsFile.tabs.some(({ id }) => id === scope.chatId);
}

export async function storePastedSecret(
  request: AgentSecretStorePastedRequest,
): Promise<AgentSecretsActionResponse> {
  const scope: ChatSecretScope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  const refused = {
    ok: false,
    error: "Couldn't keep the secret. Try again.",
  } as const;
  const store = getChatSecretStore();
  try {
    if (!(await chatIsOpen(scope))) return refused;
    const undo = await store.put(scope, { [request.name]: request.value });
    if (!(await chatIsOpen(scope).catch(() => false))) {
      await undo().catch(() => undefined);
      await settleAmbientSecretEnv(scope);
      return refused;
    }
  } catch {
    return refused;
  }
  await settleAmbientSecretEnv(scope);
  void store.audit({
    event: 'provided',
    scope,
    names: [request.name],
    sources: { [request.name]: 'entered' },
    reason: 'pasted',
  });
  return { ok: true };
}
