import type {
  AgentSecretsActionResponse,
  AgentSecretsChangedEvent,
  AgentSecretsChatScope,
  AgentSecretsListResponse,
  ChatTabMetadataPatch,
} from '@canopy/desktop-shared/types';
import { registerDaemonChatCommitStep } from '../canopy-runtime/daemon-chat-commits';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  ambientSecretEnvStatus,
  restartForAmbientSecrets,
  settleAmbientSecretEnv,
  subscribeAmbientSecretEnvStatus,
} from './ambient-env';
import { getChatSecretStore, type ChatSecretScope } from './chat-secret-store';

function scopeOf(request: AgentSecretsChatScope): ChatSecretScope {
  return {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
}

export async function listChatSecrets(
  request: AgentSecretsChatScope,
): Promise<AgentSecretsListResponse> {
  const scope = scopeOf(request);
  try {
    const [secrets, ambient] = await Promise.all([
      getChatSecretStore().describe(scope),
      ambientSecretEnvStatus(scope),
    ]);
    return {
      secrets: secrets.map((secret) => ({
        name: secret.name,
        scope: 'chat',
        createdAt: secret.createdAt,
        expiresAt: secret.expiresAt,
        ...(secret.lastUsedAt !== undefined
          ? { lastUsedAt: secret.lastUsedAt }
          : {}),
        storage: secret.storage,
      })),
      ambient,
    };
  } catch {
    logMainProcessWarn("[agent-secrets] Couldn't list a chat's secrets");
    return { secrets: [], ambient: 'none' };
  }
}

export async function revokeChatSecret(
  request: AgentSecretsChatScope & { name: string },
): Promise<AgentSecretsActionResponse> {
  const scope = scopeOf(request);
  const store = getChatSecretStore();
  let removed: string[];
  try {
    removed = await store.remove(scope, [request.name]);
  } catch {
    return { ok: false, error: "Couldn't revoke the secret. Try again." };
  }
  if (removed.length)
    await store.audit({
      event: 'revoked',
      scope,
      names: removed,
      reason: 'person',
    });
  if (!(await settleAmbientSecretEnv(scope, request.name)))
    return {
      ok: false,
      error:
        "Revoked, but this chat's commands may still read it until the chat stops. Stop the chat to be sure.",
    };
  return { ok: true };
}

export async function restartChatForSecrets(
  request: AgentSecretsChatScope,
): Promise<AgentSecretsActionResponse> {
  return (await restartForAmbientSecrets(scopeOf(request)))
    ? { ok: true }
    : { ok: false, error: 'Nothing to restart in this chat.' };
}

const SETTINGS_BEHIND_THE_STATE: ReadonlySet<string> = new Set<
  keyof ChatTabMetadataPatch
>([
  'approvalMode',
  'executionContext',
  'model',
  'planMode',
  'providerType',
  'sessionApprovalRules',
]);

let stopNotifications: (() => void) | null = null;

export function startChatSecretNotifications(
  send: (event: AgentSecretsChangedEvent) => void,
): void {
  if (stopNotifications) return;
  const forward = (scope: ChatSecretScope, valuesChanged: boolean): void => {
    try {
      send({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
        valuesChanged,
      });
    } catch {
      logMainProcessWarn("[agent-secrets] Couldn't notify a chat's secrets");
    }
  };
  stopNotifications = getChatSecretStore().subscribe((scope, change) =>
    forward(scope, change === 'values' || change === 'redaction'),
  );
  const stopStore = stopNotifications;
  const stopAmbient = subscribeAmbientSecretEnvStatus((scope) =>
    forward(scope, false),
  );
  const stopSettings = registerDaemonChatCommitStep({
    name: 'chat secrets state',
    onCommit: ({ workspaceId: projectId, worktreeId, event }): void => {
      for (const change of event.changes)
        if (change.type === 'tab.upserted')
          forward({ projectId, worktreeId, chatId: change.tab.id }, false);
        else if (
          change.type === 'tab.metadata_patched' &&
          Object.keys(change.patch).some((field) =>
            SETTINGS_BEHIND_THE_STATE.has(field),
          )
        )
          forward({ projectId, worktreeId, chatId: change.tabId }, false);
    },
  });
  stopNotifications = (): void => {
    stopStore();
    stopAmbient();
    stopSettings();
  };
}
