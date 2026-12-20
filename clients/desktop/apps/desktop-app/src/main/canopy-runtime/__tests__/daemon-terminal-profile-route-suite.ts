/**
 * CAN-9905 desktop `terminal:list-profiles` daemon route golden suite.
 *
 * Exercises:
 * 1. `DAEMON_TERMINAL_PROFILE_PLATFORMS` selects `darwin`, `linux`, and `win32`.
 * 2. `createDaemonTerminalProfileRoute` queries `worker.terminal.profile.list`
 *    with `{ scope: {} }` and maps wire profiles to `TerminalShellProfile[]`.
 * 3. Fail-closed behavior on latched daemon, missing operation advertisement,
 *    and session acquisition failure (zero in-process fallback).
 */
import { CanopyOperationError } from '@canopy/core-runtime';
import { WORKER_TERMINAL_GRANTS } from '@canopy/protocol/canopy-core';
import {
  createDaemonTerminalProfileRoute,
  DAEMON_TERMINAL_PROFILE_PLATFORMS,
  selectDaemonTerminalProfiles,
  type DaemonTerminalProfileClient,
} from '../../terminal/daemon-terminal-profile-route';
import type { ElectronDaemonSession } from '../electron-daemon-connection';

function createFakeClient(options: {
  readonly offered?: boolean;
  readonly query?: DaemonTerminalProfileClient['query'];
}): DaemonTerminalProfileClient {
  const controller = new AbortController();
  const instruction: DaemonTerminalProfileClient['instruction'] = () =>
    Promise.reject(new Error('unexpected instruction call'));
  const offered = options.offered ?? true;
  const operations = new Set<string>(
    offered ? ['worker.terminal.profile.list'] : [],
  );
  const manifest: DaemonTerminalProfileClient['manifest'] = {
    operations,
    events: new Set<string>(),
    streams: new Set<string>(),
    has: (section, name) => section === 'operations' && operations.has(name),
  };
  return {
    signal: controller.signal,
    close: () => Promise.resolve(undefined),
    instruction,
    identity: {
      connectionId: 'conn-test',
      authorityId: 'local',
      runtimeId: 'runtime-test',
      hostId: 'host-test',
      daemonEpoch: 'epoch-test',
      profile: 'core+worker',
      buildVersion: 'test',
      protocolVersion: 1,
    },
    manifest,
    query:
      options.query ??
      (() =>
        Promise.resolve({
          profiles: [
            {
              profileId: 'cmd',
              label: 'Command Prompt',
              shellKind: 'cmd',
              isDefault: false,
              supportsLogin: false,
              supportsRestore: true,
            },
            {
              profileId: 'powershell',
              label: 'PowerShell',
              shellKind: 'powershell',
              isDefault: true,
              supportsLogin: false,
              supportsRestore: true,
            },
            {
              profileId: 'git-bash',
              label: 'Git Bash',
              shellKind: 'bash',
              isDefault: false,
              supportsLogin: true,
              supportsRestore: true,
            },
          ],
        })),
  };
}

interface RouteHarness {
  readonly route: ReturnType<typeof createDaemonTerminalProfileRoute>;
  readonly fallbacks: string[];
  readonly getConsumerEnabled: () => boolean;
  readonly getRequestedGrants: () => readonly string[];
  readonly getRequestedClientId: () => string;
}

function createRouteHarness(options: {
  readonly client?: DaemonTerminalProfileClient;
  readonly latched?: boolean;
  readonly getError?: Error;
}): RouteHarness {
  const fallbacks: string[] = [];
  let consumerEnabled = false;
  let requestedGrants: readonly string[] = [];
  let requestedClientId = '';
  const client = options.client ?? createFakeClient({});

  const sessionController = new AbortController();
  const session: ElectronDaemonSession<DaemonTerminalProfileClient> = {
    signal: sessionController.signal,
    get client() {
      return client;
    },
    lease: {
      state: 'active',
      lease: {
        leaseId: 'lease-terminal-profiles',
        clientInstanceId: 'electron-main:terminal-profiles',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        renewAfterMs: 15_000,
        revision: 1,
      },
      register: (): (() => void) => (): void => undefined,
    },
    close: () => Promise.resolve(undefined),
  };

  const route = createDaemonTerminalProfileRoute<DaemonTerminalProfileClient>({
    operations: ['worker.terminal.profile.list'],
    clientInstanceId: 'electron-main:terminal-profiles',
    grants: [WORKER_TERMINAL_GRANTS.read],
    selected: () => true,
    unavailable: () =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'daemon unavailable',
        retry: { kind: 'same_request' },
      }),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'not offered',
        retry: { kind: 'never' },
      }),
    connections: () => ({
      get: (
        caller,
      ): Promise<ElectronDaemonSession<DaemonTerminalProfileClient>> => {
        requestedGrants = caller.grants;
        requestedClientId = caller.clientInstanceId;
        if (options.getError) {
          return Promise.reject(options.getError);
        }
        return Promise.resolve(session);
      },
      idle: (): Promise<boolean> => Promise.resolve(false),
    }),
    filesContext: () =>
      Promise.resolve({
        authorityId: 'local',
        canonicalDataRoot: '/tmp/canopy-test-data',
      }),
    sameDataRoot: () => Promise.resolve(true),
    health: {
      isLatched: () => options.latched ?? false,
      enableConsumer: () => {
        consumerEnabled = true;
      },
      noteFallback: (reason) => {
        fallbacks.push(reason);
      },
    },
    onLeaseActive: () => (): void => undefined,
    adoptOwner: () => Promise.resolve(undefined),
    isAnotherBuild: () => false,
    handoverBoundMs: 10,
    rpcTimeoutMs: 5_000,
  });

  return {
    route,
    fallbacks,
    getConsumerEnabled: (): boolean => consumerEnabled,
    getRequestedGrants: (): readonly string[] => requestedGrants,
    getRequestedClientId: (): string => requestedClientId,
  };
}

