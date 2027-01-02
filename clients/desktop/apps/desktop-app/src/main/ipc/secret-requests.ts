import { isOwnAppWindowMainFrame } from '../bots/local-person-sender';
import { secretForm } from '../agent-secrets/daemon-broker';
import type { SendableBrowserWindow } from '../lib/window-send';
import { z } from 'zod';
import {
  AGENT_SECRET_NAME_PATTERN,
  AGENT_SECRET_VALUE_MAX_LENGTH,
} from '@canopy/protocol/agent-secrets';
import {
  IPC_CHANNELS,
  type AgentSecretsActionResponse,
  type AgentSecretsChatScope,
  type AgentSecretsListResponse,
  type SecretRequestSettleResponse,
} from '@canopy/desktop-shared/types';
import {
  declineSecretRequest,
  submitSecretRequest,
} from '../agent-secrets/request-secrets';
import { startChatSecretExpirySweep } from '../agent-secrets/lifecycle';
import { sweepStaleAmbientSecretEnv } from '../agent-secrets/ambient-env';
import {
  listChatSecrets,
  restartChatForSecrets,
  revokeChatSecret,
  startChatSecretNotifications,
} from '../agent-secrets/secrets-chip';
import { startChatSecretGuardFeed } from '../agent-secrets/daemon-guard-feed';
import { storePastedSecret } from '../agent-secrets/pasted-secrets';
import { validateId } from '../lib/validation';
import { sendToAllWindows } from '../lib/window-send';
import { isOutboundMessageBlocked } from '../lib/web-contents-send';
import type { AgentSecretsChangedEvent } from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';

const secretName = z.string().regex(AGENT_SECRET_NAME_PATTERN);

const submitSchema = z.strictObject({
  requestId: z.uuid(),
  values: z
    .record(secretName, z.string().min(1).max(AGENT_SECRET_VALUE_MAX_LENGTH))
    .refine((values) => Object.keys(values).length <= 10),
  useHeld: z.array(secretName).max(10),
});

const declineSchema = z.strictObject({ requestId: z.uuid() });

const chatScopeSchema = z.strictObject({
  projectId: z.string(),
  worktreeId: z.string(),
  chatId: z.string(),
});
const revokeSchema = chatScopeSchema.extend({ name: secretName });
const storePastedSchema = chatScopeSchema.extend({
  name: secretName,
  value: z
    .string()
    .max(AGENT_SECRET_VALUE_MAX_LENGTH)
    .refine((value) => value.trim().length > 0),
});

function chatScope<T extends AgentSecretsChatScope>(
  value: unknown,
  schema: z.ZodType<T>,
): T | null {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return null;
  try {
    validateId(parsed.data.projectId, 'projectId');
    validateId(parsed.data.worktreeId, 'worktreeId');
    validateId(parsed.data.chatId, 'chatId');
  } catch {
    return null;
  }
  return parsed.data;
}

export function notifyAgentSecretsChanged(
  event: AgentSecretsChangedEvent,
): void {
  sendToAllWindows(IPC_CHANNELS.agentSecretsChanged, event);
  if (
    event.valuesChanged &&
    isOutboundMessageBlocked(IPC_CHANNELS.agentSecretsChanged, [event])
  )
    sendToAllWindows(IPC_CHANNELS.agentSecretsChanged, {
      projectId: '',
      worktreeId: '',
      chatId: '',
      valuesChanged: true,
    });
}

export function registerSecretRequestHandlers(
  getMainWindow: () => SendableBrowserWindow | null,
): void {
  startChatSecretExpirySweep();
  startChatSecretGuardFeed();
  const answeringWindows = (
    requestId: string,
  ): Array<SendableBrowserWindow | null> => [
    secretForm(requestId)?.window ?? null,
    getMainWindow(),
  ];
  registerIpcHandler(
    IPC_CHANNELS.secretRequestSubmit,
    (event, value: unknown): Promise<SecretRequestSettleResponse> => {
      const request = submitSchema.safeParse(value);
      if (
        !request.success ||
        !isOwnAppWindowMainFrame(
          event,
          answeringWindows(request.data.requestId),
        )
      )
        return Promise.resolve({
          accepted: false,
          error: 'Check the secrets and try again.',
        });
      return submitSecretRequest(request.data);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.secretRequestDecline,
    (event, value: unknown): Promise<SecretRequestSettleResponse> => {
      const request = declineSchema.safeParse(value);
      if (
        !request.success ||
        !isOwnAppWindowMainFrame(
          event,
          answeringWindows(request.data.requestId),
        )
      )
        return Promise.resolve({ accepted: false, error: 'Unknown request.' });
      return declineSecretRequest(request.data.requestId);
    },
  );
  void sweepStaleAmbientSecretEnv();
  startChatSecretNotifications(notifyAgentSecretsChanged);
  registerIpcHandler(
    IPC_CHANNELS.agentSecretsList,
    (_event, value: unknown): Promise<AgentSecretsListResponse> => {
      const scope = chatScope(value, chatScopeSchema);
      if (!scope) return Promise.resolve({ secrets: [], ambient: 'none' });
      return listChatSecrets(scope);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentSecretsRevoke,
    (_event, value: unknown): Promise<AgentSecretsActionResponse> => {
      const request = chatScope(value, revokeSchema);
      if (!request)
        return Promise.resolve({ ok: false, error: 'Unknown secret.' });
      return revokeChatSecret(request);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentSecretsRestart,
    (event, value: unknown): Promise<AgentSecretsActionResponse> => {
      const scope = chatScope(value, chatScopeSchema);
      if (!scope || !isOwnAppWindowMainFrame(event, [getMainWindow()]))
        return Promise.resolve({ ok: false, error: 'Unknown chat.' });
      return restartChatForSecrets(scope);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentSecretsStorePasted,
    (_event, value: unknown): Promise<AgentSecretsActionResponse> => {
      const request = chatScope(value, storePastedSchema);
      if (!request)
        return Promise.resolve({
          ok: false,
          error: "Couldn't keep the secret. Check its name and length.",
        });
      return storePastedSecret(request);
    },
  );
}
