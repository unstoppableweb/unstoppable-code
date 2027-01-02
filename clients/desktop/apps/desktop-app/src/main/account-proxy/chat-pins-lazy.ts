import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  buildChatSessionKey,
  getActiveChatIds,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import type { AccountProxyDirectBlocker } from '@canopy/desktop-shared/types/account-proxy';
import {
  resolveNavigationWorkOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import { isProviderNativelyAuthenticatedForRouting } from '../auth/provider-auth-state';
import { getModelGatewayRequirementForOwner } from '../lib/model-gateway-state';
import { daemonAccountProxy } from '../lib/daemon-account-proxy-route';
import { logMainProcessInfo } from '../lib/main-process-logging';
import type * as ChatPins from './chat-pins';
import {
  daemonChatTurnActive,
  subscribeDaemonChatTurns,
} from './daemon-chat-turns';
import { canResumeAccountProxyChat } from './quota-recovery';
import {
  accountProxyConnectionRouting,
  getAccountProxyPinSnapshot,
  getAccountProxyStatus,
  readAccountProxyCredentialModels,
  setAccountProxyCredentialPrefix,
  accountProxyRoutesHarnessNow,
  setAccountProxyRouteFactsReader,
} from './service';

export type ChatPinsModule = typeof ChatPins;

function isChatPins(value: unknown): value is ChatPinsModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'setChatPinsIo' in value &&
    typeof value.setChatPinsIo === 'function'
  );
}

let loaded: ChatPinsModule | undefined;

let nativeSignInChats: ReadonlySet<string> = new Set();

export function accountProxyChatUsesNativeSignIn(
  harness: 'claude' | 'codex',
  sessionKey: string,
): boolean {
  return (
    harness === 'claude' &&
    nativeSignInChats.has(sessionKey) &&
    accountProxyRoutesHarnessNow('claude') === true
  );
}

export async function prepareAccountProxyChatRoutes(
  harness: 'claude' | 'codex',
): Promise<void> {
  if (harness !== 'claude') return;
  const routes =
    accountProxyRoutesHarnessNow('claude') ??
    (await accountProxyConnectionRouting('claude')) !== null;
  if (!routes) return;
  await chatPins()
    .loadAccountProxyChatRoutes()
    .catch(() => {
      throw new Error(
        "Couldn't read this computer's chat account choices, so nothing was sent. Try again; if it keeps failing, restart the app.",
      );
    });
}

async function nativeSignInBlocker(
  chat: { projectId: string; worktreeId: string; chatId: string },
  model: string | undefined,
): Promise<AccountProxyDirectBlocker | null> {
  const owner =
    (await resolveSessionWorkOwner(chat)) ??
    (await resolveNavigationWorkOwner());
  const gateway = await getModelGatewayRequirementForOwner(
    owner,
    'accountProxyNativeSignIn',
  );
  if (gateway.kind !== 'unrestricted') return 'organization-gateway';
  if (resolveGatewayModelEntry(model)?.gatewayOnly === true) return 'model';
  return (await isProviderNativelyAuthenticatedForRouting(
    'claude',
    'account-proxy-native-sign-in',
  ))
    ? null
    : 'signed-out';
}

export function chatPins(): ChatPinsModule {
  if (loaded) return loaded;
  const built: unknown = createRequire(__filename)(
    join(__dirname, 'chat-pins'),
  );
  if (!isChatPins(built)) throw new Error('Account pins are unavailable.');
  built.setChatPinsIo({
    daemon: daemonAccountProxy,
    connectionRouting: accountProxyConnectionRouting,
    pinSnapshot: getAccountProxyPinSnapshot,
    readStatus: getAccountProxyStatus,
    credentialModels: readAccountProxyCredentialModels,
    setCredentialPrefix: setAccountProxyCredentialPrefix,
    canResume: canResumeAccountProxyChat,
    chatKey: buildChatSessionKey,
    log: logMainProcessInfo,
    turnActive: (chat) =>
      getActiveChatIds(chat.projectId, chat.worktreeId).includes(chat.chatId) ||
      daemonChatTurnActive(
        buildChatSessionKey(chat.projectId, chat.worktreeId, chat.chatId),
      ),
    publishNativeSignInChats: (keys) => {
      nativeSignInChats = keys;
    },
    nativeSignInBlocker,
  });
  setAccountProxyRouteFactsReader(built.parseAccountProxyRouteFacts);
  subscribeChatSessionActivity(() => built.applyEndedReplyChoices());
  subscribeDaemonChatTurns(() => built.applyEndedReplyChoices());
  return (loaded = built);
}
