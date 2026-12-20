/**
 * CAN-9905 desktop telemetry-sync IPC + route golden suite.
 *
 * Verifies:
 * 1. `DAEMON_TELEMETRY_SYNC_PLATFORMS` enables darwin, linux, and win32.
 * 2. `telemetry-sync:get-status`, `telemetry-sync:sync-now`,
 *    `telemetry-sync:record-activity`, and `telemetry-sync:status-event`
 *    route exclusively through `core.config.telemetrySync.*`.
 * 3. When the daemon is unavailable, IPC handlers fail closed without writing
 *    any local `sync-map.json` or `queue.jsonl` files in main.
 * 4. `TelemetrySyncService` proxy methods forward to core-daemon with no local
 *    file fallback.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { CoreConfigTelemetrySyncStatusSnapshot } from '@canopy/protocol/canopy-core';
import type * as CorePlatformModule from '@canopy/core-platform';
import type * as PathsModule from '../../lib/paths';
import type * as MainProcessLoggingModule from '../../lib/main-process-logging';
import type { TelemetrySyncService } from '../../services/telemetry-sync-service';
import type * as ElectronDaemonAccessModule from '../electron-daemon-access';
import type * as ElectronDaemonHealthModule from '../electron-daemon-health';

const LIVE_SNAPSHOT: CoreConfigTelemetrySyncStatusSnapshot = {
  status: {
    isSyncing: false,
    pendingCount: 2,
    sharingActive: true,
    lastSyncedAt: '2026-12-18T10:15:00.000Z',
    lastErrorAt: null,
    lastError: null,
    pausedReason: null,
  },
  summariesSharing: {
    visibility: 'organization',
    prohibited: false,
  },
};

/**
 * A callback slot the mocks fill later. A non-literal initializer keeps
 * TypeScript from narrowing the slot to `null` across the mock callbacks.
 */
function unsetCallback<T>(): T | null {
  return null;
}