export function registerDaemonTerminalProfileRouteSuite(): void {
  describe('CAN-9905 daemon terminal profile route', () => {
    it('selects darwin, linux, and win32 (win32: true)', () => {
      expect(DAEMON_TERMINAL_PROFILE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonTerminalProfiles('darwin')).toBe(true);
      expect(selectDaemonTerminalProfiles('linux')).toBe(true);
      expect(selectDaemonTerminalProfiles('win32')).toBe(true);
      expect(selectDaemonTerminalProfiles(null)).toBe(false);
    });

    it('sends worker.terminal.profile.list with empty scope and maps wire profiles to TerminalShellProfile', async () => {
      const receivedCalls: Array<{
        operation: string;
        params: { readonly scope: Record<string, never> };
        deadlineAt: string | undefined;
      }> = [];
      const client = createFakeClient({
        query: (operation, params, callOptions) => {
          receivedCalls.push({
            operation,
            params,
            deadlineAt: callOptions?.metadata?.deadlineAt,
          });
          return Promise.resolve({
            profiles: [
              {
                profileId: 'cmd',
                label: 'Command Prompt',
                shellKind: 'cmd',
                isDefault: false,
                supportsLogin: false,
                supportsRestore: true,
              },
              {
                profileId: 'powershell',
                label: 'PowerShell',
                shellKind: 'powershell',
                isDefault: true,
                supportsLogin: false,
                supportsRestore: true,
              },
              {
                profileId: 'git-bash',
                label: 'Git Bash',
                shellKind: 'bash',
                isDefault: false,
                supportsLogin: true,
                supportsRestore: true,
              },
            ],
          });
        },
      });
      const harness = createRouteHarness({ client });

      const profiles = await harness.route.listProfiles();

      expect(harness.getConsumerEnabled()).toBe(true);
      expect(harness.getRequestedClientId()).toBe(
        'electron-main:terminal-profiles',
      );
      expect(harness.getRequestedGrants()).toEqual([
        WORKER_TERMINAL_GRANTS.read,
      ]);
      expect(receivedCalls).toHaveLength(1);
      expect(receivedCalls[0]?.operation).toBe('worker.terminal.profile.list');
      expect(receivedCalls[0]?.params).toEqual({ scope: {} });
      expect(receivedCalls[0]?.deadlineAt).toBeDefined();
      expect(profiles).toEqual([
        { id: 'cmd', label: 'Command Prompt', isDefault: false },
        { id: 'powershell', label: 'PowerShell', isDefault: true },
        { id: 'git-bash', label: 'Git Bash', isDefault: false },
      ]);
    });

    it('fails closed with unavailable when daemon is latched unreachable', async () => {
      const harness = createRouteHarness({ latched: true });

      await expect(harness.route.listProfiles()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
    });

    it('fails closed with capability_unavailable when daemon does not advertise worker.terminal.profile.list', async () => {
      const client = createFakeClient({ offered: false });
      const harness = createRouteHarness({ client });

      await expect(harness.route.listProfiles()).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
    });

    it('fails closed with unavailable when session acquisition fails', async () => {
      const harness = createRouteHarness({
        getError: new Error('connect ECONNREFUSED'),
      });

      await expect(harness.route.listProfiles()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(harness.fallbacks.length).toBeGreaterThanOrEqual(1);
    });
  });
}
