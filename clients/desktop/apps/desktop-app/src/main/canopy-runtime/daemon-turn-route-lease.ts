import { createHash } from 'node:crypto';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import type { WorkerAgentTurnCredentialBinding } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ChatPinsModule } from '../account-proxy/chat-pins-lazy';
import {
  daemonChatTurnsOver,
  turnChatSessionKey,
} from '../account-proxy/daemon-chat-turns';
import type * as WorkOwnerModule from '../agents/work-owner';
import type { resolveHelperInvocation as resolveHelperInvocationType } from '../ollama/helper-invocation';
import type {
  NativeTurnBinding,
  TurnCredentialChatContext,
  TurnCredentialRouteLease,
  TurnWorkOwner,
} from './daemon-turn-credentials';

type ResolveHelperInvocation = typeof resolveHelperInvocationType;

export interface ChatTurnRouteLeaseDeps {
  readonly resolveHelperInvocation?: ResolveHelperInvocation;
  readonly proxySettings?: (
    provider: NativeTurnBinding['provider'],
  ) => string | Promise<string>;
}

const ROUTE_ADDRESS = /http:\/\/127\.0\.0\.1:\d+\/codex-gateway\/[a-f0-9]+/g;

async function payerOf(
  binding: NativeTurnBinding,
  chat: TurnCredentialChatContext,
  accountChosenBy: string | undefined,
  invocation: Awaited<ReturnType<ResolveHelperInvocation>>,
  deps: ChatTurnRouteLeaseDeps,
): Promise<string | undefined> {
  if (invocation.payerIdentity === undefined) return undefined;
  const proxied = invocation.accountProxyRouted === true;
  const settings = proxied
    ? await (
        deps.proxySettings ??
        (await import('../account-proxy/service')).accountProxySettingsSignature
      )(binding.provider)
    : null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        invocation.payerIdentity,
        chat.workOwner,
        settings,
        accountChosenBy ?? null,
        proxied ? null : (invocation.sdkModel ?? null),
        invocation.envOverride ?? null,
        invocation.codexConfig ?? null,
      ]).replace(ROUTE_ADDRESS, ''),
    )
    .digest('hex');
}

