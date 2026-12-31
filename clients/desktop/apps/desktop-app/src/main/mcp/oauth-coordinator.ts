import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  CoreIntegrationMcpOAuthSignInCallbackWaitResult,
  CoreIntegrationMcpOAuthSignInCompleteParams,
  CoreIntegrationMcpOAuthSignInCompleteResult,
  CoreIntegrationMcpOAuthSignInStartParams,
  CoreIntegrationMcpOAuthSignInStartResult,
} from '@canopy/protocol/canopy-core';
import type { StartMcpOAuthLoginResponse } from '@canopy/execution-engine/types/mcp-servers';
import { reserveLoopbackPort } from '../lib/loopback-listeners';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { openExternalUrl } from './oauth-client';
import {
  MCP_OAUTH_CALLBACK_TTL_MS,
  type McpOAuthAttempt,
} from './oauth-attempts';
import { waitForFirstMcpOAuthSeedAttempt } from './oauth-seed-attempt';
import { notifyMcpOAuthSettled } from './oauth-settled';
import { takeRelayedMcpSignInCallback } from './relayed-sign-in-callbacks';
import { MCP_REMOTE_SIGN_IN_FAILED } from '@canopy/core-runtime/node/mcp-oauth/remote-sign-in-page';
import {
  registerRemoteMcpSignIn,
  type McpRemoteSignInTarget,
} from './remote-sign-in';

export interface McpSignInPresenterLeases {
  leaseFor(webContentsId: number): string | null;
  isLive(leaseId: string): boolean;
}

export interface McpSignInDaemon {
  start(
    params: CoreIntegrationMcpOAuthSignInStartParams,
    idempotencyKey: string,
  ): Promise<CoreIntegrationMcpOAuthSignInStartResult>;
  waitForCallback(
    flowId: string,
  ): Promise<CoreIntegrationMcpOAuthSignInCallbackWaitResult>;
  complete(
    params: CoreIntegrationMcpOAuthSignInCompleteParams,
  ): Promise<CoreIntegrationMcpOAuthSignInCompleteResult>;
  cancel(flowId: string): Promise<void>;
}

export interface McpSignInKeyedStart {
  readonly attempt: McpOAuthAttempt;
  configurationIsCurrent(): Promise<boolean>;
}

export interface StartMcpSignInInput {
  readonly params: CoreIntegrationMcpOAuthSignInStartParams;
  readonly idempotencyKey: string;
  readonly keyed?: McpSignInKeyedStart;
  readonly browser?: 'external' | 'embedded';
  readonly presenterWebContentsId?: number;
  readonly remote?: McpRemoteSignInTarget;
}

export interface McpSignInStartOutcome {
  readonly response: StartMcpOAuthLoginResponse;
  readonly server: { readonly serverId: string; readonly configId: string };
  readonly probe?: {
    readonly requirement: 'oauth' | 'none';
    readonly cacheKey: string;
  };
}

export interface McpOAuthCoordinator {
  start(input: StartMcpSignInInput): Promise<McpSignInStartOutcome>;
  cancel(flowId: string): Promise<void>;
  completeCallback(
    url: URL,
    httpMethod?: string,
  ): Promise<{ success: boolean; message: string }>;
}

export const EMBEDDED_SIGN_IN_NEEDS_LEASE_MESSAGE =
  'Open this login from the main window.';
const STATE_INVALID_MESSAGE = 'OAuth login state expired or invalid.';
const CANCELED_MESSAGE = 'Login was canceled.';
const CALLBACK_FAILED_MESSAGE = 'OAuth callback failed.';
const CALLBACK_WAIT_RETRY_MS = 1_000;
const CALLBACK_WAIT_RETRY_MAX_MS = 10_000;

let installedLeases: McpSignInPresenterLeases | null = null;

type SettledStatus = 'completed' | 'failed' | 'cancelled';

interface DaemonFlow {
  readonly flowId: string;
  readonly target: string;
  readonly serverId: string;
  readonly configId: string;
  readonly keyed?: McpSignInKeyedStart;
  readonly presentation?: { isLive(): boolean };
  remote?: {
    readonly target: McpRemoteSignInTarget;
    readonly session: string;
    unregister?: () => void;
  };
  releasePort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  processing: boolean;
  outcome?: { success: boolean; message: string };
}