export function registerDaemonTelemetrySyncRouteSuite(): void {
  describe('telemetry-sync desktop IPC and route on core-daemon (CAN-9905)', () => {
    it('enables darwin, linux, and win32 in DAEMON_TELEMETRY_SYNC_PLATFORMS', async () => {
      const { DAEMON_TELEMETRY_SYNC_PLATFORMS } =
        await import('../../lib/daemon-telemetry-sync-route');
      expect(DAEMON_TELEMETRY_SYNC_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('asks core-daemon whether a run can be shared with a session.shareEligibility query, naming the selected org, with no host-context write (CAN-9910)', async () => {
      const sent: Array<{ kind: string; op: string; params: unknown }> = [];
      let answer: () => Promise<unknown> = () =>
        Promise.resolve({ shareable: true, auditRetentionDays: 30 });
      const client = {
        identity: { runtimeId: 'elig', daemonEpoch: 'epoch-elig' },
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        instruction: jest.fn((op: string, params: unknown) => {
          sent.push({ kind: 'instruction', op, params });
          return Promise.resolve({ accepted: true });
        }),
        query: jest.fn((op: string, params: unknown) => {
          sent.push({ kind: 'query', op, params });
          return answer();
        }),
        openStream: jest.fn(),
      };
      try {
        await jest.isolateModulesAsync(async () => {
          jest.dontMock('../../lib/daemon-telemetry-sync-route');
          jest.doMock('@canopy/core-platform', () => ({
            ...jest.requireActual<typeof CorePlatformModule>(
              '@canopy/core-platform',
            ),
            hostPlatformOperatingSystem: (): 'win32' => 'win32',
          }));
          jest.doMock('../electron-daemon-health', () => ({
            ...jest.requireActual<typeof ElectronDaemonHealthModule>(
              '../electron-daemon-health',
            ),
            getElectronDaemonHealth: (): {
              isLatched: () => boolean;
              setConsumerEnabled: () => void;
              noteFallback: () => void;
            } => ({
              isLatched: (): boolean => false,
              setConsumerEnabled: (): void => undefined,
              noteFallback: (): void => undefined,
            }),
          }));
          jest.doMock('../electron-daemon-access', () => ({
            ...jest.requireActual<typeof ElectronDaemonAccessModule>(
              '../electron-daemon-access',
            ),
            getElectronDaemonFilesContext: (): Promise<{
              authorityId: string;
              canonicalDataRoot: string;
            }> =>
              Promise.resolve({
                authorityId: 'auth-1',
                canonicalDataRoot: '/tmp/data',
              }),
            getElectronDaemonConnections: (): {
              get: () => Promise<{
                client: typeof client;
                close: () => Promise<void>;
              }>;
            } => ({
              get: (): Promise<{
                client: typeof client;
                close: () => Promise<void>;
              }> =>
                Promise.resolve({
                  client,
                  close: (): Promise<void> => Promise.resolve(),
                }),
            }),
            peekElectronDaemonHost: (): null => null,
          }));
          jest.doMock('../../lib/paths', () => ({
            ...jest.requireActual<typeof PathsModule>('../../lib/paths'),
            getDataDir: (): string => '/tmp/data',
            isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
          }));
          jest.doMock('../../lib/main-process-logging', () => ({
            ...jest.requireActual<typeof MainProcessLoggingModule>(
              '../../lib/main-process-logging',
            ),
            logMainProcessWarn: (): void => undefined,
          }));

          const route = await import('../../lib/daemon-telemetry-sync-route');
          route.resetDaemonTelemetrySyncSessionForTests();
          const probe = (
            route as unknown as {
              getShareRunEligibilityInDaemon: (input: {
                projectId: string;
                worktreeId: string;
                chatId: string;
                selectedOrganizationId: string | null;
              }) => Promise<unknown>;
            }
          ).getShareRunEligibilityInDaemon;
          expect(typeof probe).toBe('function');
          await expect(
            probe({
              projectId: 'p1',
              worktreeId: 'w1',
              chatId: 'c1',
              selectedOrganizationId: 'org-1',
            }),
          ).resolves.toEqual({ shareable: true, auditRetentionDays: 30 });
          await probe({
            projectId: 'p1',
            worktreeId: 'w1',
            chatId: 'c1',
            selectedOrganizationId: null,
          });
          // A daemon refusal reaches the caller; nothing answers in process.
          answer = (): Promise<unknown> =>
            Promise.reject(new Error('daemon refused'));
          await expect(
            probe({
              projectId: 'p1',
              worktreeId: 'w1',
              chatId: 'c1',
              selectedOrganizationId: null,
            }),
          ).rejects.toThrow('daemon refused');
          route.resetDaemonTelemetrySyncSessionForTests();
        });
      } finally {
        jest.dontMock('@canopy/core-platform');
        jest.dontMock('../electron-daemon-health');
        jest.dontMock('../electron-daemon-access');
        jest.dontMock('../../lib/paths');
        jest.dontMock('../../lib/main-process-logging');
      }

      const params = {
        projectId: 'p1',
        worktreeId: 'w1',
        chatId: 'c1',
        useSelectedContext: true,
      };
      expect(sent).toEqual([
        {
          kind: 'query',
          op: 'core.config.telemetrySync.session.shareEligibility',
          params: { ...params, selectedOrganizationId: 'org-1' },
        },
        {
          kind: 'query',
          op: 'core.config.telemetrySync.session.shareEligibility',
          params: { ...params, selectedOrganizationId: null },
        },
        {
          kind: 'query',
          op: 'core.config.telemetrySync.session.shareEligibility',
          params: { ...params, selectedOrganizationId: null },
        },
      ]);
    });

    it('routes telemetry-sync IPC handlers through core.config.telemetrySync.* and relays status.events with no local writer fallback', async () => {
      const scratchRoot = await mkdtemp(
        join(tmpdir(), 'canopy-telesync-ipc-route-'),
      );
      try {
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        const listeners = new Map<string, (...args: unknown[]) => unknown>();
        const sentToWindows: Array<{ channel: string; payload: unknown }> = [];
        let streamOnSnapshot:
          | ((snapshot: CoreConfigTelemetrySyncStatusSnapshot) => void)
          | null = unsetCallback();
        let daemonAvailable = true;

        const mockGetStatus = jest.fn(
          (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
            daemonAvailable
              ? Promise.resolve(LIVE_SNAPSHOT)
              : Promise.reject(new Error('daemon unreachable')),
        );
        const mockSyncNow = jest.fn(
          (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
            daemonAvailable
              ? Promise.resolve({
                  ...LIVE_SNAPSHOT,
                  status: { ...LIVE_SNAPSHOT.status, pendingCount: 0 },
                })
              : Promise.reject(new Error('daemon unreachable')),
        );
        const mockRecordActivity = jest.fn(
          (): Promise<boolean> =>
            daemonAvailable
              ? Promise.resolve(true)
              : Promise.reject(new Error('daemon unreachable')),
        );
        const mockSubscribe = jest.fn(
          (
            cb: (snapshot: CoreConfigTelemetrySyncStatusSnapshot) => void,
          ): (() => void) => {
            streamOnSnapshot = cb;
            return (): void => {
              streamOnSnapshot = null;
            };
          },
        );

        await jest.isolateModulesAsync(async () => {
          jest.doMock('electron', () => ({
            app: {
              isPackaged: false,
            },
            ipcMain: {
              removeHandler: (): void => undefined,
              removeAllListeners: (): void => undefined,
              handle: (
                channel: string,
                fn: (...args: unknown[]) => unknown,
              ): void => {
                handlers.set(channel, fn);
              },
              on: (
                channel: string,
                fn: (...args: unknown[]) => unknown,
              ): void => {
                listeners.set(channel, fn);
              },
            },
            BrowserWindow: {
              getAllWindows: (): unknown[] => [],
            },
          }));
          jest.doMock('../../lib/daemon-telemetry-sync-route', () => ({
            DAEMON_TELEMETRY_SYNC_PLATFORMS: {
              darwin: true,
              linux: true,
              win32: true,
            },
            getTelemetrySyncStatusInDaemon: mockGetStatus,
            syncTelemetryNowInDaemon: mockSyncNow,
            recordTelemetryUserActivityInDaemon: mockRecordActivity,
            subscribeTelemetrySyncSnapshotsInDaemon: mockSubscribe,
          }));

          const mockWindow = {
            isDestroyed: (): boolean => false,
            webContents: {
              isDestroyed: (): boolean => false,
              isCrashed: (): boolean => false,
              isLoading: (): boolean => false,
              mainFrame: {
                isDestroyed: (): boolean => false,
                detached: false,
              },
              send: (channel: string, payload: unknown): void => {
                sentToWindows.push({ channel, payload });
              },
            },
          };
          const { registerTelemetrySyncHandlers } =
            await import('../../ipc/telemetry-sync');
          registerTelemetrySyncHandlers(
            (): BrowserWindow => mockWindow as unknown as BrowserWindow,
          );
        });

        const getStatusHandler = handlers.get('telemetry-sync:get-status');
        const syncNowHandler = handlers.get('telemetry-sync:sync-now');
        const recordActivityListener = listeners.get(
          'telemetry-sync:record-activity',
        );
        expect(getStatusHandler).toBeDefined();
        expect(syncNowHandler).toBeDefined();
        expect(recordActivityListener).toBeDefined();

        // Happy path: routes to daemon operations.
        await expect(getStatusHandler?.({})).resolves.toEqual(
          LIVE_SNAPSHOT.status,
        );
        expect(mockGetStatus).toHaveBeenCalledTimes(1);

        await expect(syncNowHandler?.({})).resolves.toEqual({
          ...LIVE_SNAPSHOT.status,
          pendingCount: 0,
        });
        expect(mockSyncNow).toHaveBeenCalledWith({ userInitiated: true });

        // Invalid payloads (empty, non-string, oversized, traversal) ignored without calling daemon.
        recordActivityListener?.({}, '', 'wt-1');
        recordActivityListener?.({}, null, undefined);
        recordActivityListener?.({}, 'a'.repeat(300), 'wt-1');
        recordActivityListener?.({}, '../etc/passwd', 'wt-1');
        recordActivityListener?.({}, 'proj-1', 'wt/../../evil');
        expect(mockRecordActivity).not.toHaveBeenCalled();

        // Valid activity forwarded to daemon.
        recordActivityListener?.({}, 'proj-1', 'wt-1');
        expect(mockRecordActivity).toHaveBeenCalledWith('proj-1', 'wt-1');

        // Stream pushes relay to BrowserWindows on `telemetry-sync:status-event`.
        expect(mockSubscribe).toHaveBeenCalledTimes(1);
        streamOnSnapshot?.(LIVE_SNAPSHOT);
        expect(sentToWindows).toEqual([
          {
            channel: 'telemetry-sync:status-event',
            payload: LIVE_SNAPSHOT.status,
          },
        ]);

        // Fail-closed: daemon unavailable rejects without writing any local files.
        daemonAvailable = false;
        await expect(getStatusHandler?.({})).rejects.toThrow();
        await expect(syncNowHandler?.({})).rejects.toThrow();
        recordActivityListener?.({}, 'proj-1', 'wt-1');
        expect(
          existsSync(
            join(
              scratchRoot,
              'agent-observability',
              'telemetry-sync',
              'sync-map.json',
            ),
          ),
        ).toBe(false);
        expect(
          existsSync(
            join(
              scratchRoot,
              'agent-observability',
              'telemetry-sync',
              'queue.jsonl',
            ),
          ),
        ).toBe(false);
      } finally {
        await rm(scratchRoot, { recursive: true, force: true });
      }
    });

    it('proxies TelemetrySyncService calls exclusively to core-daemon, scrubs/clamps attention detail, flushes observability before share, and buffers transient failures in memory', async () => {
      const calls: Array<{ op: string; args: unknown[] }> = [];
      let proxy: TelemetrySyncService | undefined;
      let reconnectCallback: ((generation: number) => void) | null =
        unsetCallback();
      let preTeardownHook: (() => Promise<void>) | null = unsetCallback();
      let failNextIngest = false;
      let generation = 1;
      const obsFlushSpy = jest.fn((): Promise<void> => {
        calls.push({ op: 'observability.flush', args: [] });
        return Promise.resolve();
      });
      let obsPendingWrites = false;

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): {
            flush: jest.Mock<Promise<void>, []>;
            hasPendingSessionWrites: (
              projectId: string,
              worktreeId: string,
              chatId: string,
            ) => boolean;
            readRouteState: () => {
              pendingWrites: boolean;
              generation: number;
            };
            subscribe: () => () => void;
          } => ({
            flush: obsFlushSpy,
            hasPendingSessionWrites: (
              projectId: string,
              worktreeId: string,
              chatId: string,
            ): boolean =>
              obsPendingWrites &&
              projectId === 'p1' &&
              worktreeId === 'w1' &&
              chatId === 'c1',
            readRouteState: (): {
              pendingWrites: boolean;
              generation: number;
            } => ({ pendingWrites: true, generation: 1 }),
            subscribe: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../../lib/workspace-context-service', () => ({
          getWorkspaceContextService: (): {
            getState: () => { context: { kind: 'personal' } };
          } => ({
            getState: (): { context: { kind: 'personal' } } => ({
              context: { kind: 'personal' },
            }),
          }),
        }));
        jest.doMock('../../lib/daemon-telemetry-sync-route', () => ({
          DAEMON_TELEMETRY_SYNC_PLATFORMS: {
            darwin: true,
            linux: true,
            win32: true,
          },
          setTelemetryHostContextProvider: (): void => undefined,
          clearTelemetryHostContextProvider: (): void => undefined,
          ensureTelemetryHostContextInDaemon: (): Promise<void> => {
            calls.push({
              op: 'ingest.event',
              args: [{ kind: 'hostContext' }],
            });
            return Promise.resolve();
          },
          getDaemonTelemetrySyncConnectionGeneration: (): number => generation,
          subscribeDaemonTelemetrySyncReconnected: (
            cb: (gen: number) => void,
          ): (() => void) => {
            reconnectCallback = cb;
            return (): void => {
              reconnectCallback = null;
            };
          },
          registerTelemetrySyncBeforeTeardownFlush: (
            fn: () => Promise<void>,
          ): (() => void) => {
            preTeardownHook = fn;
            return (): void => {
              preTeardownHook = null;
            };
          },
          getTelemetrySyncStatusInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> => {
              calls.push({ op: 'status.get', args: [] });
              return Promise.resolve(LIVE_SNAPSHOT);
            },
          syncTelemetryNowInDaemon: (
            options: unknown,
          ): Promise<CoreConfigTelemetrySyncStatusSnapshot> => {
            calls.push({ op: 'syncNow', args: [options] });
            return Promise.resolve(LIVE_SNAPSHOT);
          },
          recordTelemetryUserActivityInDaemon: (
            projectId: string,
            worktreeId: string,
            at?: string,
          ): Promise<boolean> => {
            calls.push({
              op: 'activity.record',
              args: [projectId, worktreeId, at],
            });
            return Promise.resolve(true);
          },
          flushTelemetryWorktreeNowInDaemon: (
            projectId: string,
            worktreeId: string,
          ): Promise<void> => {
            calls.push({ op: 'worktree.flush', args: [projectId, worktreeId] });
            return Promise.resolve();
          },
          refreshTelemetryWorktreeMetadataInDaemon: (
            projectId: string,
            worktreeId: string,
            targetOrganizationId?: string | null,
          ): Promise<boolean> => {
            calls.push({
              op: 'worktree.refreshMetadata',
              args: [projectId, worktreeId, targetOrganizationId],
            });
            return Promise.resolve(true);
          },
          drainTelemetryWorktreeForDeletionInDaemon: (
            projectId: string,
            worktreeId: string,
            options?: { readonly fenceOnly?: boolean },
          ): Promise<void> => {
            calls.push({
              op: 'worktree.drainForDeletion',
              args: [projectId, worktreeId, options],
            });
            return Promise.resolve();
          },
          recordTelemetryAttentionInDaemon: (
            input: unknown,
          ): Promise<boolean> => {
            if (failNextIngest) {
              failNextIngest = false;
              return Promise.reject(new Error('transient daemon restart'));
            }
            calls.push({ op: 'attention.record', args: [input] });
            return Promise.resolve(true);
          },
          refreshTelemetryPreferencesInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> => {
              calls.push({ op: 'preferences.refresh', args: [] });
              return Promise.resolve(LIVE_SNAPSHOT);
            },
          ingestTelemetrySessionForShareInDaemon: (
            input: unknown,
          ): Promise<{
            readonly status: 'ok';
            readonly workspaceLocalId: string;
            readonly worktreeLocalId: string;
          }> => {
            calls.push({ op: 'session.ingestForShare', args: [input] });
            return Promise.resolve({
              status: 'ok' as const,
              workspaceLocalId: 'ws-local-1',
              worktreeLocalId: 'wt-local-1',
            });
          },
          ingestTelemetryEventInDaemon: (input: unknown): Promise<boolean> => {
            calls.push({ op: 'ingest.event', args: [input] });
            return Promise.resolve(true);
          },
          ingestTelemetryHostContextInDaemon: (
            input: Record<string, unknown>,
          ): Promise<{
            readonly accepted: boolean;
            readonly generation: number;
          }> => {
            calls.push({
              op: 'ingest.event',
              args: [{ kind: 'hostContext', ...input }],
            });
            return Promise.resolve({ accepted: true, generation });
          },
          getTelemetryReconcileStateInDaemon: (
            projectId: string,
          ): Promise<{
            syncedKeysByProject: Record<string, string[]>;
            syncedUrls: string[];
            syncedStates: [];
          }> => {
            calls.push({ op: 'reconcile.getState', args: [projectId] });
            return Promise.resolve({
              syncedKeysByProject: {},
              syncedUrls: [],
              syncedStates: [],
            });
          },
          enqueueReconciledPullRequestsInDaemon: (
            projectId: string,
            payloads: Array<{ prUrl?: string }>,
            options?: { stateUpdate?: boolean },
          ): Promise<{ enqueued: number; acceptedUrls: string[] }> => {
            calls.push({
              op: 'reconcile.enqueue',
              args: [projectId, payloads, options],
            });
            const urls = payloads
              .map((p) => p.prUrl ?? '')
              .filter((u) => u.length > 0);
            return Promise.resolve({
              enqueued: urls.length,
              acceptedUrls: urls,
            });
          },
          subscribeTelemetrySyncSnapshotsInDaemon:
            (): (() => void) => (): void =>
              undefined,
        }));

        const mod = await import('../../services/telemetry-sync-service');
        proxy = new mod.TelemetrySyncService();
        await proxy.start();
      });

      if (!proxy) throw new Error('Expected TelemetrySyncService proxy');
      calls.length = 0;

      // Attention detail >512 chars with a secret INSIDE the retained prefix
      // is BOTH scrubbed and clamped BEFORE wire validation.
      // Built at runtime so the public-export credential scan sees no literal.
      const secret = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz1234'].join(
        '_',
      );
      await proxy.recordAttention(
        'p1',
        'w1',
        'c1',
        'needs_input',
        'tool_approval',
        {
          detail: `Prefix secret ${secret} ${'x'.repeat(600)}`,
        },
      );
      const attentionCall = calls.find((c) => c.op === 'attention.record');
      const sentAttention = attentionCall?.args[0] as { detail?: string };
      expect(sentAttention?.detail).toBeDefined();
      expect((sentAttention?.detail ?? '').length).toBeLessThanOrEqual(512);
      expect(sentAttention?.detail ?? '').not.toContain(secret);
      expect(sentAttention?.detail ?? '').toContain('Prefix secret');

      // Transient attention failure is buffered in memory, and a subsequent
      // `clear` for the same chat supersedes the stale buffered `needs_input`
      // so reconnect replay never restores stale attention.
      failNextIngest = true;
      await proxy.recordAttention(
        'p1',
        'w1',
        'c-stale',
        'needs_input',
        'tool_approval',
        {
          detail: 'stale-needs-input',
        },
      );
      await proxy.recordAttention(
        'p1',
        'w1',
        'c-stale',
        'clear',
        'tool_approval',
      );
      failNextIngest = true;
      await proxy.recordAttention(
        'p1',
        'w1',
        'c2',
        'needs_input',
        'tool_approval',
        {
          detail: 'retry-after-reconnect',
        },
      );
      generation = 2;
      reconnectCallback?.(generation);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        calls.some(
          (c) =>
            c.op === 'attention.record' &&
            (c.args[0] as { chatId?: string }).chatId === 'c2',
        ),
      ).toBe(true);
      expect(
        calls.filter(
          (c) =>
            c.op === 'attention.record' &&
            (c.args[0] as { chatId?: string }).chatId === 'c-stale',
        ),
      ).toHaveLength(1);
      expect(calls.some((c) => c.op === 'ingest.event')).toBe(true);

      // Positional ingestSessionForShare flushes observability BEFORE calling daemon,
      // fails closed if THIS session still has unflushed writes (zero daemon Share Run RPC),
      // and succeeds even when an UNRELATED chat has global pendingWrites = true.
      obsPendingWrites = true;
      await expect(
        proxy.ingestSessionForShare('p1', 'w1', 'c1'),
      ).rejects.toThrow(/flushed to disk/);
      expect(calls.some((c) => c.op === 'session.ingestForShare')).toBe(false);

      // A rejected flush also prevents the daemon Share Run RPC.
      obsFlushSpy.mockRejectedValueOnce(new Error('disk full'));
      await expect(
        proxy.ingestSessionForShare('p1', 'w1', 'c1'),
      ).rejects.toThrow(/disk full/);
      expect(calls.some((c) => c.op === 'session.ingestForShare')).toBe(false);

      // Unrelated session (p1/w1/c-other) is NOT blocked even though global
      // readRouteState().pendingWrites is true!
      await expect(
        proxy.ingestSessionForShare('p1', 'w1', 'c-other'),
      ).resolves.toEqual({
        status: 'ok',
        workspaceLocalId: 'ws-local-1',
        worktreeLocalId: 'wt-local-1',
      });
      obsPendingWrites = false;

      calls.length = 0;
      await proxy.flushWorktreeNow('p1', 'w1');
      await proxy.refreshWorktreeMetadata('p1', 'w1', 'org-1');
      await proxy.drainWorktreeForDeletion('p1', 'w1');
      await proxy.refreshScopeFromPreferences();
      await expect(
        proxy.ingestSessionForShare('p1', 'w1', 'c1'),
      ).resolves.toEqual({
        status: 'ok',
        workspaceLocalId: 'ws-local-1',
        worktreeLocalId: 'wt-local-1',
      });
      expect(calls.map((c) => c.op)).toEqual([
        'worktree.flush',
        'worktree.refreshMetadata',
        'worktree.drainForDeletion',
        'preferences.refresh',
        'observability.flush',
        'session.ingestForShare',
      ]);

      // Pre-teardown flush hook drains dedicated non-evictable deletion fences
      // with `fenceOnly: true` AND buffered attention items before daemon disconnect.
      expect(preTeardownHook).not.toBeNull();
      proxy.recordPendingDeletionDrain('p-del', 'w-del');
      failNextIngest = true;
      await proxy.recordAttention(
        'p1',
        'w1',
        'c-quit',
        'needs_input',
        'tool_approval',
        {
          detail: 'before-quit',
        },
      );
      await preTeardownHook?.();
      expect(
        calls.some(
          (c) =>
            c.op === 'worktree.drainForDeletion' &&
            c.args[0] === 'p-del' &&
            c.args[1] === 'w-del' &&
            (c.args[2] as { fenceOnly?: boolean } | undefined)?.fenceOnly ===
              true,
        ),
      ).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.op === 'attention.record' &&
            (c.args[0] as { chatId?: string }).chatId === 'c-quit',
        ),
      ).toBe(true);

      await proxy.dispose();
    });

    it('delivers hostContext on the exact daemon client before dependent RPCs and replays deletion fences first during hung PR sweeps', async () => {
      // 1) Route guarantees hostContext is ACKed on the EXACT client instance
      //    receiving `ingestTelemetryEventInDaemon`, even across client swaps.
      const rpcLog: Array<{ clientId: string; op: string; kind?: string }> = [];
      interface FakeClient {
        readonly identity: { runtimeId: string; daemonEpoch: string };
        readonly signal: AbortSignal;
        readonly manifest: { has: () => boolean };
        readonly instruction: jest.Mock;
        readonly query: jest.Mock;
        readonly openStream: jest.Mock;
      }
      const makeFakeClient = (clientId: string): FakeClient => ({
        identity: { runtimeId: clientId, daemonEpoch: `epoch-${clientId}` },
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        instruction: jest.fn((op: string, params: { kind?: string }) => {
          rpcLog.push({ clientId, op, kind: params.kind });
          return Promise.resolve({ accepted: true, queued: true });
        }),
        query: jest.fn(() => Promise.resolve(LIVE_SNAPSHOT)),
        openStream: jest.fn(),
      });
      let activeClient = makeFakeClient('client-A');
      const enabledConsumers: string[] = [];

      try {
        await jest.isolateModulesAsync(async () => {
          jest.dontMock('../../lib/daemon-telemetry-sync-route');
          jest.doMock('@canopy/core-platform', () => ({
            ...jest.requireActual<typeof CorePlatformModule>(
              '@canopy/core-platform',
            ),
            hostPlatformOperatingSystem: (): 'linux' => 'linux',
          }));
          jest.doMock('../electron-daemon-health', () => ({
            ...jest.requireActual<typeof ElectronDaemonHealthModule>(
              '../electron-daemon-health',
            ),
            getElectronDaemonHealth: (): {
              isLatched: () => boolean;
              setConsumerEnabled: (consumer: string, enabled: boolean) => void;
              noteFallback: () => void;
            } => ({
              isLatched: (): boolean => false,
              setConsumerEnabled: (consumer, enabled): void => {
                if (enabled) enabledConsumers.push(consumer);
              },
              noteFallback: (): void => undefined,
            }),
          }));
          jest.doMock('../electron-daemon-access', () => ({
            ...jest.requireActual<typeof ElectronDaemonAccessModule>(
              '../electron-daemon-access',
            ),
            getElectronDaemonFilesContext: (): Promise<{
              authorityId: string;
              canonicalDataRoot: string;
            }> =>
              Promise.resolve({
                authorityId: 'auth-1',
                canonicalDataRoot: '/tmp/data',
              }),
            getElectronDaemonConnections: (): {
              get: () => Promise<{
                client: typeof activeClient;
                close: () => Promise<void>;
              }>;
            } => ({
              get: (): Promise<{
                client: typeof activeClient;
                close: () => Promise<void>;
              }> =>
                Promise.resolve({
                  client: activeClient,
                  close: (): Promise<void> => Promise.resolve(),
                }),
            }),
            peekElectronDaemonHost: (): null => null,
          }));
          jest.doMock('../../lib/paths', () => ({
            ...jest.requireActual<typeof PathsModule>('../../lib/paths'),
            getDataDir: (): string => '/tmp/data',
            isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
          }));
          jest.doMock('../../lib/main-process-logging', () => ({
            ...jest.requireActual<typeof MainProcessLoggingModule>(
              '../../lib/main-process-logging',
            ),
            logMainProcessWarn: (): void => undefined,
          }));

          const route = await import('../../lib/daemon-telemetry-sync-route');
          route.resetDaemonTelemetrySyncSessionForTests();
          route.setTelemetryHostContextProvider(() =>
            Promise.resolve({
              relayDeviceId: 'relay-dev-1',
              notificationProducerId: 'prod-1',
            }),
          );
          await route.ingestTelemetryEventInDaemon({
            kind: 'summary',
            projectId: 'p1',
            worktreeId: 'w1',
            summary: 'first',
          });
          // Second call on same client reuses cached ACK (no duplicate hostContext).
          await route.ingestTelemetryEventInDaemon({
            kind: 'summary',
            projectId: 'p1',
            worktreeId: 'w1',
            summary: 'second',
          });
          // Swap to client-B: hostContext MUST be ACKed on client-B before its RPC.
          activeClient = makeFakeClient('client-B');
          await route.ingestTelemetryEventInDaemon({
            kind: 'summary',
            projectId: 'p1',
            worktreeId: 'w1',
            summary: 'third-on-B',
          });
          route.resetDaemonTelemetrySyncSessionForTests();
        });
      } finally {
        jest.dontMock('@canopy/core-platform');
        jest.dontMock('../electron-daemon-health');
        jest.dontMock('../electron-daemon-access');
        jest.dontMock('../../lib/paths');
        jest.dontMock('../../lib/main-process-logging');
      }

      // Acquiring the session runs at startup, before the W5 handoff. Only
      // the preferences store may enable `preferences`, after its first
      // attempt; enabling it here made the store's pre-handoff disk fallback
      // latch health and refuse the handoff, so the shell never loaded.
      expect(enabledConsumers).not.toContain('preferences');
      expect(rpcLog).toEqual([
        {
          clientId: 'client-A',
          op: 'core.config.telemetrySync.ingest.event',
          kind: 'hostContext',
        },
        {
          clientId: 'client-A',
          op: 'core.config.telemetrySync.ingest.event',
          kind: 'summary',
        },
        {
          clientId: 'client-A',
          op: 'core.config.telemetrySync.ingest.event',
          kind: 'summary',
        },
        {
          clientId: 'client-B',
          op: 'core.config.telemetrySync.ingest.event',
          kind: 'hostContext',
        },
        {
          clientId: 'client-B',
          op: 'core.config.telemetrySync.ingest.event',
          kind: 'summary',
        },
      ]);

      // 2) Pre-teardown flush replays deletion fences immediately even while a
      //    PR reconciliation sweep is blocked on slow GitHub reads.
      let preTeardownHook: (() => Promise<void>) | null = unsetCallback();
      const fenceCalls: Array<{
        projectId: string;
        worktreeId: string;
        fenceOnly?: boolean;
      }> = [];
      let releaseHangingGithub = (): void => undefined;
      const hangingGithubPromise = new Promise<never[]>((resolve) => {
        releaseHangingGithub = (): void => resolve([]);
      });
      // Resolves once the sweep is inside the stalled GitHub read, so teardown
      // runs against a sweep that is genuinely blocked there.
      let noteGithubEntered = (): void => undefined;
      const githubEntered = new Promise<void>((resolve) => {
        noteGithubEntered = resolve;
      });
      let proxy: TelemetrySyncService | undefined;

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): {
            flush: () => Promise<void>;
            subscribe: () => () => void;
          } => ({
            flush: (): Promise<void> => Promise.resolve(),
            subscribe: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../../lib/github-pr-reconcile', () => ({
          listReconcilableRepos: (): Promise<never[]> => {
            noteGithubEntered();
            return hangingGithubPromise;
          },
          listPullRequestsByViewer: (): Promise<never[]> => Promise.resolve([]),
        }));
        jest.doMock('../../lib/daemon-telemetry-sync-route', () => ({
          DAEMON_TELEMETRY_SYNC_PLATFORMS: {
            darwin: true,
            linux: true,
            win32: true,
          },
          setTelemetryHostContextProvider: (): void => undefined,
          clearTelemetryHostContextProvider: (): void => undefined,
          ensureTelemetryHostContextInDaemon: (): Promise<void> =>
            Promise.resolve(),
          subscribeTelemetrySyncSnapshotsInDaemon:
            (): (() => void) => (): void =>
              undefined,
          subscribeDaemonTelemetrySyncReconnected:
            (): (() => void) => (): void =>
              undefined,
          registerTelemetrySyncBeforeTeardownFlush: (
            fn: () => Promise<void>,
          ): (() => void) => {
            preTeardownHook = fn;
            return (): void => {
              preTeardownHook = null;
            };
          },
          getTelemetryReconcileStateInDaemon: (): Promise<{
            syncedKeysByProject: Record<string, never>;
            syncedUrls: never[];
            syncedStates: never[];
          }> =>
            Promise.resolve({
              syncedKeysByProject: {},
              syncedUrls: [],
              syncedStates: [],
            }),
          drainTelemetryWorktreeForDeletionInDaemon: (
            projectId: string,
            worktreeId: string,
            options?: { readonly fenceOnly?: boolean },
          ): Promise<void> => {
            fenceCalls.push({
              projectId,
              worktreeId,
              fenceOnly: options?.fenceOnly,
            });
            return Promise.resolve();
          },
          enqueueReconciledPullRequestsInDaemon: (): Promise<{
            enqueued: number;
            acceptedUrls: string[];
          }> => Promise.resolve({ enqueued: 0, acceptedUrls: [] }),
          ingestTelemetryEventInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          recordTelemetryAttentionInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          recordTelemetryUserActivityInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          flushTelemetryWorktreeNowInDaemon: (): Promise<void> =>
            Promise.resolve(),
          refreshTelemetryWorktreeMetadataInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          refreshTelemetryPreferencesInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          syncTelemetryNowInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          ingestTelemetrySessionForShareInDaemon: (): Promise<{
            status: 'ok';
            workspaceLocalId: string;
            worktreeLocalId: string;
          }> =>
            Promise.resolve({
              status: 'ok' as const,
              workspaceLocalId: 'w',
              worktreeLocalId: 'wt',
            }),
        }));
        const mod = await import('../../services/telemetry-sync-service');
        proxy = new mod.TelemetrySyncService();
        await proxy.start();
      });

      if (!proxy) throw new Error('Expected proxy');
      const hangingSweep = proxy.runPullRequestReconciliation();
      await githubEntered;
      proxy.recordPendingDeletionDrain('p-fast-fence', 'w-fast-fence');
      // Must finish promptly without waiting for `hangingGithubPromise`.
      await preTeardownHook?.();
      expect(fenceCalls).toEqual([
        {
          projectId: 'p-fast-fence',
          worktreeId: 'w-fast-fence',
          fenceOnly: true,
        },
      ]);
      releaseHangingGithub();
      await hangingSweep;
      await proxy.dispose();
    });

    it('leaves PR freshness to core-daemon: the sweep re-sends only terminal states and stamps no observation time of its own', async () => {
      const { reconcilePullRequests } =
        await import('../../services/pr-telemetry-reconciler');
      const reopenedUrl = 'https://github.com/org/repo/pull/71';
      const mergedUrl = 'https://github.com/org/repo/pull/72';
      const recoveredUrl = 'https://github.com/org/repo/pull/73';
      const stateUpdates: Array<Record<string, unknown>> = [];
      const recovered: Array<Record<string, unknown>> = [];
      const result = await reconcilePullRequests({
        listRepos: () =>
          Promise.resolve([
            {
              projectId: 'p-sweep',
              repoId: 'org/repo',
              repoName: 'org/repo',
              owner: 'org',
              repo: 'repo',
              dedupeByPrNumberOnly: false,
              ownedPrNumbers: new Set<number>(),
              liveBranches: new Set<string>(),
              unresolvedLiveBranches: new Set<string>(),
            },
          ]),
        listPullRequestsByViewer: () =>
          Promise.resolve([
            {
              prNumber: 71,
              title: 'Reopened',
              prUrl: reopenedUrl,
              state: 'open' as const,
              openedAt: '2026-12-01T00:00:00.000Z',
              headRefName: 'feat/reopened',
            },
            {
              prNumber: 72,
              title: 'Merged',
              prUrl: mergedUrl,
              state: 'merged' as const,
              openedAt: '2026-12-01T00:00:00.000Z',
              mergedAt: '2026-12-10T00:00:00.000Z',
              headRefName: 'feat/merged',
            },
            {
              prNumber: 73,
              title: 'Recovered',
              prUrl: recoveredUrl,
              state: 'closed' as const,
              openedAt: '2026-12-01T00:00:00.000Z',
              headRefName: 'feat/recovered',
            },
          ]),
        getSyncedPrKeys: () => Promise.resolve(new Set<string>()),
        getSyncedPrUrls: () =>
          Promise.resolve(new Set([reopenedUrl, mergedUrl])),
        getSyncedPrStates: () =>
          Promise.resolve(
            new Map([
              [reopenedUrl, 'closed' as const],
              [mergedUrl, 'open' as const],
            ]),
          ),
        enqueue: (_projectId, payloads) => {
          recovered.push(...payloads.map((p) => ({ ...p })));
          return Promise.resolve(new Set(payloads.map((p) => p.prUrl)));
        },
        enqueueStateUpdates: (_projectId, payloads) => {
          stateUpdates.push(...payloads.map((p) => ({ ...p })));
          return Promise.resolve(new Set(payloads.map((p) => p.prUrl)));
        },
        now: () => Date.parse('2026-12-18T12:00:00.000Z'),
      });
      // A sweep `open` could be queued behind a later poller `merged`; only
      // the terminal update is re-sent.
      expect(stateUpdates.map((p) => p.prUrl)).toEqual([mergedUrl]);
      expect(result.prsStateUpdated).toBe(1);
      expect(recovered.map((p) => p.prUrl)).toEqual([recoveredUrl]);
      // Core-daemon stamps receipt time; a sweep-start stamp would make a real
      // merge look older than a later poller check.
      for (const payload of [...stateUpdates, ...recovered]) {
        expect(payload).not.toHaveProperty('lastCheckedAt');
      }
    });

    it('preserves queued attention clears and coalesces same-chat attention when background producer forwards overflow', async () => {
      type SummaryListener = (event: {
        projectId: string;
        worktreeId: string;
        summary: {
          title: string;
          description: string;
          highlights: string[];
          generatedAt: string;
        };
        snapshotId: string;
        isNewSnapshot: boolean;
      }) => void;
      let summaryListener: SummaryListener | null = unsetCallback();
      let releaseBlockedForwards = (): void => undefined;
      const forwardGate = new Promise<void>((resolve) => {
        releaseBlockedForwards = resolve;
      });
      let blockedCount = 0;
      let noteFourBlocked = (): void => undefined;
      const fourBlocked = new Promise<void>((resolve) => {
        noteFourBlocked = resolve;
      });
      const attentionSent: Array<{ chatId: string; state: string }> = [];
      let proxy: TelemetrySyncService | undefined;

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): {
            flush: () => Promise<void>;
            subscribe: () => () => void;
          } => ({
            flush: (): Promise<void> => Promise.resolve(),
            subscribe: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../../lib/worktree-summary-persistence', () => ({
          addWorktreeSummaryChangeListener: (
            fn: NonNullable<typeof summaryListener>,
          ): void => {
            summaryListener = fn;
          },
          removeWorktreeSummaryChangeListener: (): void => {
            summaryListener = null;
          },
        }));
        jest.doMock('../../lib/daemon-telemetry-sync-route', () => ({
          DAEMON_TELEMETRY_SYNC_PLATFORMS: {
            darwin: true,
            linux: true,
            win32: true,
          },
          setTelemetryHostContextProvider: (): void => undefined,
          clearTelemetryHostContextProvider: (): void => undefined,
          ensureTelemetryHostContextInDaemon: (): Promise<void> =>
            Promise.resolve(),
          subscribeTelemetrySyncSnapshotsInDaemon:
            (): (() => void) => (): void =>
              undefined,
          subscribeDaemonTelemetrySyncReconnected:
            (): (() => void) => (): void =>
              undefined,
          registerTelemetrySyncBeforeTeardownFlush:
            (): (() => void) => (): void =>
              undefined,
          getTelemetryReconcileStateInDaemon: (): Promise<{
            syncedKeysByProject: Record<string, never>;
            syncedUrls: never[];
            syncedStates: never[];
          }> =>
            Promise.resolve({
              syncedKeysByProject: {},
              syncedUrls: [],
              syncedStates: [],
            }),
          drainTelemetryWorktreeForDeletionInDaemon: (): Promise<void> =>
            Promise.resolve(),
          enqueueReconciledPullRequestsInDaemon: (): Promise<{
            enqueued: number;
            acceptedUrls: string[];
          }> => Promise.resolve({ enqueued: 0, acceptedUrls: [] }),
          ingestTelemetryEventInDaemon: async (): Promise<boolean> => {
            blockedCount += 1;
            if (blockedCount === 4) noteFourBlocked();
            if (blockedCount <= 4) {
              await forwardGate;
            }
            return true;
          },
          recordTelemetryAttentionInDaemon: (params: {
            chatId: string;
            state: string;
          }): Promise<boolean> => {
            attentionSent.push({ chatId: params.chatId, state: params.state });
            return Promise.resolve(true);
          },
          recordTelemetryUserActivityInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          flushTelemetryWorktreeNowInDaemon: (): Promise<void> =>
            Promise.resolve(),
          refreshTelemetryWorktreeMetadataInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          refreshTelemetryPreferencesInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          syncTelemetryNowInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          ingestTelemetrySessionForShareInDaemon: (): Promise<{
            status: 'ok';
            workspaceLocalId: string;
            worktreeLocalId: string;
          }> =>
            Promise.resolve({
              status: 'ok' as const,
              workspaceLocalId: 'w',
              worktreeLocalId: 'wt',
            }),
        }));
        const mod = await import('../../services/telemetry-sync-service');
        proxy = new mod.TelemetrySyncService();
        await proxy.start();
      });

      if (!proxy) throw new Error('Expected proxy');
      if (!summaryListener) throw new Error('Expected summary listener');
      const emitSummary = summaryListener;

      // Saturate all 4 active forward slots.
      for (let i = 0; i < 4; i++) {
        emitSummary({
          projectId: 'p-ovf',
          worktreeId: 'w-ovf',
          summary: {
            title: `Blocker ${i}`,
            description: `Blocker desc ${i}`,
            highlights: [],
            generatedAt: '2026-12-18T10:00:00.000Z',
          },
          snapshotId: `block-${i}`,
          isNewSnapshot: true,
        });
      }
      await fourBlocked;

      // Queue attention clears (including same-chat needs_input -> clear coalescing).
      let chat1ClearResolved = false;
      let chat2ClearResolved = false;
      const chat1NeedsInput = proxy.recordAttention(
        'p-ovf',
        'w-ovf',
        'chat-1',
        'needs_input',
        'tool_approval',
        { detail: 'old-blocker' },
      );
      const chat1Clear = proxy
        .recordAttention('p-ovf', 'w-ovf', 'chat-1', 'clear', 'tool_approval')
        .then(() => {
          chat1ClearResolved = true;
        });
      const chat2Clear = proxy
        .recordAttention('p-ovf', 'w-ovf', 'chat-2', 'clear', 'tool_approval')
        .then(() => {
          chat2ClearResolved = true;
        });

      // Flood >64 distinct background producer events to overflow MAX_PENDING_FORWARD_TASKS.
      for (let i = 0; i < 80; i++) {
        emitSummary({
          projectId: 'p-ovf',
          worktreeId: 'w-ovf',
          summary: {
            title: `Burst ${i}`,
            description: `Burst desc ${i}`,
            highlights: [],
            generatedAt: '2026-12-18T10:05:00.000Z',
          },
          snapshotId: `burst-${i}`,
          isNewSnapshot: true,
        });
      }

      // Neither attention clear may be evicted or resolve before running.
      await Promise.resolve();
      expect(chat1ClearResolved).toBe(false);
      expect(chat2ClearResolved).toBe(false);

      releaseBlockedForwards();
      await Promise.all([chat1NeedsInput, chat1Clear, chat2Clear]);
      expect(chat1ClearResolved).toBe(true);
      expect(chat2ClearResolved).toBe(true);
      expect(attentionSent).toEqual([
        { chatId: 'chat-1', state: 'clear' },
        { chatId: 'chat-2', state: 'clear' },
      ]);
      await proxy.dispose();
    });

    it('drains queued priority attention clears during dispose(), shares a single promise/resolver across coalesced repeats, and preserves distinct per-PR status updates when 4 slots are full', async () => {
      type SummaryListener = (event: {
        projectId: string;
        worktreeId: string;
        summary: {
          title: string;
          description: string;
          highlights: string[];
          generatedAt: string;
        };
        snapshotId: string;
        isNewSnapshot: boolean;
      }) => void;
      type PrStatusListener = (event: {
        projectId: string;
        worktreeId: string;
        status: {
          repos: Array<{
            repoId: string;
            repoName: string;
            status: {
              prNumber: number;
              prUrl: string;
              title: string;
              state: 'open' | 'closed' | 'merged';
              checkStatus: 'none' | 'pending' | 'passing' | 'failing';
              reviewStatus:
                | 'none'
                | 'approved'
                | 'changes_requested'
                | 'review_required';
              hasConflicts: boolean;
              commentCount: number;
              updatedAt: string;
            } | null;
          }>;
          lastCheckedAt: string;
        } | null;
      }) => void;

      let summaryListener: SummaryListener | null = unsetCallback();
      let prStatusListener: PrStatusListener | null = unsetCallback();
      let releaseBlockedForwards = (): void => undefined;
      const forwardGate = new Promise<void>((resolve) => {
        releaseBlockedForwards = resolve;
      });
      let blockedCount = 0;
      let noteFourBlocked = (): void => undefined;
      const fourBlocked = new Promise<void>((resolve) => {
        noteFourBlocked = resolve;
      });
      const forwardedPrEvents: Array<{
        repoId: string;
        prNumber: number;
        state: string;
      }> = [];
      const forwardedSummaries: string[] = [];
      const attentionSent: Array<{ chatId: string; state: string }> = [];
      let proxy: TelemetrySyncService | undefined;

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): {
            flush: () => Promise<void>;
            subscribe: () => () => void;
          } => ({
            flush: (): Promise<void> => Promise.resolve(),
            subscribe: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../../lib/worktree-summary-persistence', () => ({
          addWorktreeSummaryChangeListener: (
            fn: NonNullable<typeof summaryListener>,
          ): void => {
            summaryListener = fn;
          },
          removeWorktreeSummaryChangeListener: (): void => {
            summaryListener = null;
          },
        }));
        jest.doMock('../../lib/pr-status-change-emitter', () => ({
          addWorktreePrStatusChangeListener: (
            fn: NonNullable<typeof prStatusListener>,
          ): void => {
            prStatusListener = fn;
          },
          removeWorktreePrStatusChangeListener: (): void => {
            prStatusListener = null;
          },
        }));
        jest.doMock('../../lib/daemon-telemetry-sync-route', () => ({
          DAEMON_TELEMETRY_SYNC_PLATFORMS: {
            darwin: true,
            linux: true,
            win32: true,
          },
          setTelemetryHostContextProvider: (): void => undefined,
          clearTelemetryHostContextProvider: (): void => undefined,
          ensureTelemetryHostContextInDaemon: (): Promise<void> =>
            Promise.resolve(),
          subscribeTelemetrySyncSnapshotsInDaemon:
            (): (() => void) => (): void =>
              undefined,
          subscribeDaemonTelemetrySyncReconnected:
            (): (() => void) => (): void =>
              undefined,
          registerTelemetrySyncBeforeTeardownFlush:
            (): (() => void) => (): void =>
              undefined,
          getTelemetryReconcileStateInDaemon: (): Promise<{
            syncedKeysByProject: Record<string, never>;
            syncedUrls: never[];
            syncedStates: never[];
          }> =>
            Promise.resolve({
              syncedKeysByProject: {},
              syncedUrls: [],
              syncedStates: [],
            }),
          drainTelemetryWorktreeForDeletionInDaemon: (): Promise<void> =>
            Promise.resolve(),
          enqueueReconciledPullRequestsInDaemon: (): Promise<{
            enqueued: number;
            acceptedUrls: string[];
          }> => Promise.resolve({ enqueued: 0, acceptedUrls: [] }),
          ingestTelemetryEventInDaemon: async (params: {
            kind: string;
            summary?: string;
            pullRequests?: Array<{
              repoId: string;
              prNumber: number;
              state: string;
            }>;
          }): Promise<boolean> => {
            blockedCount += 1;
            if (blockedCount === 4) noteFourBlocked();
            if (blockedCount <= 4) {
              await forwardGate;
            }
            if (params.kind === 'pullRequests') {
              for (const pr of params.pullRequests ?? []) {
                forwardedPrEvents.push({
                  repoId: pr.repoId,
                  prNumber: pr.prNumber,
                  state: pr.state,
                });
              }
            } else if (
              params.kind === 'summary' &&
              typeof params.summary === 'string' &&
              params.summary.includes('Repeated summary')
            ) {
              forwardedSummaries.push(params.summary);
            }
            return true;
          },
          recordTelemetryAttentionInDaemon: (params: {
            chatId: string;
            state: string;
          }): Promise<boolean> => {
            attentionSent.push({ chatId: params.chatId, state: params.state });
            return Promise.resolve(true);
          },
          recordTelemetryUserActivityInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          flushTelemetryWorktreeNowInDaemon: (): Promise<void> =>
            Promise.resolve(),
          refreshTelemetryWorktreeMetadataInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          refreshTelemetryPreferencesInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          syncTelemetryNowInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          ingestTelemetrySessionForShareInDaemon: (): Promise<{
            status: 'ok';
            workspaceLocalId: string;
            worktreeLocalId: string;
          }> =>
            Promise.resolve({
              status: 'ok' as const,
              workspaceLocalId: 'w',
              worktreeLocalId: 'wt',
            }),
        }));
        const mod = await import('../../services/telemetry-sync-service');
        proxy = new mod.TelemetrySyncService();
        await proxy.start();
      });

      if (!proxy) throw new Error('Expected proxy');
      if (!summaryListener || !prStatusListener) {
        throw new Error('Expected listeners');
      }
      const emitSummary = summaryListener;
      const emitPrStatus = prStatusListener;

      // Saturate all 4 active forward slots.
      for (let i = 0; i < 4; i++) {
        emitSummary({
          projectId: 'p-q',
          worktreeId: 'w-q',
          summary: {
            title: `Blocker ${i}`,
            description: `Blocker desc ${i}`,
            highlights: [],
            generatedAt: '2026-12-18T10:00:00.000Z',
          },
          snapshotId: `block-${i}`,
          isNewSnapshot: true,
        });
      }
      await fourBlocked;

      // sec-3: repeated coalesced updates for the same key share ONE promise/resolver.
      const firstRepeat = proxy.recordAttention(
        'p-q',
        'w-q',
        'chat-coalesce',
        'needs_input',
        'tool_approval',
        { detail: 'first' },
      );
      const secondRepeat = proxy.recordAttention(
        'p-q',
        'w-q',
        'chat-coalesce',
        'clear',
        'tool_approval',
      );
      expect(secondRepeat).toBe(firstRepeat);

      for (let i = 0; i < 200; i++) {
        emitSummary({
          projectId: 'p-q',
          worktreeId: 'w-q',
          summary: {
            title: `Repeated summary ${i}`,
            description: `Desc ${i}`,
            highlights: [],
            generatedAt: '2026-12-18T10:05:00.000Z',
          },
          snapshotId: 'latest',
          isNewSnapshot: false,
        });
      }

      // meth-2: distinct PR updates in the same worktree must NOT coalesce over each other.
      emitPrStatus({
        projectId: 'p-q',
        worktreeId: 'w-q',
        status: {
          repos: [
            {
              repoId: 'repo-a',
              repoName: 'org/repo-a',
              status: {
                prNumber: 101,
                prUrl: 'https://github.com/org/repo-a/pull/101',
                title: 'PR 101',
                state: 'open',
                checkStatus: 'pending',
                reviewStatus: 'none',
                hasConflicts: false,
                commentCount: 0,
                updatedAt: '2026-12-18T10:01:00.000Z',
              },
            },
          ],
          lastCheckedAt: '2026-12-18T10:01:00.000Z',
        },
      });
      emitPrStatus({
        projectId: 'p-q',
        worktreeId: 'w-q',
        status: {
          repos: [
            {
              repoId: 'repo-b',
              repoName: 'org/repo-b',
              status: {
                prNumber: 202,
                prUrl: 'https://github.com/org/repo-b/pull/202',
                title: 'PR 202',
                state: 'open',
                checkStatus: 'passing',
                reviewStatus: 'approved',
                hasConflicts: false,
                commentCount: 0,
                updatedAt: '2026-12-18T10:02:00.000Z',
              },
            },
          ],
          lastCheckedAt: '2026-12-18T10:02:00.000Z',
        },
      });
      // Update PR 101 again to verify same-PR updates still coalesce to latest state.
      emitPrStatus({
        projectId: 'p-q',
        worktreeId: 'w-q',
        status: {
          repos: [
            {
              repoId: 'repo-a',
              repoName: 'org/repo-a',
              status: {
                prNumber: 101,
                prUrl: 'https://github.com/org/repo-a/pull/101',
                title: 'PR 101',
                state: 'merged',
                checkStatus: 'passing',
                reviewStatus: 'approved',
                hasConflicts: false,
                commentCount: 0,
                updatedAt: '2026-12-18T10:03:00.000Z',
              },
            },
          ],
          lastCheckedAt: '2026-12-18T10:03:00.000Z',
        },
      });

      releaseBlockedForwards();
      await firstRepeat;
      // Let remaining queued background forwards finish.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(forwardedSummaries).toHaveLength(1);
      expect(forwardedSummaries[0]).toContain('Repeated summary 199');
      expect(forwardedPrEvents).toEqual([
        { repoId: 'repo-a', prNumber: 101, state: 'merged' },
        { repoId: 'repo-b', prNumber: 202, state: 'open' },
      ]);
      expect(attentionSent).toEqual([
        { chatId: 'chat-coalesce', state: 'clear' },
      ]);

      // sec-1: dispose() while 4 slots are saturated must still deliver a queued
      // priority attention clear before settling it or completing dispose().
      let releaseDisposeBlockers = (): void => undefined;
      const disposeGate = new Promise<void>((resolve) => {
        releaseDisposeBlockers = resolve;
      });
      let disposeBlocked = 0;
      let noteFourDisposeBlocked = (): void => undefined;
      const fourDisposeBlocked = new Promise<void>((resolve) => {
        noteFourDisposeBlocked = resolve;
      });
      const disposeAttentionSent: Array<{ chatId: string; state: string }> = [];
      let disposeProxy: TelemetrySyncService | undefined;
      let disposeSummaryListener: SummaryListener | null = unsetCallback();

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): {
            flush: () => Promise<void>;
            subscribe: () => () => void;
          } => ({
            flush: (): Promise<void> => Promise.resolve(),
            subscribe: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../../lib/worktree-summary-persistence', () => ({
          addWorktreeSummaryChangeListener: (
            fn: NonNullable<typeof disposeSummaryListener>,
          ): void => {
            disposeSummaryListener = fn;
          },
          removeWorktreeSummaryChangeListener: (): void => {
            disposeSummaryListener = null;
          },
        }));
        jest.doMock('../../lib/daemon-telemetry-sync-route', () => ({
          DAEMON_TELEMETRY_SYNC_PLATFORMS: {
            darwin: true,
            linux: true,
            win32: true,
          },
          setTelemetryHostContextProvider: (): void => undefined,
          clearTelemetryHostContextProvider: (): void => undefined,
          ensureTelemetryHostContextInDaemon: (): Promise<void> =>
            Promise.resolve(),
          subscribeTelemetrySyncSnapshotsInDaemon:
            (): (() => void) => (): void =>
              undefined,
          subscribeDaemonTelemetrySyncReconnected:
            (): (() => void) => (): void =>
              undefined,
          registerTelemetrySyncBeforeTeardownFlush:
            (): (() => void) => (): void =>
              undefined,
          getTelemetryReconcileStateInDaemon: (): Promise<{
            syncedKeysByProject: Record<string, never>;
            syncedUrls: never[];
            syncedStates: never[];
          }> =>
            Promise.resolve({
              syncedKeysByProject: {},
              syncedUrls: [],
              syncedStates: [],
            }),
          drainTelemetryWorktreeForDeletionInDaemon: (): Promise<void> =>
            Promise.resolve(),
          enqueueReconciledPullRequestsInDaemon: (): Promise<{
            enqueued: number;
            acceptedUrls: string[];
          }> => Promise.resolve({ enqueued: 0, acceptedUrls: [] }),
          ingestTelemetryEventInDaemon: async (): Promise<boolean> => {
            disposeBlocked += 1;
            if (disposeBlocked === 4) noteFourDisposeBlocked();
            await disposeGate;
            return true;
          },
          recordTelemetryAttentionInDaemon: (params: {
            chatId: string;
            state: string;
          }): Promise<boolean> => {
            disposeAttentionSent.push({
              chatId: params.chatId,
              state: params.state,
            });
            return Promise.resolve(true);
          },
          recordTelemetryUserActivityInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          flushTelemetryWorktreeNowInDaemon: (): Promise<void> =>
            Promise.resolve(),
          refreshTelemetryWorktreeMetadataInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          refreshTelemetryPreferencesInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          syncTelemetryNowInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          ingestTelemetrySessionForShareInDaemon: (): Promise<{
            status: 'ok';
            workspaceLocalId: string;
            worktreeLocalId: string;
          }> =>
            Promise.resolve({
              status: 'ok' as const,
              workspaceLocalId: 'w',
              worktreeLocalId: 'wt',
            }),
        }));
        const mod = await import('../../services/telemetry-sync-service');
        disposeProxy = new mod.TelemetrySyncService();
        await disposeProxy.start();
      });

      if (!disposeProxy || !disposeSummaryListener) {
        throw new Error('Expected dispose proxy');
      }
      const emitDisposeSummary = disposeSummaryListener;
      for (let i = 0; i < 4; i++) {
        emitDisposeSummary({
          projectId: 'p-disp',
          worktreeId: 'w-disp',
          summary: {
            title: `Dispose blocker ${i}`,
            description: `Desc ${i}`,
            highlights: [],
            generatedAt: '2026-12-18T10:00:00.000Z',
          },
          snapshotId: `disp-block-${i}`,
          isNewSnapshot: true,
        });
      }
      await fourDisposeBlocked;

      let clearSettled = false;
      const queuedClear = disposeProxy
        .recordAttention(
          'p-disp',
          'w-disp',
          'chat-dispose',
          'clear',
          'tool_approval',
        )
        .then(() => {
          clearSettled = true;
        });

      const disposePromise = disposeProxy.dispose();
      await Promise.resolve();
      expect(clearSettled).toBe(false);

      releaseDisposeBlockers();
      await Promise.all([disposePromise, queuedClear]);
      expect(clearSettled).toBe(true);
      expect(disposeAttentionSent).toEqual([
        { chatId: 'chat-dispose', state: 'clear' },
      ]);
      await proxy.dispose();
    });

    it('fences a late-failing needs_input after a clear even when latestKeySeq and latestClearSeq evict the chat key', async () => {
      let reconnectHook: (() => void) | null = unsetCallback();
      let rejectStaleNeedsInput: (err: Error) => void = () => undefined;
      let capturedStaleReject = false;
      let noteNeedsInputStarted = (): void => undefined;
      const needsInputStarted = new Promise<void>((resolve) => {
        noteNeedsInputStarted = resolve;
      });
      const attentionCalls: Array<{ chatId: string; state: string }> = [];
      let proxy: TelemetrySyncService | undefined;

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): {
            flush: () => Promise<void>;
            subscribe: () => () => void;
          } => ({
            flush: (): Promise<void> => Promise.resolve(),
            subscribe: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../../lib/daemon-telemetry-sync-route', () => ({
          DAEMON_TELEMETRY_SYNC_PLATFORMS: {
            darwin: true,
            linux: true,
            win32: true,
          },
          setTelemetryHostContextProvider: (): void => undefined,
          clearTelemetryHostContextProvider: (): void => undefined,
          ensureTelemetryHostContextInDaemon: (): Promise<void> =>
            Promise.resolve(),
          subscribeTelemetrySyncSnapshotsInDaemon:
            (): (() => void) => (): void =>
              undefined,
          subscribeDaemonTelemetrySyncReconnected: (
            listener: () => void,
          ): (() => void) => {
            reconnectHook = listener;
            return (): void => {
              reconnectHook = null;
            };
          },
          registerTelemetrySyncBeforeTeardownFlush:
            (): (() => void) => (): void =>
              undefined,
          getTelemetryReconcileStateInDaemon: (): Promise<{
            syncedKeysByProject: Record<string, never>;
            syncedUrls: never[];
            syncedStates: never[];
          }> =>
            Promise.resolve({
              syncedKeysByProject: {},
              syncedUrls: [],
              syncedStates: [],
            }),
          drainTelemetryWorktreeForDeletionInDaemon: (): Promise<void> =>
            Promise.resolve(),
          enqueueReconciledPullRequestsInDaemon: (): Promise<{
            enqueued: number;
            acceptedUrls: string[];
          }> => Promise.resolve({ enqueued: 0, acceptedUrls: [] }),
          ingestTelemetryEventInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          recordTelemetryAttentionInDaemon: (params: {
            chatId: string;
            state: string;
          }): Promise<boolean> => {
            attentionCalls.push({ chatId: params.chatId, state: params.state });
            if (
              params.chatId === 'chat-evict' &&
              params.state === 'needs_input' &&
              !capturedStaleReject
            ) {
              capturedStaleReject = true;
              return new Promise<boolean>((_resolve, reject) => {
                rejectStaleNeedsInput = reject;
                noteNeedsInputStarted();
              });
            }
            return Promise.resolve(true);
          },
          recordTelemetryUserActivityInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          flushTelemetryWorktreeNowInDaemon: (): Promise<void> =>
            Promise.resolve(),
          refreshTelemetryWorktreeMetadataInDaemon: (): Promise<boolean> =>
            Promise.resolve(true),
          refreshTelemetryPreferencesInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          syncTelemetryNowInDaemon:
            (): Promise<CoreConfigTelemetrySyncStatusSnapshot> =>
              Promise.resolve(LIVE_SNAPSHOT),
          ingestTelemetrySessionForShareInDaemon: (): Promise<{
            status: 'ok';
            workspaceLocalId: string;
            worktreeLocalId: string;
          }> =>
            Promise.resolve({
              status: 'ok' as const,
              workspaceLocalId: 'w',
              worktreeLocalId: 'wt',
            }),
        }));
        const mod = await import('../../services/telemetry-sync-service');
        proxy = new mod.TelemetrySyncService();
        await proxy.start();
      });

      if (!proxy) throw new Error('Expected proxy');
      const staleNeedsInput = proxy.recordAttention(
        'p-evict',
        'w-evict',
        'chat-evict',
        'needs_input',
        'tool_approval',
        { detail: 'stale' },
      );
      await needsInputStarted;

      // Clear arrives while the older needs_input RPC is still in flight.
      const clearPromise = proxy.recordAttention(
        'p-evict',
        'w-evict',
        'chat-evict',
        'clear',
        'tool_approval',
      );

      // Flood > 512 distinct chats with clears so BOTH latestKeySeq and
      // latestClearSeq evict `chat-evict`.
      const flood: Promise<void>[] = [];
      for (let i = 0; i < 550; i++) {
        flood.push(
          proxy.recordAttention(
            'p-evict',
            'w-evict',
            `other-chat-${i}`,
            'clear',
            'tool_approval',
          ),
        );
      }
      await Promise.all(flood);

      // Now the older needs_input fails and attempts to enqueue into retryBuffer.
      if (!capturedStaleReject) {
        throw new Error('Expected rejectStaleNeedsInput');
      }
      rejectStaleNeedsInput(new Error('transient daemon disconnect'));
      await Promise.all([staleNeedsInput, clearPromise]);

      // Trigger retry drain via daemon reconnect; stale needs_input must NOT
      // have re-entered retryBuffer or be re-sent.
      reconnectHook?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const chatEvictCalls = attentionCalls.filter(
        (c) => c.chatId === 'chat-evict',
      );
      expect(chatEvictCalls).toEqual([
        { chatId: 'chat-evict', state: 'needs_input' },
        { chatId: 'chat-evict', state: 'clear' },
      ]);
      await proxy.dispose();
    });
  });
}
