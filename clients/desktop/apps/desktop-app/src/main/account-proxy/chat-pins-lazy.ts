/**
 * Main's one way to the per-chat account pins (CAN-10365): `chat-pins.ts`
 * and `pin-routes.ts`, built as `out/main/chat-pins.js` and loaded on first
 * use, so they stay out of main's bundle. `check:main-bundle-eviction`
 * refuses a static import of either (MAIN_BUNDLE_FORBIDDEN_INPUTS).
 *
 * The built file holds its own pins cache and route reads, so it must stay
 * one instance: main's stateful modules (the proxy service, paths, atomic
 * writes, logging) go in through `setChatPinsIo` rather than being bundled
 * into it again. `require` is synchronous, so two calls can't both start a
 * load; a load that throws keeps nothing, so the next call loads again.
 */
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
import { writeFileAtomically } from '../lib/atomic-file';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { getAccountProxyChatPinsPath } from '../lib/paths';
import type * as ChatPins from './chat-pins';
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

/**
 * The chats that use the device's own Claude sign-in instead of the proxy
 * (CAN-10320), as the built module last loaded or saved them. Synchronous,
 * for the session registry's routing signature.
 */
let nativeSignInChats: ReadonlySet<string> = new Set();

/**
 * Whether a Claude chat's session should start on the device's own Claude
 * login: it chose it, and the proxy routes Claude on this device now. With
 * the proxy off, every chat uses its usual billing and the choice waits.
 *
 * Precondition: {@link prepareAccountProxyChatRoutes} has run in the same
 * flow (the session registry runs it before matching or creating a session,
 * and billing before a helper or delegated run). Until then the copy is
 * empty and this reads false. The route decision itself never depends on
 * it: routing.ts reads the file.
 */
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

/**
 * Loads the chats' choices before a Claude session is matched or created,
 * or a helper or delegated run is billed, so
 * {@link accountProxyChatUsesNativeSignIn} is current. Only while the proxy
 * routes Claude; reading that setting also fills the settings
 * `accountProxyRoutesHarnessNow` reads.
 */
export async function prepareAccountProxyChatRoutes(
  harness: 'claude' | 'codex',
): Promise<void> {
  if (harness !== 'claude') return;
  const routes =
    accountProxyRoutesHarnessNow('claude') ??
    (await accountProxyConnectionRouting('claude')) !== null;
  if (!routes) return;
  // Fails closed: whether the chat chose its Claude login is unknown, so its
  // work isn't started or billed on a guess.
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
  // False only for a confirmed sign-out; an inconclusive probe reads true.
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
    connectionRouting: accountProxyConnectionRouting,
    pinSnapshot: getAccountProxyPinSnapshot,
    readStatus: getAccountProxyStatus,
    credentialModels: readAccountProxyCredentialModels,
    setCredentialPrefix: setAccountProxyCredentialPrefix,
    canResume: canResumeAccountProxyChat,
    chatKey: buildChatSessionKey,
    pinsPath: getAccountProxyChatPinsPath,
    write: writeFileAtomically,
    log: logMainProcessInfo,
    turnActive: (chat) =>
      getActiveChatIds(chat.projectId, chat.worktreeId).includes(chat.chatId),
    publishNativeSignInChats: (keys) => {
      nativeSignInChats = keys;
    },
    nativeSignInBlocker,
  });
  setAccountProxyRouteFactsReader(built.parseAccountProxyRouteFacts);
  // A choice made during a reply applies once the reply ends.
  subscribeChatSessionActivity(() => built.applyEndedReplyChoices());
  return (loaded = built);
}