function startedServer(
  { subject }: CoreIntegrationMcpOAuthSignInStartParams,
  started: CoreIntegrationMcpOAuthSignInStartResult,
): { serverId: string; configId: string } {
  if (subject.kind === 'device')
    return { serverId: subject.serverId, configId: subject.configId };
  if (subject.kind === 'declared')
    return { serverId: subject.definition.id, configId: subject.config.id };
  if (!started.server) throw new Error('The sign-in names no server.');
  return started.server;
}

function callbackOf(
  url: URL,
): CoreIntegrationMcpOAuthSignInCompleteParams['callback'] {
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  const errorDescription = url.searchParams.get('error_description');
  const iss = url.searchParams.get('iss');
  return {
    ...(code ? { code } : {}),
    ...(error !== null ? { error } : {}),
    ...(errorDescription !== null ? { errorDescription } : {}),
    ...(iss !== null ? { iss } : {}),
  };
}

function redirectPort(redirectUri: URL): number {
  return redirectUri.port === '' ? 80 : Number(redirectUri.port);
}

export interface McpSignInHostPorts {
  readonly daemon: McpSignInDaemon;
  readonly openExternalGuarded: (url: string) => Promise<void>;
}

let installedPorts: McpSignInHostPorts | null = null;

const loadedPorts: McpSignInHostPorts = {
  daemon: {
    start: async (params, idempotencyKey) =>
      (await import('../lib/daemon-mcp-server-route')).startMcpSignInInDaemon(
        params,
        idempotencyKey,
      ),
    waitForCallback: async (flowId) =>
      (
        await import('../lib/daemon-mcp-server-route')
      ).waitForMcpSignInCallbackInDaemon(flowId),
    complete: async (params) =>
      (
        await import('../lib/daemon-mcp-server-route')
      ).completeMcpSignInInDaemon(params),
    cancel: async (flowId) =>
      (await import('../lib/daemon-mcp-server-route')).cancelMcpSignInInDaemon(
        flowId,
      ),
  },
  openExternalGuarded: async (url) =>
    (await import('../lib/open-external')).openExternalGuarded(url),
};

const hostPorts = (): McpSignInHostPorts => installedPorts ?? loadedPorts;

const defaultDaemon: McpSignInDaemon = {
  start: (params, idempotencyKey) =>
    hostPorts().daemon.start(params, idempotencyKey),
  waitForCallback: (flowId) => hostPorts().daemon.waitForCallback(flowId),
  complete: (params) => hostPorts().daemon.complete(params),
  cancel: (flowId) => hostPorts().daemon.cancel(flowId),
};