export async function leaseChatTurnRoute(
  binding: NativeTurnBinding,
  model: string,
  chat: TurnCredentialChatContext,
  signal: AbortSignal,
  accountChosenBy?: string,
  deps: ChatTurnRouteLeaseDeps = {},
): Promise<TurnCredentialRouteLease> {
  const resolve =
    deps.resolveHelperInvocation ??
    (await import('../ollama/helper-invocation')).resolveHelperInvocation;
  const resolving = new AbortController();
  const cancel = (): void => resolving.abort(signal.reason);
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  let invocation: Awaited<ReturnType<ResolveHelperInvocation>>;
  try {
    invocation = await resolve(model, chat.chatRouting, {
      ...(chat.subscriptionBillingOverride === true && {
        subscriptionBillingOverride: true,
      }),
      ...(accountChosenBy !== undefined && {
        accountProxyParentSessionId: accountChosenBy,
      }),
      ...(chat.requiredAccountProxyConnectionId !== undefined && {
        requiredAccountProxyConnectionId: chat.requiredAccountProxyConnectionId,
      }),
      accountProxyChatSessionId: buildChatSessionKey(
        binding.scope.workspaceId,
        binding.scope.worktreeId,
        binding.scope.chatId,
      ),
      workspaceId: binding.scope.workspaceId,
      workOwner: chat.workOwner,
      preserveModelSelection: true,
      retainRoutesUntilDisposed: true,
      retainGatewayRoutes: true,
      paidRouteOnly: true,
      signal: resolving.signal,
    });
  } catch (error) {
    throw Object.assign(
      new Error('The desktop could not lease a route for this turn.'),
      { cause: error },
    );
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  if (resolving.signal.aborted) {
    invocation.dispose();
    throw new Error('The turn credential request was cancelled.');
  }
  if (invocation.harness !== binding.provider) {
    invocation.dispose();
    throw new Error('This route runs on another provider.');
  }
  let payer: string | undefined;
  try {
    payer = await payerOf(binding, chat, accountChosenBy, invocation, deps);
  } catch {}
  return {
    ...(payer !== undefined && { payer }),
    ...(invocation.payerIdentity !== undefined && {
      payerIdentity: invocation.payerIdentity,
    }),
    aiCreditsRouted: invocation.aiCreditsRouted,
    ...(invocation.sdkModel !== undefined && { sdkModel: invocation.sdkModel }),
    ...(invocation.envOverride && { envOverride: invocation.envOverride }),
    ...(invocation.codexConfig && {
      codexConfig: invocation.codexConfig,
    }),
    ...(invocation.modelGatewayRouted && { modelGatewayRouted: true }),
    ...(invocation.accountProxyRouted && { accountProxyRouted: true }),
    ...(invocation.accountProxyConnectionId !== undefined && {
      accountProxyConnectionId: invocation.accountProxyConnectionId,
    }),
    release: invocation.dispose,
  };
}

type ChatOfTurn = Pick<NativeTurnBinding, 'provider' | 'scope'>;

export interface ChatAccountChoice {
  readonly key: string;
  readonly ownLogin: boolean;
}

async function chatOnAccountProxy({ provider, scope }: ChatOfTurn): Promise<
  | {
      readonly key: string;
      readonly connectionId: string;
      readonly pins: ChatPinsModule;
    }
  | undefined
> {
  const { accountProxyConnectionRouting } =
    await import('../account-proxy/service');
  const connection = await accountProxyConnectionRouting(provider);
  if (connection === null) return undefined;
  const { chatPins } = await import('../account-proxy/chat-pins-lazy');
  return {
    key: turnChatSessionKey(scope),
    connectionId: connection.id,
    pins: chatPins(),
  };
}

export async function chatAccountChoice(
  chat: ChatOfTurn,
): Promise<ChatAccountChoice | undefined> {
  const proxied = await chatOnAccountProxy(chat);
  if (!proxied) return undefined;
  const { key, pins } = proxied;
  await pins.chatChoicesSaved();
  const ownLogin = await pins.usesNativeClaudeSignIn(key, chat.provider);
  return ownLogin ||
    (await pins.hasAccountProxyChatPin(key, chat.provider)) !== null
    ? { key, ownLogin }
    : undefined;
}

export async function chatPinStanding(
  chat: ChatOfTurn,
  waitMs: number,
): Promise<'serves' | 'limited' | 'unusable'> {
  const proxied = await chatOnAccountProxy(chat);
  if (!proxied) return 'unusable';
  const { key, connectionId, pins } = proxied;
  const request = await pins.resolveAccountProxyPinnedRequest({
    sessionKey: key,
    harness: chat.provider,
    connectionId,
  });
  if (request.kind !== 'pinned') return 'unusable';
  return (request.availableAt ?? 0) > Date.now() + waitMs
    ? 'limited'
    : 'serves';
}

const TURN_END_WAIT_MS = 2_000;

export async function chatAccountChoiceSettled(
  chat: ChatOfTurn,
  signal: AbortSignal,
): Promise<boolean> {
  const proxied = await chatOnAccountProxy(chat);
  if (!proxied) return true;
  const { key, pins } = proxied;
  if (!(await pins.hasWaitingChatChoice(key))) return true;
  await daemonChatTurnsOver(key, TURN_END_WAIT_MS, signal);
  return !(await pins.hasWaitingChatChoice(key));
}

export async function chatTurnWorkOwner(
  scope: WorkerAgentTurnCredentialBinding['scope'],
  executionContext: string | undefined,
  owners?: Pick<typeof WorkOwnerModule, 'prepareSessionWorkOwner'>,
): Promise<TurnWorkOwner> {
  const { prepareSessionWorkOwner } =
    owners ?? (await import('../agents/work-owner'));
  const context =
    executionContext ??
    (isBotProjectId(scope.workspaceId) ? 'personal' : undefined);
  const prepared = prepareSessionWorkOwner({
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
    ...(context !== undefined && { executionContext: context }),
  });
  return { owner: await prepared.owner, commit: prepared.commit };
}