export function createMcpOAuthCoordinator(
  deps: {
    daemon?: McpSignInDaemon;
    openExternal?: (url: string) => Promise<void>;
    openExternalGuarded?: (url: string) => Promise<void>;
  } = {},
): McpOAuthCoordinator {
  const daemon = deps.daemon ?? defaultDaemon;
  const openExternal = deps.openExternal ?? openExternalUrl;
  const openExternalGuarded =
    deps.openExternalGuarded ??
    ((url: string): Promise<void> => hostPorts().openExternalGuarded(url));
  const flows = new Map<string, DaemonFlow>();
  const sessions = new WeakMap<McpRemoteSignInTarget, string>();

  const sessionFor = (target: McpRemoteSignInTarget): string => {
    let session = sessions.get(target);
    if (session === undefined) {
      session = randomBytes(16).toString('base64url');
      sessions.set(target, session);
    }
    return session;
  };

  const end = (flow: DaemonFlow, status: SettledStatus | null): void => {
    if (flows.get(flow.flowId) === flow) flows.delete(flow.flowId);
    if (flow.timer) clearTimeout(flow.timer);
    flow.releasePort?.();
    delete flow.releasePort;
    const remote = flow.remote;
    if (remote?.unregister) {
      remote.unregister();
      delete remote.unregister;
      remote.target.end(flow.flowId);
    }
    if (status) flow.keyed?.attempt.settle(status);
  };

  const drop = (flow: DaemonFlow, status: SettledStatus | null): void => {
    end(flow, status);
    void daemon.cancel(flow.flowId).catch(() => undefined);
  };

  const finish = async (
    flow: DaemonFlow,
    callback: CoreIntegrationMcpOAuthSignInCompleteParams['callback'],
    via: string | undefined,
  ): Promise<{ success: boolean; message: string }> => {
    if (flow.processing || flows.get(flow.flowId) !== flow)
      return { success: false, message: STATE_INVALID_MESSAGE };
    flow.processing = true;
    if (flow.timer) clearTimeout(flow.timer);
    let status: SettledStatus = 'failed';
    let result: { success: boolean; message: string } = {
      success: false,
      message: CANCELED_MESSAGE,
    };
    let forwarded = false;
    try {
      if (flow.keyed && !flow.keyed.attempt.isLive())
        result = { success: false, message: STATE_INVALID_MESSAGE };
      else if (
        (flow.presentation && !flow.presentation.isLive()) ||
        (flow.keyed &&
          !(await flow.keyed.configurationIsCurrent().catch(() => false)))
      )
        result = { success: false, message: CANCELED_MESSAGE };
      else {
        forwarded = true;
        const completed = await daemon.complete({
          flowId: flow.flowId,
          callback,
          ...(via !== undefined ? { via: { session: via } } : {}),
        });
        status = completed.status;
        result = { success: completed.success, message: completed.message };
      }
    } catch {
      forwarded = false;
      result = {
        success: false,
        message: flow.remote
          ? MCP_REMOTE_SIGN_IN_FAILED
          : CALLBACK_FAILED_MESSAGE,
      };
    } finally {
      flow.outcome = result;
      if (forwarded) end(flow, status);
      else drop(flow, status);
      notifyMcpOAuthSettled({
        success: result.success,
        serverId: flow.serverId,
        configId: flow.configId,
      });
    }
    return result;
  };

  const finishHeldCallback = async (flow: DaemonFlow): Promise<void> => {
    let retryMs = CALLBACK_WAIT_RETRY_MS;
    while (flows.get(flow.flowId) === flow) {
      let status: CoreIntegrationMcpOAuthSignInCallbackWaitResult['status'];
      try {
        ({ status } = await daemon.waitForCallback(flow.flowId));
      } catch (error) {
        if (retryMs === CALLBACK_WAIT_RETRY_MS)
          logMainProcessWarn('Waiting for an MCP sign-in failed', error);
        await delay(retryMs, undefined, { ref: false });
        retryMs = Math.min(retryMs * 2, CALLBACK_WAIT_RETRY_MAX_MS);
        continue;
      }
      if (flows.get(flow.flowId) !== flow) return;
      if (status === 'received') {
        await finish(flow, { held: true }, undefined);
        return;
      }
      if (status === 'ended') {
        drop(flow, 'cancelled');
        return;
      }
    }
  };

  const completeCallback = async (
    url: URL,
    httpMethod = 'GET',
  ): Promise<{ success: boolean; message: string }> => {
    if (httpMethod !== 'GET')
      return { success: false, message: 'OAuth callback must use GET.' };
    const relayed = takeRelayedMcpSignInCallback(url);
    if (relayed) return relayed();
    const state = url.searchParams.get('state');
    const flow = state ? flows.get(state) : undefined;
    if (!flow || flow.remote || flow.releasePort)
      return { success: false, message: STATE_INVALID_MESSAGE };
    return finish(flow, callbackOf(url), undefined);
  };

  const present = async (
    flow: DaemonFlow,
    input: StartMcpSignInInput,
    started: Extract<
      CoreIntegrationMcpOAuthSignInStartResult,
      { status: 'started' }
    >,
  ): Promise<StartMcpOAuthLoginResponse> => {
    const { flowId, authorizationUrl, redirectUri } = started;
    const assertCurrent = (): void => {
      input.keyed?.attempt.assertStarting();
      if (flows.get(flowId) !== flow) throw new Error('Sign-in was canceled.');
    };
    flow.timer = setTimeout(() => {
      if (flows.get(flowId) === flow) drop(flow, 'cancelled');
    }, MCP_OAUTH_CALLBACK_TTL_MS);
    flow.timer.unref?.();
    if (flow.remote) {
      const remote = flow.remote;
      remote.unregister = registerRemoteMcpSignIn(flowId, remote.target, {
        complete: (url) => finish(flow, callbackOf(url), remote.session),
        onEnded: (): void => {
          if (flows.get(flowId) === flow) drop(flow, 'cancelled');
        },
      });
      await remote.target.open({
        serverId: flow.serverId,
        authorizeUrl: authorizationUrl,
        redirectUri,
        state: flowId,
      });
      if (flow.outcome?.success) return { status: 'completed', flowId };
      if (!flow.outcome && flows.get(flowId) !== flow)
        throw new Error('Sign-in was canceled.');
      return { status: 'started', authorizationUrl, flowId };
    }
    if (started.callbackListener === 'daemon') {
      flow.releasePort = reserveLoopbackPort(
        redirectPort(new URL(redirectUri)),
      );
      void finishHeldCallback(flow);
    }
    assertCurrent();
    if (input.keyed) {
      if (!(await input.keyed.configurationIsCurrent()))
        throw new Error(
          'The server configuration changed. Test the connection again.',
        );
      assertCurrent();
      input.keyed.attempt.presenting(flowId);
      await openExternalGuarded(authorizationUrl);
    } else if (input.browser !== 'embedded')
      await openExternal(authorizationUrl);
    return { status: 'started', authorizationUrl, flowId };
  };

  const coordinator: McpOAuthCoordinator = {
    start: async (input): Promise<McpSignInStartOutcome> => {
      let presentation: { isLive(): boolean } | undefined;
      if (input.browser === 'embedded') {
        const leaseId =
          input.presenterWebContentsId === undefined
            ? null
            : (installedLeases?.leaseFor(input.presenterWebContentsId) ?? null);
        if (leaseId === null)
          throw new Error(EMBEDDED_SIGN_IN_NEEDS_LEASE_MESSAGE);
        presentation = {
          isLive: (): boolean => installedLeases?.isLive(leaseId) === true,
        };
      }
      await waitForFirstMcpOAuthSeedAttempt();
      input.keyed?.attempt.assertStarting();
      const session = input.remote ? sessionFor(input.remote) : undefined;
      const params: CoreIntegrationMcpOAuthSignInStartParams =
        session === undefined
          ? { ...input.params, callbackListener: 'daemon' }
          : { ...input.params, remote: { session } };
      const result = await daemon.start(params, input.idempotencyKey);
      const server = startedServer(input.params, result);
      const probe =
        result.probe !== undefined && result.probeCacheKey !== undefined
          ? {
              probe: {
                requirement: result.probe,
                cacheKey: result.probeCacheKey,
              },
            }
          : {};
      if (result.status === 'completed') {
        input.keyed?.attempt.assertStarting();
        return {
          response:
            result.completion !== undefined
              ? { status: 'completed', completion: result.completion }
              : { status: 'completed' },
          server,
          ...probe,
        };
      }
      const { serverId, configId } = server;
      const target = JSON.stringify([serverId, configId]);
      for (const other of Array.from(flows.values()))
        if (other.target === target) end(other, 'cancelled');
      const flow: DaemonFlow = {
        flowId: result.flowId,
        target,
        serverId,
        configId,
        processing: false,
        ...(input.keyed ? { keyed: input.keyed } : {}),
        ...(presentation ? { presentation } : {}),
        ...(input.remote && session !== undefined
          ? { remote: { target: input.remote, session } }
          : {}),
      };
      flows.set(flow.flowId, flow);
      try {
        return {
          response: await present(flow, input, result),
          server,
          ...probe,
        };
      } catch (error) {
        if (flows.get(flow.flowId) === flow) drop(flow, null);
        else void daemon.cancel(flow.flowId).catch(() => undefined);
        throw error;
      }
    },
    cancel: async (flowId): Promise<void> => {
      const flow = flows.get(flowId);
      if (!flow) return;
      end(flow, 'cancelled');
      await daemon.cancel(flowId).catch(() => undefined);
    },
    completeCallback,
  };
  return coordinator;
}

let coordinator: McpOAuthCoordinator | null = null;

export function getMcpOAuthCoordinator(): McpOAuthCoordinator {
  return (coordinator ??= createMcpOAuthCoordinator());
}

export function setMcpSignInHostPorts(ports: McpSignInHostPorts | null): void {
  installedPorts = ports;
}

export function setMcpSignInPresenterLeases(
  leases: McpSignInPresenterLeases | null,
): void {
  installedLeases = leases;
}
