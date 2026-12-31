import type { StoredDelegation } from '@canopy/core-runtime/node/chat/delegation/broker';
import { registerDaemonCodexSeedRouteSuite } from './daemon-codex-seed-route-suite';
import { registerDaemonClaudeWorkerRuntimeRouteSuite } from './daemon-claude-worker-runtime-route-suite';
import { registerDaemonCommandSpoolRouteSuite } from './daemon-command-spool-route-suite';
import { registerDaemonChatPluginRouteSuite } from './daemon-chat-plugin-route-suite';
import { registerDaemonClaudeWorkerRunnerRouteSuite } from './daemon-claude-worker-runner-route-suite';
import { registerDaemonTelemetrySyncRouteSuite } from './daemon-telemetry-sync-route-suite';
import { registerDaemonTerminalProfileRouteSuite } from './daemon-terminal-profile-route-suite';
import { registerDaemonWorkspaceAccRouteSuite } from './daemon-workspace-acc-route-suite';
import { registerDaemonProviderUsageFollowupSuite } from './daemon-provider-usage-followup-suite';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type * as CostReadRoute from '../../lib/daemon-cost-read-route';
import type * as ObsReadRoute from '../daemon-observability-read-route';
import type * as ObsAdapterModule from '../core-observability-adapter';
import type * as ObsReadDaemon from '../../../../../core-daemon/src/observability-reads';
import type * as ObsServiceModule from '../../observability/service';
import type * as ObsRuntime from '@canopy/core-runtime/observability';
import type * as ObsProtocol from '@canopy/protocol/observability';
import type * as CostReadView from '@canopy/protocol/cost-view';
import type * as CostReadErrors from '../../cost-index/errors';
import type * as CostReadAdapter from '../core-cost-adapter';
import type * as CostReadNodeFs from 'node:fs/promises';
import type * as CostReadNodeOs from 'node:os';
import type * as CostReadNodePath from 'node:path';
import type * as ArchiveListCoreClient from '@canopy/core-client';
import type * as ArchiveListElectronDaemonConnection from '../electron-daemon-connection';
import type * as DelegationControlCoreRuntime from '@canopy/core-runtime';
import type * as CoreRuntimeErrorsModule from '@canopy/core-runtime/runtime/errors';
import type * as DelegationReadsRouteModule from '../daemon-delegation-route';
import type * as LifetimeStatusModule from '../../agents/delegation/lifetime-status';
import type * as SearchRouteModule from '../daemon-search-route';
import type * as SearchIndexRouteModule from '../daemon-search-index-route';
import type * as ChatSearchServiceModule from '../../chat-search/service';
import type * as SearchAdapterModule from '../core-search-adapter';
import type * as DesktopRuntimeModule from '../desktop-runtime';
import type * as DesktopRuntimeIdentityModule from '../desktop-runtime-identity';
import type * as AgentHostingModule from '@canopy/core-runtime/node/agent/hosting';
import type * as StorageOwnershipModule from '@canopy/core-runtime/storage';
import type * as PersistenceBridgeModule from '../../../renderer/src/lib/panels/persistence-bridge';
import type * as PanelLayoutStoreModule from '../../../renderer/src/stores/panelLayoutStore';
import type * as ProtocolCanopyCoreModule from '@canopy/protocol/canopy-core';
import type * as DaemonClaudeModsRoute from '../../lib/daemon-claude-mods-route';
import type * as PreferencesDaemonClientModule from '../preferences-daemon-client';
import type * as PreferenceCommitEffectsModule from '../../lib/preference-commit-effects';
import type * as PreferenceOutboxModule from '../../lib/preference-outbox';
import type * as PreferencesDefaultsModule from '@canopy/desktop-shared/node/preferences/defaults';
import type * as ClaudeModConsentEpochModule from '@canopy/desktop-shared/node/claude/claude-mod-consent-epoch';
import type * as StarRouteModule from '../daemon-source-repository-star-route';
import type * as CoreIntegrationAdapterModule from '../core-integration-adapter';
import type * as LinearIntegrationDispatchModule from '../linear-integration-dispatch';
import type * as IntegrationConnectionsRouteModule from '../daemon-integration-connections-route';
import type * as CredentialValidateDispatchModule from '../credential-validate-dispatch';
import type * as CloudKeyValidateRouteModule from '../../canopy-cloud/daemon-cloud-key-validate-route';
import type {
  GitHubCliObservation,
  GitHubCliStarOutcome,
} from '@canopy/core-runtime/node/github';
import type * as CliStatusRouteModule from '../daemon-github-cli-status-route';
import type * as GitHubAuthModule from '../../lib/github-auth';
import type { CoreIntegrationGitHubCliStatusReadResult } from '@canopy/protocol/canopy-core';
import type * as NodeFsSync from 'node:fs';
import type * as ElectronDaemonAccessModule from '../electron-daemon-access';
import type * as DaemonPanelLayoutRouteModule from '../../panels/daemon-panel-layout-route';
import type * as PanelLayoutPersistenceModule from '../../panels/persistence';
import type * as PanelLayoutIpcModule from '../../ipc/panel-layout';
import type * as SurfaceAllowlistModule from '../renderer-relay/surface-allowlist';
import type * as InterfaceAllowlistGenModule from '../renderer-relay/interface-allowlist.generated';

// Keep one copy of the real protocol schemas across isolated route loads.
// Rebuilding the catalog for every registry exhausts the Jest worker heap.
const protocol = jest.requireActual<typeof ProtocolCanopyCoreModule>(
  '@canopy/protocol/canopy-core',
);
const protocolCore = jest.requireActual<object>(
  '@canopy/protocol/canopy-core/core',
);
jest.doMock('@canopy/protocol/canopy-core', () => protocol);
jest.doMock('@canopy/protocol/canopy-core/core', () => protocolCore);

describe('daemon cost read route', () => {
  /**
   * Electron main's cost scope and chat reads on its daemon session on macOS
   * and Linux (CAN-9231). Main reads in process on Windows (CAN-5771 D19: no
   * owner credential), while the daemon is latched or unreachable, when its
   * host can't be set up, for a scope it resolves to nothing, fences or hasn't
   * fully scanned, when the daemon leaves the read to it
   * (capability_unavailable) or the lease has lapsed, and when a fence, scan
   * or incarnation changes while the daemon reads. A
   * cost not_found from the daemon is the answer. Workflow run costs route the
   * same way (CAN-9910); the refresh never reaches the daemon. On a served
   * read main overlays only the proxy account labels and whether a chat is
   * running. The equivalence rows read one fixture through the daemon's
   * reader and through main's store.
   */
  describe('observability usage and tab summary reads on the daemon (CAN-9905)', () => {
    const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
    const mockFilesContext = jest.fn<Promise<unknown>, []>();
    const mockIsLatched = jest.fn<boolean, []>();
    const mockSetConsumerEnabled = jest.fn<void, [string, boolean]>();
    const mockNoteFallback = jest.fn<void, [string, string]>();
    const mockPlatform = jest.fn<string, []>();

    let route: typeof ObsReadRoute;
    let query: jest.Mock;
    let state: ObsServiceModule.ObservabilityReadRouteState;

    const now = new Date();
    const todayIso = now.toISOString();
    const todayDay = todayIso.slice(0, 10);
    const startDate = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const endDate = new Date(now.getTime() + 60 * 60 * 1000).toISOString();

    function stubModel(): {
      model: ObsRuntime.ObservabilityReadModel;
      spies: {
        loadAuditOverview: jest.Mock;
        loadHistory: jest.Mock;
        loadTranscript: jest.Mock;
        loadUsageTimeseries: jest.Mock;
        loadUsageMetrics: jest.Mock;
        loadUsageMetricsView: jest.Mock;
        loadUsageTabSummary: jest.Mock;
      };
    } {
      const spies = {
        loadAuditOverview: jest.fn(() => ({
          version: 1 as const,
          historicalMode: 'forward-only' as const,
          retentionDays: 7,
          recentEntries: [],
        })),
        loadHistory: jest.fn(() => Promise.resolve({ entries: [] })),
        loadTranscript: jest.fn(() =>
          Promise.resolve({ type: 'not_available' as const }),
        ),
        loadUsageTimeseries: jest.fn(() =>
          Promise.resolve({ kind: 'tokens' as const, buckets: [] }),
        ),
        loadUsageMetrics: jest.fn(
          (): Promise<ObsProtocol.UsageMetricsResponse> =>
            Promise.resolve({
              updatedAt: new Date().toISOString(),
              retentionDays: 7,
              worktrees: {
                created: { total: 0, rows: [] },
                merged: { total: 0, rows: [] },
                deletedWithChanges: { total: 0, rows: [] },
                deletedWithoutChanges: { total: 0, rows: [] },
                deletionAgeMs: { total: 0, rows: [] },
              },
              chats: {
                turnCountsPerChat: { total: 0, rows: [] },
                turnCountsPerWorktree: { total: 0, rows: [] },
                turnDurationMs: { total: 0, rows: [] },
                toolCallsPerTurn: { total: 0, rows: [] },
                toolCallsPerChat: { total: 0, rows: [] },
                toolCallsPerWorktree: { total: 0, rows: [] },
                statusCounts: [],
              },
              plans: {
                created: { total: 0, rows: [] },
                updated: { total: 0, rows: [] },
                approved: { total: 0, rows: [] },
                createdPerWorktree: { total: 0, rows: [] },
                updatedPerWorktree: { total: 0, rows: [] },
                approvedPerWorktree: { total: 0, rows: [] },
              },
              tools: {
                byCategory: [],
                byProvider: { total: 0, rows: [] },
                byInitiationSource: { total: 0, rows: [] },
              },
            }),
        ),
        loadUsageMetricsView: jest.fn(
          (): Promise<ObsProtocol.UsageMetricsViewResponse> =>
            Promise.resolve({
              rows: [],
              resolvedWindow: { start: startDate, end: endDate },
              earliestEventAt: startDate,
            }),
        ),
        loadUsageTabSummary: jest.fn(
          (): Promise<ObsProtocol.UsageTabSummaryResponse> =>
            Promise.resolve({
              tab: 'tokens',
              cards: [],
              earliestEventAt: startDate,
              resolvedWindows: {
                last7d: { start: startDate, end: endDate },
                prior7d: { start: startDate, end: endDate },
                allTime: { start: startDate, end: endDate },
              },
            }),
        ),
      };
      return {
        spies,
        model: {
          ...spies,
          getRetentionDays: () => 7,
          subscribe: () => (): void => undefined,
        },
      };
    }

    beforeEach(() => {
      jest.resetModules();
      query = jest.fn();
      state = { pendingWrites: false, generation: 1 };
      mockGet.mockReset();
      mockGet.mockResolvedValue({
        client: { query, signal: new AbortController().signal },
      });
      mockFilesContext.mockReset();
      mockFilesContext.mockResolvedValue({ authorityId: 'auth-obs' });
      mockIsLatched.mockReset();
      mockIsLatched.mockReturnValue(false);
      mockSetConsumerEnabled.mockReset();
      mockNoteFallback.mockReset();
      mockPlatform.mockReset();
      mockPlatform.mockReturnValue('darwin');

      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<Record<string, unknown>>('@canopy/core-platform'),
        hostPlatformOperatingSystem: mockPlatform,
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): { get: jest.Mock } => ({
          get: mockGet,
        }),
        getElectronDaemonFilesContext: mockFilesContext,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: jest.Mock;
          setConsumerEnabled: jest.Mock;
          noteFallback: jest.Mock;
        } => ({
          isLatched: mockIsLatched,
          setConsumerEnabled: mockSetConsumerEnabled,
          noteFallback: mockNoteFallback,
        }),
      }));

      route = jest.requireActual<typeof ObsReadRoute>(
        '../daemon-observability-read-route',
      );
    });

    afterAll(() => {
      // Registrations and cached modules must not escape into later route suites.
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../electron-daemon-health');
      jest.resetModules();
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'routes usage queries, tab summaries, audit lists and the overview on %s and keeps the stream overview and transcripts in process',
      async (platform) => {
        mockPlatform.mockReturnValue(platform);
        const { model, spies } = stubModel();
        const enrich = jest.fn(
          (
            page: ObsProtocol.AgentAuditHistoryResponse,
          ): Promise<ObsProtocol.AgentAuditHistoryResponse> =>
            Promise.resolve(page),
        );
        const routed = route.routeObservabilityReadsOnDaemon(
          model,
          () => state,
          enrich,
        );

        const daemonTimeseries: ObsProtocol.UsageTimeseriesResponse = {
          kind: 'tokens',
          buckets: [],
        };
        const daemonMetrics =
          (await spies.loadUsageMetrics()) as ObsProtocol.UsageMetricsResponse;
        spies.loadUsageMetrics.mockClear();
        const daemonView =
          (await spies.loadUsageMetricsView()) as ObsProtocol.UsageMetricsViewResponse;
        spies.loadUsageMetricsView.mockClear();
        const daemonTabSummary =
          (await spies.loadUsageTabSummary()) as ObsProtocol.UsageTabSummaryResponse;
        spies.loadUsageTabSummary.mockClear();

        query
          .mockResolvedValueOnce({
            kind: 'timeseries',
            result: daemonTimeseries,
          })
          .mockResolvedValueOnce({ kind: 'metrics', result: daemonMetrics })
          .mockResolvedValueOnce({ kind: 'view', result: daemonView })
          .mockResolvedValueOnce({ kind: 'tab', result: daemonTabSummary });

        const tsReq: ObsProtocol.UsageTimeseriesRequest = {
          startDate,
          endDate,
          bucket: 'day',
        };
        const metricsReq: ObsProtocol.UsageMetricsRequest = {
          startDate,
          endDate,
        };
        const viewReq: ObsProtocol.UsageMetricsViewRequest = {
          tab: 'tokens',
          metric: 'token_total',
          groupBy: 'provider',
          window: { kind: 'allTime' },
        };
        const tabReq: ObsProtocol.UsageTabSummaryRequest = { tab: 'cost' };

        expect(await routed.loadUsageTimeseries(tsReq)).toEqual(
          daemonTimeseries,
        );
        expect(await routed.loadUsageMetrics(metricsReq)).toEqual(
          daemonMetrics,
        );
        expect(await routed.loadUsageMetricsView(viewReq)).toEqual(daemonView);
        expect(await routed.loadUsageTabSummary(tabReq)).toEqual(
          daemonTabSummary,
        );

        expect(query).toHaveBeenNthCalledWith(
          1,
          'core.observability.usage.query',
          { kind: 'timeseries', request: tsReq },
        );
        expect(query).toHaveBeenNthCalledWith(
          2,
          'core.observability.usage.query',
          { kind: 'metrics', request: metricsReq },
        );
        expect(query).toHaveBeenNthCalledWith(
          3,
          'core.observability.usage.query',
          { kind: 'view', request: viewReq },
        );
        expect(query).toHaveBeenNthCalledWith(
          4,
          'core.observability.summary.get',
          { kind: 'tab', request: tabReq },
        );
        expect(spies.loadUsageTimeseries).not.toHaveBeenCalled();
        expect(spies.loadUsageMetrics).not.toHaveBeenCalled();
        expect(spies.loadUsageMetricsView).not.toHaveBeenCalled();
        expect(spies.loadUsageTabSummary).not.toHaveBeenCalled();
        expect(mockSetConsumerEnabled).toHaveBeenCalledWith(
          'observability_reads',
          true,
        );

        // Audit history pages come from the daemon; main only enriches them.
        const daemonPage: ObsProtocol.AgentAuditHistoryResponse = {
          entries: [],
          nextCursor: 'audit-9',
        };
        query.mockResolvedValueOnce(daemonPage);
        const historyReq: ObsProtocol.AgentAuditHistoryRequest = {
          projectId: 'proj-1',
          limit: 20,
        };
        expect(await routed.loadHistory(historyReq)).toEqual(daemonPage);
        expect(query).toHaveBeenNthCalledWith(
          5,
          'core.observability.audit.list',
          historyReq,
        );
        expect(enrich).toHaveBeenCalledWith(daemonPage);
        expect(spies.loadHistory).not.toHaveBeenCalled();

        // The summary overview comes from the daemon too (CAN-9913).
        const daemonOverview = {
          version: 1 as const,
          historicalMode: 'forward-only' as const,
          retentionDays: 21,
          recentEntries: [],
        };
        query.mockResolvedValueOnce({
          kind: 'overview',
          overview: daemonOverview,
        });
        await expect(routed.readAuditOverview?.()).resolves.toEqual(
          daemonOverview,
        );
        const overviewCall = query.mock.calls[5] as unknown[];
        expect(overviewCall.slice(0, 2)).toEqual([
          'core.observability.summary.get',
          { kind: 'overview' },
        ]);
        // The call carries the overview's deadline: as a signal, and as
        // metadata so the daemon's scan stops with it.
        const overviewOptions = overviewCall[2] as
          | { signal?: unknown; metadata?: { deadlineAt?: string } }
          | undefined;
        expect(overviewOptions?.signal).toBeInstanceOf(AbortSignal);
        expect(
          Date.parse(overviewOptions?.metadata?.deadlineAt ?? '') - Date.now(),
        ).toBeLessThanOrEqual(route.OVERVIEW_DAEMON_DEADLINE_MS);
        expect(enrich).toHaveBeenLastCalledWith({ entries: [] });

        // The stream's synchronous overview and transcripts on this model
        // never contact the daemon.
        routed.loadAuditOverview();
        await routed.loadTranscript({
          id: 'audit-1',
          eventType: 'worktree_chat',
          startedAt: todayIso,
        });
        expect(query).toHaveBeenCalledTimes(6);
        expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);
        expect(spies.loadTranscript).toHaveBeenCalledTimes(1);
      },
    );

    it('serves the overview from daemon rows with main enrichment, and reads in process when main state could differ', async () => {
      mockPlatform.mockReturnValue('linux');
      const { model, spies } = stubModel();
      const row = (
        id: string,
        extra: Partial<ObsProtocol.AgentAuditEntry> = {},
      ): ObsProtocol.AgentAuditEntry =>
        ({
          id,
          eventType: 'worktree_chat',
          status: 'success',
          provider: 'claude',
          label: id,
          startedAt: todayIso,
          completedAt: todayIso,
          projectId: 'code-review',
          worktreeId: `wt-${id}`,
          hasTranscript: true,
          ...extra,
        }) as unknown as ObsProtocol.AgentAuditEntry;
      // Main's history projection adds availability, current owners and the
      // context workspace; the overview keeps only what each row was saved
      // with, as main's in-process overview does.
      const enrich = jest.fn(
        (
          page: ObsProtocol.AgentAuditHistoryResponse,
        ): Promise<ObsProtocol.AgentAuditHistoryResponse> =>
          Promise.resolve({
            ...page,
            entries: page.entries.map((entry) => ({
              ...entry,
              hasTranscript: false,
              worktreeId: `${entry.worktreeId ?? ''}-current`,
              contextWorkspaceId: 'ws-ctx',
            })),
          }),
      );
      const routed = route.routeObservabilityReadsOnDaemon(
        model,
        () => state,
        enrich,
      );
      const overviewOf = (
        recentEntries: ObsProtocol.AgentAuditEntry[],
      ): unknown => ({
        kind: 'overview',
        overview: {
          version: 1,
          historicalMode: 'forward-only',
          retentionDays: 9,
          recentEntries,
        },
      });

      query.mockResolvedValueOnce(
        overviewOf([row('a'), row('b', { contextWorkspaceId: 'ws-saved' })]),
      );
      const served = await routed.readAuditOverview?.();
      expect(served).toEqual({
        version: 1,
        historicalMode: 'forward-only',
        retentionDays: 9,
        recentEntries: [
          { ...row('a'), hasTranscript: false, worktreeId: 'wt-a-current' },
          {
            ...row('b'),
            hasTranscript: false,
            worktreeId: 'wt-b-current',
            contextWorkspaceId: 'ws-saved',
          },
        ],
      });
      expect(served?.recentEntries[0]).not.toHaveProperty('contextWorkspaceId');
      expect(enrich).toHaveBeenCalledTimes(1);
      expect(spies.loadAuditOverview).not.toHaveBeenCalled();

      // Running turns or unflushed rows: main's live rows are the answer.
      query.mockClear();
      enrich.mockClear();
      state = { pendingWrites: true, generation: 1 };
      await routed.readAuditOverview?.();
      expect(query).not.toHaveBeenCalled();
      expect(enrich).not.toHaveBeenCalled();
      expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);

      // A write or purge while the rows are read or enriched discards them.
      state = { pendingWrites: false, generation: 2 };
      spies.loadAuditOverview.mockClear();
      query.mockImplementationOnce(() => {
        state = { pendingWrites: false, generation: 3 };
        return Promise.resolve(overviewOf([row('a')]));
      });
      await routed.readAuditOverview?.();
      expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);

      // A daemon that predates the overview leaves it to main.
      const { CanopyClientError } = jest.requireActual<
        typeof ArchiveListCoreClient
      >('@canopy/core-client');
      spies.loadAuditOverview.mockClear();
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message:
            "The daemon doesn't serve this observability read (overview).",
          retry: { kind: 'never' },
        }),
      );
      await routed.readAuditOverview?.();
      expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);

      // Work `prepare` awaits (the owner lookup) is inside the freshness
      // check: a write landing while it waits discards the daemon rows, and
      // the lookup runs again on main's rows.
      spies.loadAuditOverview.mockClear();
      state = { pendingWrites: false, generation: 4 };
      query.mockResolvedValueOnce(overviewOf([row('a')]));
      const prepare = jest.fn((): Promise<void> => {
        if (prepare.mock.calls.length === 1)
          state = { pendingWrites: false, generation: 5 };
        return Promise.resolve();
      });
      await routed.readAuditOverview?.(prepare);
      expect(prepare).toHaveBeenCalledTimes(2);
      // Main's rows are read once for the lookup and once for the answer.
      expect(spies.loadAuditOverview).toHaveBeenCalledTimes(2);

      // An unreachable or latched daemon leaves the overview to main's live
      // rows (main is their single writer), so load-snapshot and its host-fed
      // provider usage never fail with the daemon.
      spies.loadAuditOverview.mockClear();
      enrich.mockClear();
      mockNoteFallback.mockClear();
      mockFilesContext.mockRejectedValueOnce(new Error('offline'));
      await routed.readAuditOverview?.();
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'observability_reads',
        'host_unavailable',
      );
      expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);
      expect(enrich).not.toHaveBeenCalled();
      spies.loadAuditOverview.mockClear();
      query.mockClear();
      mockIsLatched.mockReturnValueOnce(true);
      await routed.readAuditOverview?.();
      expect(query).not.toHaveBeenCalled();
      expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);
      // The other reads still fail closed.
      mockIsLatched.mockReturnValueOnce(true);
      await expect(routed.loadHistory({})).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });

      // A pool or session at capacity (unavailable, resource_exhausted) or a
      // call past its carried deadline (deadline_exceeded): main answers.
      for (const kind of [
        'unavailable',
        'resource_exhausted',
        'deadline_exceeded',
      ] as const) {
        spies.loadAuditOverview.mockClear();
        query.mockRejectedValueOnce(
          new CanopyClientError({
            kind,
            message: 'busy',
            retry: { kind: 'same_request' },
          }),
        );
        await routed.readAuditOverview?.();
        expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);
      }

      // A daemon that stalls past the deadline, attaching or answering,
      // leaves the overview to main, and the pending call is aborted.
      const abortedWith = (signal: AbortSignal | undefined): Promise<never> =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      jest.useFakeTimers();
      try {
        spies.loadAuditOverview.mockClear();
        let querySignal: AbortSignal | undefined;
        query.mockImplementationOnce(
          (
            _name: string,
            _params: unknown,
            options?: { signal?: AbortSignal },
          ) => {
            querySignal = options?.signal;
            return abortedWith(querySignal);
          },
        );
        const stalled = routed.readAuditOverview?.();
        await jest.advanceTimersByTimeAsync(route.OVERVIEW_DAEMON_DEADLINE_MS);
        await stalled;
        expect(querySignal?.aborted).toBe(true);
        expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);

        // The shared pool keeps waiting on setup whatever the requester's
        // signal, and is always joined under the route's one owner signal.
        spies.loadAuditOverview.mockClear();
        query.mockClear();
        mockGet.mockClear();
        mockGet.mockImplementationOnce(() => new Promise(() => undefined));
        const attaching = routed.readAuditOverview?.();
        await jest.advanceTimersByTimeAsync(route.OVERVIEW_DAEMON_DEADLINE_MS);
        await attaching;
        expect(query).not.toHaveBeenCalled();
        expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);
        const joinSignal = mockGet.mock.calls[0]?.[1] as AbortSignal;
        expect(joinSignal.aborted).toBe(false);

        // Main's projection of the rows counts against the same budget.
        spies.loadAuditOverview.mockClear();
        query.mockResolvedValueOnce(overviewOf([row('a')]));
        enrich.mockImplementationOnce(() => new Promise(() => undefined));
        const enriching = routed.readAuditOverview?.();
        await jest.advanceTimersByTimeAsync(route.OVERVIEW_DAEMON_DEADLINE_MS);
        await enriching;
        expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }

      // Unselected hosts never contact the daemon.
      spies.loadAuditOverview.mockClear();
      mockPlatform.mockReturnValue('aix');
      query.mockClear();
      await routed.readAuditOverview?.();
      expect(query).not.toHaveBeenCalled();
      expect(spies.loadAuditOverview).toHaveBeenCalledTimes(1);
    });

    it('falls back in process on pending writes, mid-flight generation change or capability_unavailable, and fails closed on an unreachable daemon', async () => {
      const { model, spies } = stubModel();
      const routed = route.routeObservabilityReadsOnDaemon(
        model,
        () => state,
        (page) => Promise.resolve(page),
      );
      const tabReq: ObsProtocol.UsageTabSummaryRequest = { tab: 'cost' };

      mockPlatform.mockReturnValue('linux');
      state = { pendingWrites: true, generation: 1 };
      await routed.loadUsageTabSummary(tabReq);
      expect(query).not.toHaveBeenCalled();
      expect(spies.loadUsageTabSummary).toHaveBeenCalledTimes(1);

      // Generation advances mid-flight -> discard daemon answer, read in process.
      state = { pendingWrites: false, generation: 2 };
      query.mockImplementationOnce(async () => {
        state = { pendingWrites: false, generation: 3 };
        return {
          kind: 'tab',
          result:
            (await spies.loadUsageTabSummary()) as ObsProtocol.UsageTabSummaryResponse,
        };
      });
      spies.loadUsageTabSummary.mockClear();
      await routed.loadUsageTabSummary(tabReq);
      expect(query).toHaveBeenCalledTimes(1);
      expect(spies.loadUsageTabSummary).toHaveBeenCalledTimes(2);

      // Unreachable daemon records fallback telemetry and fails closed
      // (CAN-9913 PR 7.11d): nothing is read in process.
      spies.loadUsageTabSummary.mockClear();
      mockFilesContext.mockRejectedValueOnce(new Error('offline'));
      await expect(routed.loadUsageTabSummary(tabReq)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        },
      });
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'observability_reads',
        'host_unavailable',
      );
      expect(spies.loadUsageTabSummary).not.toHaveBeenCalled();

      // capability_unavailable falls back quietly without noting unreachable.
      const { CanopyClientError } = jest.requireActual<
        typeof ArchiveListCoreClient
      >('@canopy/core-client');
      spies.loadUsageTabSummary.mockClear();
      mockNoteFallback.mockClear();
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'not served',
          retry: { kind: 'never' },
        }),
      );
      await routed.loadUsageTabSummary(tabReq);
      expect(mockNoteFallback).not.toHaveBeenCalled();
      expect(spies.loadUsageTabSummary).toHaveBeenCalledTimes(1);
    });

    it('serves audit lists from daemon rows with main enrichment, and reads in process when main state could differ', async () => {
      mockPlatform.mockReturnValue('linux');
      const { model, spies } = stubModel();
      const workflowRow = {
        id: 'audit-workflow-1',
        eventType: 'worktree_chat',
        status: 'success',
        provider: 'claude',
        label: 'Workflow turn',
        startedAt: todayIso,
        completedAt: todayIso,
        projectId: 'pipeline-editor',
        worktreeId: 'wf-1',
        chatId: 'chat-1',
        hasTranscript: true,
      } as unknown as ObsProtocol.AgentAuditEntry;
      // Main's enrichment: Vault-checked transcript availability (CAN-9055)
      // and the context workspace are projected onto the daemon's rows.
      const enrich = jest.fn(
        (
          page: ObsProtocol.AgentAuditHistoryResponse,
        ): Promise<ObsProtocol.AgentAuditHistoryResponse> =>
          Promise.resolve({
            ...page,
            entries: page.entries.map((entry) => ({
              ...entry,
              hasTranscript: false,
              contextWorkspaceId: 'ws-ctx',
            })),
          }),
      );
      const routed = route.routeObservabilityReadsOnDaemon(
        model,
        () => state,
        enrich,
      );

      query.mockResolvedValueOnce({ entries: [workflowRow] });
      await expect(routed.loadHistory({})).resolves.toEqual({
        entries: [
          {
            ...workflowRow,
            hasTranscript: false,
            contextWorkspaceId: 'ws-ctx',
          },
        ],
      });
      expect(query).toHaveBeenCalledWith('core.observability.audit.list', {});
      expect(enrich).toHaveBeenCalledTimes(1);
      expect(spies.loadHistory).not.toHaveBeenCalled();

      // Running turns or unflushed rows: main's live rows are the answer.
      query.mockClear();
      enrich.mockClear();
      state = { pendingWrites: true, generation: 1 };
      await routed.loadHistory({});
      expect(query).not.toHaveBeenCalled();
      expect(enrich).not.toHaveBeenCalled();
      expect(spies.loadHistory).toHaveBeenCalledTimes(1);

      // A purge while the page is read or enriched discards the daemon page.
      state = { pendingWrites: false, generation: 2 };
      spies.loadHistory.mockClear();
      query.mockImplementationOnce(() => {
        state = { pendingWrites: false, generation: 3 };
        return Promise.resolve({ entries: [workflowRow] });
      });
      await routed.loadHistory({});
      expect(spies.loadHistory).toHaveBeenCalledTimes(1);

      // A daemon that can't serve the list leaves it to main.
      const { CanopyClientError } = jest.requireActual<
        typeof ArchiveListCoreClient
      >('@canopy/core-client');
      spies.loadHistory.mockClear();
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'not served',
          retry: { kind: 'never' },
        }),
      );
      await routed.loadHistory({});
      expect(spies.loadHistory).toHaveBeenCalledTimes(1);

      // An unreachable daemon fails closed: nothing is read in process.
      spies.loadHistory.mockClear();
      enrich.mockClear();
      mockFilesContext.mockRejectedValueOnce(new Error('offline'));
      await expect(routed.loadHistory({})).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(spies.loadHistory).not.toHaveBeenCalled();
      expect(enrich).not.toHaveBeenCalled();
    });

    it('answers the summary overview from the routed read with workflow owners resolved on its rows first', async () => {
      const pinned = new Set<string>();
      const resolveOwners = jest.fn(
        (entries: readonly { worktreeId?: string }[]): Promise<void> => {
          for (const entry of entries)
            if (entry.worktreeId === 'wf-mine') pinned.add(entry.worktreeId);
          return Promise.resolve();
        },
      );
      jest.doMock('../../pipeline-editor/workflow-scope-access', () => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../../pipeline-editor/workflow-scope-access',
        ),
        resolveWorkflowScopeOwners: resolveOwners,
        selectedWorkflowOwnerKeyNow: (): string => 'owner-1',
        withoutHiddenWorkflowEntries: <
          Entry extends { projectId?: string; worktreeId?: string },
        >(
          entries: readonly Entry[],
        ): Entry[] =>
          entries.filter(
            (entry) =>
              entry.projectId !== 'pipeline-editor' ||
              (entry.worktreeId !== undefined && pinned.has(entry.worktreeId)),
          ),
      }));
      try {
        const adapterModule = jest.requireActual<typeof ObsAdapterModule>(
          '../core-observability-adapter',
        );
        const { model, spies } = stubModel();
        const entry = (id: string, worktreeId: string): unknown => ({
          id,
          eventType: 'worktree_chat',
          status: 'success',
          provider: 'claude',
          label: id,
          startedAt: todayIso,
          projectId: 'pipeline-editor',
          worktreeId,
        });
        const overviewRows = {
          version: 1 as const,
          historicalMode: 'forward-only' as const,
          retentionDays: 9,
          recentEntries: [
            entry('mine', 'wf-mine'),
            entry('theirs', 'wf-theirs'),
          ] as ObsProtocol.AgentAuditEntry[],
        };
        // The routed read runs the owner lookup inside its guarded read.
        const readAuditOverview = jest.fn(
          async (
            prepare?: (overview: typeof overviewRows) => Promise<void>,
          ): Promise<typeof overviewRows> => {
            await prepare?.(overviewRows);
            return overviewRows;
          },
        );
        const adapter = adapterModule.createCoreObservabilityAdapter(() =>
          Promise.resolve({ ...model, readAuditOverview }),
        );
        const context = {
          requestId: 'overview',
          metadata: {},
          signal: new AbortController().signal,
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'renderer:1',
            authorityId: 'auth-obs',
            interfaceKind: 'desktop' as const,
            grants: ['core.observability.read' as const],
          },
        };
        const result = await adapter.queries['core.observability.summary.get'](
          { kind: 'overview' },
          context,
        );
        expect(result.kind).toBe('overview');
        if (result.kind === 'overview') {
          expect(result.overview.retentionDays).toBe(9);
          expect(result.overview.recentEntries.map(({ id }) => id)).toEqual([
            'mine',
          ]);
        }
        expect(readAuditOverview).toHaveBeenCalledTimes(1);
        expect(resolveOwners).toHaveBeenCalledWith([
          expect.objectContaining({ id: 'mine' }),
          expect.objectContaining({ id: 'theirs' }),
        ]);
        // The synchronous in-process overview is not read for the query.
        expect(spies.loadAuditOverview).not.toHaveBeenCalled();

        // A model without the routed read looks owners up on main's rows
        // first, then answers from a fresh in-process read.
        spies.loadAuditOverview.mockReturnValue(overviewRows);
        resolveOwners.mockClear();
        pinned.clear();
        const local = adapterModule.createCoreObservabilityAdapter(() =>
          Promise.resolve(model),
        );
        const localResult = await local.queries[
          'core.observability.summary.get'
        ]({ kind: 'overview' }, context);
        expect(resolveOwners).toHaveBeenCalledTimes(1);
        expect(spies.loadAuditOverview).toHaveBeenCalledTimes(2);
        expect(
          localResult.kind === 'overview'
            ? localResult.overview.recentEntries.map(({ id }) => id)
            : null,
        ).toEqual(['mine']);

        // CAN-9905: the audit events overview core-daemon serves holds every
        // row main published, so other owners' workflow rows are left out as
        // it reaches the client, as they are from main's own journal.
        const daemonOverview = adapterModule.visibleAuditEventsItem({
          kind: 'overview',
          overview: overviewRows,
        });
        expect(
          daemonOverview.kind === 'overview'
            ? daemonOverview.overview.recentEntries.map(({ id }) => id)
            : null,
        ).toEqual(['mine']);
      } finally {
        jest.dontMock('../../pipeline-editor/workflow-scope-access');
      }
    });

    it('daemon reader matches persisted JSONL usage queries and tab summaries directly', async () => {
      const fs = jest.requireActual<typeof CostReadNodeFs>('node:fs/promises');
      const os = jest.requireActual<typeof CostReadNodeOs>('node:os');
      const path = jest.requireActual<typeof CostReadNodePath>('node:path');
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), 'canopy-obs-route-equiv-'),
      );
      try {
        const auditDir = path.join(root, 'agent-observability', 'audit');
        const usageDir = path.join(root, 'agent-observability', 'usage-events');
        await fs.mkdir(auditDir, { recursive: true });
        await fs.mkdir(usageDir, { recursive: true });
        await fs.writeFile(
          path.join(root, 'preferences.json'),
          JSON.stringify({
            version: 1,
            preferences: { auditRetentionDays: 21 },
          }),
          'utf8',
        );
        await fs.writeFile(
          path.join(auditDir, `${todayDay}.jsonl`),
          `${JSON.stringify({
            id: 'equiv-turn-1',
            eventType: 'worktree_chat',
            status: 'success',
            provider: 'codex',
            label: 'Equivalence turn',
            startedAt: todayIso,
            completedAt: todayIso,
            durationMs: 900,
            model: 'gpt-5',
            totalCostUsd: 0.25,
            tokens: {
              input: 600,
              output: 150,
              cacheReadInputTokens: 20,
              cacheCreationInputTokens: 0,
            },
            messageCount: 2,
            assistantMessageCount: 1,
            toolUseCount: 2,
            subAgentCount: 0,
            toolCounts: {
              thinking: 0,
              bash: 2,
              read: 0,
              readLines: 0,
              writeEdit: 0,
              plan: 0,
              fileEdit: 0,
              fileAdd: 0,
              fileDelete: 0,
              search: 0,
              grep: 0,
              web: 0,
              agent: 0,
              workflow: 0,
              tasks: 0,
              taskStop: 0,
              skills: 0,
              monitor: 0,
              claude: 0,
              scheduleWakeup: 0,
              askUser: 0,
              scriptOutput: 0,
              watcher: 0,
              canopy: 0,
              graph: 0,
              appAdvisor: 0,
              pipelineEditor: 0,
              mcp: 0,
              other: 0,
            },
            projectId: 'proj-equiv',
            worktreeId: 'wt-equiv',
            chatId: 'chat-equiv',
          })}\n`,
          'utf8',
        );
        await fs.writeFile(
          path.join(usageDir, `${todayDay}.jsonl`),
          `${JSON.stringify({
            version: 1,
            id: 'equiv-usage-1',
            type: 'chat_turn_completed',
            timestamp: todayIso,
            workspaceId: 'proj-equiv',
            worktreeId: 'wt-equiv',
            chatId: 'chat-equiv',
            turnStartedAt: todayIso,
            provider: 'codex',
            model: 'gpt-5',
            initiationSource: 'user',
            auditEntryId: 'equiv-turn-1',
            status: 'success',
            durationMs: 900,
            toolUseCount: 2,
          })}\n`,
          'utf8',
        );

        const daemonReads = jest.requireActual<typeof ObsReadDaemon>(
          '../../../../../core-daemon/src/observability-reads',
        );
        const daemonHost = daemonReads.createDaemonObservabilityReadHost({
          dataRoot: root,
        });

        const metrics = await daemonReads.readDaemonObservabilityUsageQuery(
          daemonHost,
          { kind: 'metrics', request: { startDate, endDate } },
        );
        expect(metrics.kind).toBe('metrics');
        if (metrics.kind === 'metrics') {
          expect(metrics.result.retentionDays).toBe(21);
          expect(metrics.result.chats.turnCountsPerChat.total).toBe(1);
          expect(metrics.result.chats.toolCallsPerChat.total).toBe(2);
        }

        const tabSummary = await daemonReads.readDaemonObservabilitySummaryGet(
          daemonHost,
          { kind: 'tab', request: { tab: 'tokens' } },
        );
        expect(tabSummary.kind).toBe('tab');
        if (tabSummary.kind === 'tab') {
          const totalCard = tabSummary.result.cards.find(
            (card) => card.key === 'total_tokens',
          );
          expect(totalCard?.allTime).toBe(770);
        }

        // The overview is the retention and the newest retained rows, as
        // stored (CAN-9913), Copilot rows and persisted harness fields kept.
        const earlier = new Date(now.getTime() - 60 * 1000).toISOString();
        await fs.appendFile(
          path.join(auditDir, `${todayDay}.jsonl`),
          `${JSON.stringify({
            id: 'equiv-copilot-1',
            eventType: 'worktree_chat',
            status: 'success',
            provider: 'copilot',
            modelSource: 'copilot-managed',
            executionHarness: 'copilot',
            chatMode: 'terminal',
            autonomous: true,
            label: 'Copilot turn',
            startedAt: earlier,
            completedAt: earlier,
            tokens: { input: 1, output: 1 },
            toolCounts: {},
            messageCount: 1,
            assistantMessageCount: 1,
            toolUseCount: 0,
            subAgentCount: 0,
            hasTranscript: false,
          })}\n`,
          'utf8',
        );
        // Ten days back: kept by the profile's 21-day retention, which the
        // daemon reads from the preferences envelope like main does.
        const old = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
        await fs.writeFile(
          path.join(auditDir, `${old.toISOString().slice(0, 10)}.jsonl`),
          `${JSON.stringify({
            id: 'equiv-old-1',
            eventType: 'worktree_chat',
            status: 'success',
            provider: 'claude',
            label: 'Older turn',
            startedAt: old.toISOString(),
            completedAt: old.toISOString(),
            tokens: { input: 1, output: 1 },
            toolCounts: {},
            messageCount: 1,
            assistantMessageCount: 1,
            toolUseCount: 0,
            subAgentCount: 0,
            hasTranscript: false,
            contextWorkspaceId: 'ws-saved',
          })}\n`,
          'utf8',
        );
        // A cancelled or expired call stops the scan.
        await expect(
          daemonReads.readDaemonObservabilitySummaryGet(
            daemonHost,
            { kind: 'overview' },
            AbortSignal.abort(),
          ),
        ).rejects.toThrow();
        const overview = await daemonReads.readDaemonObservabilitySummaryGet(
          daemonHost,
          { kind: 'overview' },
        );
        expect(overview.kind).toBe('overview');
        if (overview.kind === 'overview') {
          expect(overview.overview.retentionDays).toBe(21);
          expect(overview.overview.recentEntries.map(({ id }) => id)).toEqual([
            'equiv-turn-1',
            'equiv-copilot-1',
            'equiv-old-1',
          ]);
          // A row's saved context workspace survives the read from disk.
          expect(overview.overview.recentEntries[2]?.contextWorkspaceId).toBe(
            'ws-saved',
          );
          expect(overview.overview.recentEntries[1]).toMatchObject({
            provider: 'copilot',
            modelSource: 'copilot-managed',
            executionHarness: 'copilot',
            chatMode: 'terminal',
            autonomous: true,
          });
          expect(overview.overview.recentEntries[0]).not.toHaveProperty(
            'contextWorkspaceId',
          );
        }

        // Audit lists apply the history filters to the retained rows.
        const listed = await daemonReads.readDaemonObservabilityAuditList(
          daemonHost,
          {
            projectId: 'proj-equiv',
            worktreeId: 'wt-equiv',
            search: 'equivalence',
            startDate,
            endDate,
          },
        );
        expect(listed.entries.map(({ id }) => id)).toEqual(['equiv-turn-1']);
        expect(listed.nextCursor).toBeUndefined();
        await expect(
          daemonReads.readDaemonObservabilityAuditList(daemonHost, {
            status: 'failure',
          }),
        ).resolves.toEqual({ entries: [] });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  });
});

// Delegation control (CAN-9909) lives beside the cost read route rather than
// in daemon-route-telemetry.test.ts, whose retained heap is near the CI
// worker limit. Tests needing fresh modules run in jest.isolateModulesAsync.
describe('daemon delegation control route and IPC contract (CAN-9909)', () => {
  it('routes all 8 control instructions to core-daemon with core.managedDelegation.control and worker.agent.interact and rejects unknown harness revocation', async () => {
    const instruction = jest.fn(
      (method: string): Promise<Record<string, unknown>> => {
        switch (method) {
          case 'core.managedDelegation.message':
            return Promise.resolve({
              runGeneration: 1,
              phase: 'running',
              snapshot: {
                delegationId: 'del-1',
                runGeneration: 1,
                status: 'running',
                phase: 'running',
                outputTruncated: false,
              },
            });
          case 'core.managedDelegation.stop':
            return Promise.resolve({ accepted: true });
          case 'core.managedDelegation.stopAll':
            return Promise.resolve({ stopped: 2 });
          case 'core.managedDelegation.lifetime.extend':
            return Promise.resolve({
              ok: true,
              baseline: 2,
              effectiveLimit: 12,
              retained: 2,
            });
          case 'worker.agent.subagent.interrupt':
            return Promise.resolve({ ok: true });
          case 'core.managedDelegation.policy.update':
            return Promise.resolve({ ok: true, mode: 'explicit-only' });
          case 'core.managedDelegation.revoke':
            return Promise.resolve({ ok: true });
          case 'core.managedDelegation.scope.close':
            return Promise.resolve({ ok: true });
          default:
            return Promise.reject(new Error(`Unexpected method: ${method}`));
        }
      },
    );
    const seenCallers: Array<{ grants: readonly string[] }> = [];
    const getConn = jest.fn(
      (caller: {
        grants: readonly string[];
      }): Promise<{
        client: { instruction: typeof instruction; signal: AbortSignal };
      }> => {
        seenCallers.push(caller);
        return Promise.resolve({
          client: {
            instruction,
            signal: new AbortController().signal,
          },
        });
      },
    );
    const handlers = new Map<
      string,
      (_event: unknown, ...args: unknown[]) => unknown
    >();
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
        Promise.resolve({ authorityId: 'local-1' }),
      getElectronDaemonConnections: (): { get: typeof getConn } => ({
        get: getConn,
      }),
      // The delegation reads route (CAN-3166) sees no daemon host yet.
      peekElectronDaemonHost: (): undefined => undefined,
    }));
    jest.doMock('../core-managed-delegation-adapter', () => ({
      ...jest.requireActual<Record<string, unknown>>(
        '../core-managed-delegation-adapter',
      ),
      ensureDaemonDelegationControlOwnerSettlement: (): Promise<void> =>
        Promise.resolve(undefined),
    }));
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: (
        channel: string,
        handler: (_event: unknown, ...args: unknown[]) => unknown,
      ): void => {
        handlers.set(channel, handler);
      },
    }));
    jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
      ...jest.requireActual<object>('@canopy/core-runtime/node/agent/session'),
      listDelegationActivity: (): readonly unknown[] => [],
      parseDelegationSessionKey: (): null => null,
      subscribeDelegationActivity: (): (() => void) => (): void => undefined,
    }));
    jest.doMock('../../lib/window-send', () => ({
      sendToAllWindows: jest.fn(),
    }));
    jest.doMock('../../services/desktop-session-snapshot-invalidation', () => ({
      requestDesktopSessionSnapshotInvalidation: jest.fn(),
    }));
    await jest.isolateModulesAsync(async () => {
      try {
        const route = await import('../daemon-delegation-control-route');
        const { registerManagedDelegationHandlers } =
          await import('../../ipc/managed-delegation');
        const { registerNativeSubagentHandlers } =
          await import('../../ipc/native-subagents');
        const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');

        registerManagedDelegationHandlers();
        registerNativeSubagentHandlers();
        const invoke = (
          channel: string,
          payload: unknown,
        ): Promise<unknown> => {
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
          return Promise.resolve(handler({ sender: { id: 1 } }, payload));
        };

        // Proven-peer controls are selected on every desktop OS (Windows has
        // the owner credential since CAN-5771 D19); an unknown host stays in
        // process.
        expect(route.DAEMON_DELEGATION_CONTROL_PLATFORMS).toEqual({
          darwin: true,
          linux: true,
          win32: true,
        });
        expect(route.selectDaemonDelegationControl('darwin')).toBe(true);
        expect(route.selectDaemonDelegationControl('linux')).toBe(true);
        expect(route.selectDaemonDelegationControl('win32')).toBe(true);
        expect(route.selectDaemonDelegationControl(null)).toBe(false);

        const opId = '123e4567-e89b-42d3-a456-426614174000';
        await expect(
          invoke(IPC_CHANNELS.managedDelegationMessage, {
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            delegationId: 'del-1',
            operation: 'steer',
            message: 'focus',
            operationId: opId,
          }),
        ).resolves.toMatchObject({
          ok: true,
          snapshot: { delegationId: 'del-1' },
        });

        await expect(
          invoke(IPC_CHANNELS.managedDelegationStop, {
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            delegationId: 'del-1',
          }),
        ).resolves.toEqual({ ok: true });

        await expect(
          invoke(IPC_CHANNELS.managedDelegationStopAll, {
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
          }),
        ).resolves.toEqual({ ok: true, stopped: 2 });

        await expect(
          invoke(IPC_CHANNELS.managedDelegationExtendLifetimeLimit, {
            projectId: 'proj-1',
            worktreeId: 'wt-1',
          }),
        ).resolves.toEqual({
          ok: true,
          baseline: 2,
          effectiveLimit: 12,
          retained: 2,
        });

        await expect(
          invoke(IPC_CHANNELS.nativeSubagentInterrupt, {
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            subagentKind: 'claude-native',
            subagentId: 'toolu_abc_1',
          }),
        ).resolves.toEqual({ ok: true });

        await expect(
          route.updateDelegationPolicyInDaemon({ mode: 'explicit-only' }),
        ).resolves.toEqual({ ok: true, mode: 'explicit-only' });

        await expect(
          route.revokeDelegationsInDaemon('claude'),
        ).resolves.toEqual({
          ok: true,
        });

        await expect(
          route.revokeDelegationsInDaemon('unknown-harness'),
        ).rejects.toThrow('Invalid delegation harness');

        await expect(
          route.closeDelegationScopeInDaemon({
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
          }),
        ).resolves.toEqual({ ok: true });

        // Every call requested only core.managedDelegation.control and worker.agent.interact.
        expect(seenCallers.length).toBeGreaterThan(0);
        for (const caller of seenCallers) {
          expect(caller.grants).toEqual([
            'core.managedDelegation.control',
            'worker.agent.interact',
          ]);
        }
        expect(instruction.mock.calls.map(([method]) => method)).toEqual([
          'core.managedDelegation.message',
          'core.managedDelegation.stop',
          'core.managedDelegation.stopAll',
          'core.managedDelegation.lifetime.extend',
          'worker.agent.subagent.interrupt',
          'core.managedDelegation.policy.update',
          'core.managedDelegation.revoke',
          'core.managedDelegation.scope.close',
        ]);
      } finally {
        jest.dontMock('../electron-daemon-access');
        jest.dontMock('../core-managed-delegation-adapter');
        jest.dontMock('../../ipc/register');
        jest.dontMock('@canopy/core-runtime/node/agent/session');
        jest.dontMock('../../lib/window-send');
        jest.dontMock('../../services/desktop-session-snapshot-invalidation');
      }
    });
  });

  it('deduplicates replayed owner host requests across reconnects, honors withdrawal, and redacts internal host errors', async () => {
    const lifetime = new AbortController();
    type OnFrame = (frame: { kind: string; item?: unknown }) => void;
    const frames: OnFrame[] = [];
    const responses1: Array<{ requestId: string; response: unknown }> = [];
    const responses2: Array<{ requestId: string; response: unknown }> = [];
    let clientIndex = 0;

    const makeOwnerClient = (
      bucket: Array<{ requestId: string; response: unknown }>,
    ): {
      signal: AbortSignal;
      openStream: jest.Mock;
      instruction: jest.Mock;
    } => {
      const abort = new AbortController();
      return {
        signal: abort.signal,
        openStream: jest.fn(
          (
            _name: string,
            _params: unknown,
            options: { onFrame: OnFrame },
          ): Promise<{ close: jest.Mock }> => {
            frames.push(options.onFrame);
            return Promise.resolve({ close: jest.fn() });
          },
        ),
        instruction: jest.fn(
          (
            _method: string,
            params: { requestId: string; response: unknown },
          ): Promise<{ settled: boolean }> => {
            bucket.push(params);
            // Acknowledgements for the retention-bound requests are lost.
            return params.requestId.startsWith('req-bound-')
              ? Promise.reject(new Error('ack lost'))
              : Promise.resolve({ settled: true });
          },
        ),
      };
    };

    const client1 = makeOwnerClient(responses1);
    const client2 = makeOwnerClient(responses2);
    const revokeMock = jest.fn((): Promise<void> => Promise.resolve());
    const policyMock = jest.fn(
      (): Promise<void> =>
        Promise.reject(new Error('ENOENT: /Users/secret/private.json')),
    );
    const stopMock = jest.fn(
      (): Promise<{ ok: true; value: Record<string, never> }> =>
        Promise.resolve({ ok: true, value: {} }),
    );

    jest.doMock('../electron-daemon-owner', () => ({
      daemonOwnerLifetime: (): AbortSignal => lifetime.signal,
      getDaemonPipelineOwnerClient: (): Promise<typeof client1> => {
        clientIndex += 1;
        return Promise.resolve(clientIndex === 1 ? client1 : client2);
      },
      onDaemonOwnerQuit: jest.fn(),
    }));
    jest.doMock('../../agents/delegation/service', () => ({
      revokeManagedDelegations: revokeMock,
      settleManagedDelegationPolicyUpdate: policyMock,
      stopManagedDelegationForUser: stopMock,
    }));
    jest.doMock('../../lib/main-process-logging', () => ({
      logMainProcessError: jest.fn(),
    }));
    await jest.isolateModulesAsync(async () => {
      try {
        const { ensureDaemonDelegationControlOwnerSettlement } =
          await import('../core-managed-delegation-adapter');
        await ensureDaemonDelegationControlOwnerSettlement();
        expect(frames).toHaveLength(1);

        // 1) Redacts internal error message from policy.update.
        frames[0]({
          kind: 'item',
          item: {
            kind: 'request',
            requestId: 'req-policy-err',
            payload: { action: 'delegation.policy.update', mode: 'off' },
          },
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(responses1).toContainEqual({
          requestId: 'req-policy-err',
          response: {
            action: 'delegation.policy.update',
            ok: false,
            error: 'Delegation policy update failed.',
          },
        });

        // 2) Immediate withdrawal before dynamic import settles skips side effect.
        frames[0]({
          kind: 'item',
          item: {
            kind: 'request',
            requestId: 'req-withdrawn',
            payload: {
              action: 'delegation.stop',
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              chatId: 'chat-1',
              delegationId: 'del-1',
            },
          },
        });
        frames[0]({
          kind: 'item',
          item: { kind: 'withdrawal', requestId: 'req-withdrawn' },
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(stopMock).not.toHaveBeenCalled();

        // 3) Reconnect replay delivers cached response on the new client without re-executing.
        frames[0]({
          kind: 'item',
          item: {
            kind: 'request',
            requestId: 'req-revoke-1',
            payload: { action: 'delegation.revoke', harnessId: 'claude' },
          },
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(revokeMock).toHaveBeenCalledTimes(1);

        frames[0]({ kind: 'end' });
        await ensureDaemonDelegationControlOwnerSettlement();
        expect(frames).toHaveLength(2);
        frames[1]({
          kind: 'item',
          item: {
            kind: 'request',
            requestId: 'req-revoke-1',
            payload: { action: 'delegation.revoke', harnessId: 'claude' },
          },
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(revokeMock).toHaveBeenCalledTimes(1);
        expect(responses2).toContainEqual({
          requestId: 'req-revoke-1',
          response: { action: 'delegation.revoke', ok: true },
        });

        // 3b) A request whose stream drops before it reaches admission is
        // aborted: the daemon's withdrawal could not arrive, so it never runs.
        frames[1]({
          kind: 'item',
          item: {
            kind: 'request',
            requestId: 'req-gap-stop',
            payload: {
              action: 'delegation.stop',
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              chatId: 'chat-1',
              delegationId: 'del-gap',
            },
          },
        });
        frames[1]({ kind: 'end' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(stopMock).not.toHaveBeenCalled();
        await ensureDaemonDelegationControlOwnerSettlement();
        const live = frames[frames.length - 1];

        // 4) Retention stays bounded: once 256 entries hold unacknowledged
        // results, new requests are refused without running (acknowledged
        // entries are evicted first to make room).
        for (let index = 0; index < 300; index += 1) {
          live({
            kind: 'item',
            item: {
              kind: 'request',
              requestId: `req-bound-${String(index)}`,
              payload: { action: 'delegation.revoke', harnessId: 'claude' },
            },
          });
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(revokeMock).toHaveBeenCalledTimes(1 + 256);
        const refusedLast = responses2.find(
          (entry) => entry.requestId === 'req-bound-299',
        );
        expect(refusedLast?.response).toMatchObject({
          action: 'delegation.revoke',
          ok: false,
        });
      } finally {
        lifetime.abort();
        jest.dontMock('../electron-daemon-owner');
        jest.dontMock('../../agents/delegation/service');
        jest.dontMock('../../lib/main-process-logging');
      }
    });
  });

  it('settles a stale policy update against the newest committed intent so it cannot reopen admission after Off', async () => {
    {
      const {
        commitDelegationPolicyIntent,
        installDelegationLifecycle,
        resolveDelegationPolicyAgainstCommitted,
      } = await import('../../agents/delegation/lifecycle');
      // Before any commit, a request settles as sent.
      expect(
        resolveDelegationPolicyAgainstCommitted({ mode: 'proactive' }),
      ).toEqual({ mode: 'proactive' });
      commitDelegationPolicyIntent({ mode: 'proactive', maxConcurrent: 8 });
      commitDelegationPolicyIntent({ mode: 'off' });
      commitDelegationPolicyIntent({ maxConcurrent: 1 });
      // A delayed request from the earlier enabling commit resolves to Off
      // and the newest limit; fields it omits stay omitted.
      expect(
        resolveDelegationPolicyAgainstCommitted({
          mode: 'proactive',
          maxConcurrent: 8,
        }),
      ).toEqual({ mode: 'off', maxConcurrent: 1 });
      expect(resolveDelegationPolicyAgainstCommitted({ maxDepth: 3 })).toEqual({
        maxDepth: 3,
      });
      // A policy committed before the delegation service loaded fences it as
      // soon as its lifecycle installs.
      const commitPolicyIntent = jest.fn();
      installDelegationLifecycle({
        shutdown: (): Promise<void> => Promise.resolve(),
        commitPolicyIntent,
        isDeliveryActive: (): boolean => false,
        claimDelivery: (): boolean => false,
        releaseDelivery: (): void => undefined,
        retireDelivery: (): void => undefined,
      });
      expect(commitPolicyIntent).toHaveBeenCalledWith({
        mode: 'off',
        maxConcurrent: 1,
      });
    }
  });

  it('forwards desktop dispatcher stop and stopAll to core-daemon with the run-generation guard and the daemon refusal payload', async () => {
    const stopForDispatcher = jest.fn(
      (): Promise<{ accepted: boolean }> => Promise.resolve({ accepted: true }),
    );
    const refusal = {
      kind: 'not_found' as const,
      code: 'core.managedDelegation.notFound' as const,
      message: 'The delegation was not found in this chat.',
      retry: { kind: 'never' as const },
    };
    // Built from the same module registry the adapter loads after reset.
    let daemonRefusal: () => Error = () => new Error('unset');
    const stopAllForDispatcher = jest.fn(
      (): Promise<{ stopped: number }> => Promise.reject(daemonRefusal()),
    );
    jest.doMock('../daemon-delegation-control-route', () => ({
      selectDaemonDelegationControl: (): boolean => true,
      stopDelegationForDispatcher: stopForDispatcher,
      stopAllDelegationsForDispatcher: stopAllForDispatcher,
    }));
    try {
      const { createCoreManagedDelegationAdapter } =
        await import('../core-managed-delegation-adapter');
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const { CanopyClientError } = await import('@canopy/core-client');
      daemonRefusal = (): Error => new CanopyClientError(refusal);
      type CanopyHandlerContext =
        DelegationControlCoreRuntime.CanopyHandlerContext;
      const adapter = createCoreManagedDelegationAdapter();
      const context = (key: string): CanopyHandlerContext => ({
        requestId: `request-${key}`,
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: [],
        },
        metadata: { idempotencyKey: key },
        signal: new AbortController().signal,
      });
      const scope = { workspaceId: 'proj-1', worktreeId: 'wt-1' };
      const stop = adapter.instructions?.['core.managedDelegation.stop'];
      const stopAll = adapter.instructions?.['core.managedDelegation.stopAll'];
      if (!stop || !stopAll) throw new Error('stop handlers missing');
      await expect(
        stop(
          {
            scope,
            chatId: 'chat-1',
            delegationId: 'del-1',
            expectedRunGeneration: 2,
            _meta: { idempotencyKey: 'k-stop' },
          },
          context('k-stop'),
        ),
      ).resolves.toEqual({ accepted: true });
      // A stable identity from the caller and key, so a same-key retry is
      // the same daemon instruction.
      expect(stopForDispatcher).toHaveBeenCalledWith(
        { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' },
        'del-1',
        2,
        expect.stringMatching(/^[0-9a-f]{48}$/),
      );
      const refused = stopAll(
        { scope, chatId: 'chat-1', _meta: { idempotencyKey: 'k-all' } },
        context('k-all'),
      );
      await expect(refused).rejects.toBeInstanceOf(CanopyOperationError);
      await expect(refused).rejects.toMatchObject({ payload: refusal });
    } finally {
      jest.dontMock('../daemon-delegation-control-route');
    }
  });
});
describe('delegation reads daemon route (CAN-3166)', () => {
  type DelegationRouteModule = typeof DelegationReadsRouteModule;
  type ClientErrorCtor = typeof ArchiveListCoreClient.CanopyClientError;
  type StreamStub = {
    onFrame: (listener: (frame: unknown) => void) => () => void;
    close: () => void;
  };

  let route!: DelegationRouteModule;
  let IsolatedClientError!: ClientErrorCtor;
  let markUnreachable: typeof ArchiveListElectronDaemonConnection.markUnreachable;
  let currentPlatform: string = 'darwin';
  let currentLatched = false;
  let currentLiveInProcess = false;
  let currentAppManagedWorkspace = false;
  let currentRefusals = false;
  let currentQueryImpl: (
    method: string,
    params: unknown,
    CanopyClientError: ClientErrorCtor,
  ) => Promise<unknown> = () =>
    Promise.reject(new Error('unexpected daemon query'));
  let currentOpenStreamImpl: (
    method: string,
    params: unknown,
  ) => Promise<StreamStub> = () =>
    Promise.resolve({
      onFrame: (): (() => void) => () => undefined,
      close: (): void => undefined,
    });

  const query = jest.fn(
    (method: string, params: unknown): Promise<unknown> =>
      currentQueryImpl(method, params, IsolatedClientError),
  );
  const openStream = jest.fn(
    (method: string, params: unknown): Promise<StreamStub> =>
      currentOpenStreamImpl(method, params),
  );
  const trackLifetimeScope = jest.fn();
  let lifetimeService!: typeof LifetimeStatusModule;
  const noteFallback = jest.fn();
  const setConsumerEnabled = jest.fn();
  const clientAbort = new AbortController();
  const fakeClient = {
    signal: clientAbort.signal,
    query,
    openStream,
  };

  const getContext = jest.fn(() =>
    Promise.resolve({ authorityId: 'delegation-authority' }),
  );
  const dial = jest.fn(() => Promise.resolve({ client: fakeClient }));

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@canopy/core-platform', () => ({
        hostPlatformOperatingSystem: (): string => currentPlatform,
      }));
      jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
        worktreeHasLiveDelegations: (): boolean => currentLiveInProcess,
      }));
      jest.doMock('../../agents/delegation/lifetime-status', () => {
        lifetimeService = jest.requireActual<typeof LifetimeStatusModule>(
          '../../agents/delegation/lifetime-status',
        );
        return {
          managedDelegationLifetimeStatus: {
            hasRefusals: (): boolean => currentRefusals,
            track: (scope: { projectId: string; worktreeId: string }): void => {
              trackLifetimeScope(scope);
              lifetimeService.managedDelegationLifetimeStatus.track(scope);
            },
          },
        };
      });
      jest.doMock('../../lib/paths', () => ({
        isAppManagedChatWorkspace: (): boolean => currentAppManagedWorkspace,
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonFilesContext: getContext,
        getElectronDaemonConnections: (): { get: typeof dial } => ({
          get: dial,
        }),
        peekElectronDaemonHost: (): Record<string, never> => ({}),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          noteFallback: jest.Mock;
          setConsumerEnabled: jest.Mock;
        } => ({
          isLatched: (): boolean => currentLatched,
          noteFallback,
          setConsumerEnabled,
        }),
      }));
      ({ CanopyClientError: IsolatedClientError } =
        await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route = await import('../daemon-delegation-route');
    });
  });

  afterAll(() => {
    // doMock registrations outlive the isolated registry; later suites in
    // this file need the real modules.
    for (const name of [
      '@canopy/core-platform',
      '@canopy/core-runtime/node/agent/session',
      '../../agents/delegation/lifetime-status',
      '../../lib/paths',
      '../electron-daemon-access',
      '../electron-daemon-health',
    ])
      jest.dontMock(name);
  });

  function configureRoute(
    options: {
      platform?: 'darwin' | 'linux' | 'win32' | 'freebsd';
      latched?: boolean;
      liveInProcess?: boolean;
      appManagedWorkspace?: boolean;
      refusals?: boolean;
      queryImpl?: (
        method: string,
        params: unknown,
        CanopyClientError: ClientErrorCtor,
      ) => Promise<unknown>;
      openStreamImpl?: (method: string, params: unknown) => Promise<StreamStub>;
    } = {},
  ): void {
    getContext.mockClear();
    dial.mockClear();
    query.mockClear();
    openStream.mockClear();
    noteFallback.mockClear();
    setConsumerEnabled.mockClear();
    currentPlatform = options.platform ?? 'darwin';
    currentLatched = options.latched ?? false;
    currentLiveInProcess = options.liveInProcess ?? false;
    currentAppManagedWorkspace = options.appManagedWorkspace ?? false;
    currentRefusals = options.refusals ?? false;
    currentQueryImpl =
      options.queryImpl ??
      ((): Promise<unknown> =>
        Promise.reject(new Error('unexpected daemon query')));
    currentOpenStreamImpl =
      options.openStreamImpl ??
      ((): Promise<StreamStub> =>
        Promise.resolve({
          onFrame: (): (() => void) => () => undefined,
          close: (): void => undefined,
        }));
  }

  // Maps the 9 read IPC channels and 2 event broadcasts in managed-delegation.ts
  // to their core.managedDelegation.* operations on core-daemon:
  // managed-delegation:roots -> core.managedDelegation.roots.list
  // managed-delegation:tree -> core.managedDelegation.tree.get
  // managed-delegation:activity-list -> core.managedDelegation.activity.list
  // managed-delegation:transcript -> core.managedDelegation.transcript.get
  // managed-delegation:transcript-page -> core.managedDelegation.transcript.page
  // managed-delegation:worktree-summary -> core.managedDelegation.worktree.summary
  // managed-delegation:lifetime-status -> core.managedDelegation.lifetime.status
  // managed-delegation:model-policy-catalog -> core.managedDelegation.modelPolicy.catalog
  // managed-delegation:changes -> core.managedDelegation.changes.get
  // managed-delegation:activity-changed -> core.managedDelegation.activity.events
  // managed-delegation:lifetime-changed -> core.managedDelegation.lifetime.events

  it('routes all 9 queries and 2 streams to the daemon on darwin and linux', async () => {
    const activityFrames: Array<(frame: unknown) => void> = [];
    const lifetimeFrames: Array<(frame: unknown) => void> = [];
    configureRoute({
      platform: 'linux',
      queryImpl: (method): Promise<unknown> => {
        switch (method) {
          case 'core.managedDelegation.roots.list':
            return Promise.resolve({
              entries: [
                { chatId: 'c1', total: 1, live: 0, lastActivityAt: 10 },
              ],
            });
          case 'core.managedDelegation.tree.get':
            return Promise.resolve({ entries: [] });
          case 'core.managedDelegation.activity.list':
            return Promise.resolve({
              items: [
                {
                  projectId: 'p1',
                  worktreeId: 'w1',
                  chatId: 'c1',
                  live: 1,
                  queued: 0,
                },
              ],
            });
          case 'core.managedDelegation.transcript.get':
            return Promise.resolve({ items: [] });
          case 'core.managedDelegation.transcript.page':
            return Promise.resolve({
              runGeneration: 1,
              revision: 2,
              items: [],
              hasMore: false,
            });
          case 'core.managedDelegation.worktree.summary':
            return Promise.resolve({
              summary: {
                delegationId: 'd1',
                checkout: 'retained',
                startingRevision: 'abc',
                filesChanged: 0,
                additions: 0,
                deletions: 0,
                commitsAhead: 0,
                untrackedFiles: 0,
                applyState: 'not_applied',
              },
            });
          case 'core.managedDelegation.lifetime.status':
            return Promise.resolve({
              kind: 'available',
              occupied: 0,
              retained: 0,
              limit: 512,
              cap: 512,
              atLimit: false,
              canExtend: false,
              atCap: false,
              refusedChatIds: [],
            });
          case 'core.managedDelegation.modelPolicy.catalog':
            return Promise.resolve({
              catalog: { models: [], billingGroups: [] },
            });
          case 'core.managedDelegation.changes.get':
            return Promise.resolve({
              changes: { files: [], truncated: false },
            });
          default:
            return Promise.reject(new Error(`unexpected ${method}`));
        }
      },
      openStreamImpl: (method) =>
        Promise.resolve({
          onFrame: (listener): (() => void) => {
            if (method === 'core.managedDelegation.activity.events')
              activityFrames.push(listener);
            if (method === 'core.managedDelegation.lifetime.events')
              lifetimeFrames.push(listener);
            return (): void => undefined;
          },
          close: (): void => undefined,
        }),
    });

    const fallback = jest.fn(() => {
      throw new Error('in-process fallback should not run');
    });
    const scope = { projectId: 'p1', worktreeId: 'w1' };
    const receivedActivity: unknown[] = [];
    const receivedLifetime: unknown[] = [];
    const unsubActivity = route.subscribeDaemonDelegationActivity((event) =>
      receivedActivity.push(event),
    );
    const unsubLifetime = route.subscribeDaemonDelegationLifetime((event) =>
      receivedLifetime.push(event),
    );

    expect(
      await route.readDelegationRootsInDaemon(scope, fallback),
    ).toHaveLength(1);
    expect(
      await route.readDelegationTreeInDaemon(
        { ...scope, chatId: 'c1' },
        fallback,
      ),
    ).toEqual({ ok: true, entries: [] });
    expect(
      await route.listDelegationActivityInDaemon(() => [
        { projectId: 'p1', worktreeId: 'w1', chatId: 'c1', live: 2, queued: 1 },
      ]),
    ).toEqual([
      { projectId: 'p1', worktreeId: 'w1', chatId: 'c1', live: 3, queued: 1 },
    ]);
    expect(
      await route.readDelegationTranscriptInDaemon(
        { ...scope, chatId: 'c1', delegationId: 'd1', runGeneration: 1 },
        fallback,
      ),
    ).toEqual({ ok: true, items: [] });
    expect(
      await route.readDelegationTranscriptPageInDaemon(
        { ...scope, chatId: 'c1', delegationId: 'd1' },
        fallback,
      ),
    ).toEqual({
      ok: true,
      runGeneration: 1,
      revision: 2,
      items: [],
      hasMore: false,
    });
    expect(
      await route.readDelegationWorktreeSummaryInDaemon(
        { ...scope, delegationId: 'd1', revision: 'abc' },
        fallback,
      ),
    ).toMatchObject({ ok: true, summary: { delegationId: 'd1' } });
    expect(
      await route.readDelegationLifetimeStatusInDaemon(scope, fallback),
    ).toMatchObject({ kind: 'available', limit: 512 });
    expect(
      await route.readDelegationModelPolicyCatalogInDaemon(fallback),
    ).toEqual({ ok: true, catalog: { models: [], billingGroups: [] } });
    expect(
      await route.readDelegationChangesInDaemon(
        { ...scope, delegationId: 'd1', revision: 'abc' },
        fallback,
      ),
    ).toEqual({ ok: true, changes: { files: [], truncated: false } });

    expect(query).toHaveBeenCalledTimes(9);
    expect(setConsumerEnabled).toHaveBeenCalledWith('delegation_reads', true);
    expect(openStream).toHaveBeenCalledWith(
      'core.managedDelegation.activity.events',
      {},
    );
    expect(openStream).toHaveBeenCalledWith(
      'core.managedDelegation.lifetime.events',
      {},
    );

    activityFrames[0]?.({
      kind: 'item',
      item: {
        activity: {
          projectId: 'p1',
          worktreeId: 'w1',
          chatId: 'c1',
          live: 4,
          queued: 0,
        },
      },
    });
    lifetimeFrames[0]?.({
      kind: 'item',
      item: { projectId: 'p1', worktreeId: 'w1' },
    });
    expect(receivedActivity).toEqual([
      { projectId: 'p1', worktreeId: 'w1', chatId: 'c1', live: 4, queued: 0 },
    ]);
    expect(receivedLifetime).toEqual([{ projectId: 'p1', worktreeId: 'w1' }]);
    unsubActivity();
    unsubLifetime();
  });

  it('routes the scope, chat, and isolated worktree reads to the daemon on Windows and fails closed on confinement errors', async () => {
    expect(route.DAEMON_DELEGATION_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(route.DAEMON_DELEGATION_WORKTREE_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const winSummary = {
      delegationId: '11111111-1111-4111-8111-111111111111',
      checkout: 'retained' as const,
      startingRevision: 'a'.repeat(40),
      filesChanged: 1,
      additions: 2,
      deletions: 0,
      commitsAhead: 0,
      untrackedFiles: 0,
      applyState: 'not_applied' as const,
      topFiles: [],
      truncated: false,
    };
    const winChanges = {
      files: [
        { path: 'hello.txt', change: 'modified' as const, diff: '+ok\n' },
      ],
    };
    configureRoute({
      platform: 'win32',
      queryImpl: (method) => {
        if (method === 'core.managedDelegation.roots.list') {
          return Promise.resolve({ entries: [] });
        }
        if (method === 'core.managedDelegation.worktree.summary') {
          return Promise.resolve({ summary: winSummary });
        }
        if (method === 'core.managedDelegation.changes.get') {
          return Promise.resolve({ changes: winChanges });
        }
        return Promise.reject(new Error(`unexpected method ${method}`));
      },
    });
    const localRoots = jest.fn(() => Promise.resolve([]));
    await route.readDelegationRootsInDaemon(
      { projectId: 'p1', worktreeId: 'w1' },
      localRoots,
    );
    expect(localRoots).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith('core.managedDelegation.roots.list', {
      projectId: 'p1',
      worktreeId: 'w1',
    });

    const revisionParams = {
      projectId: 'p1',
      worktreeId: 'w1',
      delegationId: '11111111-1111-4111-8111-111111111111',
      revision: 'a'.repeat(40),
    };
    const localSummary = jest.fn(() =>
      Promise.resolve({ ok: false as const, error: 'local' }),
    );
    await expect(
      route.readDelegationWorktreeSummaryInDaemon(revisionParams, localSummary),
    ).resolves.toEqual({ ok: true, summary: winSummary });
    const localChanges = jest.fn(() =>
      Promise.resolve({ ok: false as const, error: 'local' }),
    );
    await expect(
      route.readDelegationChangesInDaemon(revisionParams, localChanges),
    ).resolves.toEqual({ ok: true, changes: winChanges });
    expect(localSummary).not.toHaveBeenCalled();
    expect(localChanges).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith(
      'core.managedDelegation.worktree.summary',
      revisionParams,
    );
    expect(query).toHaveBeenCalledWith(
      'core.managedDelegation.changes.get',
      revisionParams,
    );

    // Confinement rejections on Windows must fail closed without falling back.
    configureRoute({
      platform: 'win32',
      queryImpl: (_method, _params, CanopyClientError) =>
        Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            code: 'core.managedDelegation.runtimeError',
            message: 'Isolated workspace root escapes its container.',
            retry: { kind: 'never' },
          }),
        ),
    });
    await expect(
      route.readDelegationWorktreeSummaryInDaemon(revisionParams, localSummary),
    ).resolves.toEqual({
      ok: false,
      error: "Couldn't read the delegate's worktree summary.",
    });
    await expect(
      route.readDelegationChangesInDaemon(revisionParams, localChanges),
    ).resolves.toEqual({
      ok: false,
      error: "Couldn't read the delegate's changes.",
    });
    expect(localSummary).not.toHaveBeenCalled();
    expect(localChanges).not.toHaveBeenCalled();
  });

  describe.each([
    'readDelegationWorktreeSummaryInDaemon',
    'readDelegationChangesInDaemon',
  ] as const)('%s (CAN-9913 7.11al)', (method) => {
    const params = {
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      delegationId: 'del-1',
      revision: 'a'.repeat(40),
    };
    const local = jest.fn(() =>
      Promise.resolve({ ok: false as const, error: 'local' }),
    );
    const read = (failClosed: boolean): Promise<unknown> =>
      route[method](params, local, { failClosed });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'refuses outages only for local windows on %s',
      async (platform) => {
        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'lapsed',
        ]) {
          for (const failClosed of [true, false]) {
            local.mockClear();
            configureRoute({ platform, latched: outage === 'latched' });
            if (outage === 'host_unavailable') {
              getContext.mockRejectedValueOnce(new Error('no host'));
            } else if (outage === 'start_failed') {
              dial.mockRejectedValueOnce(
                markUnreachable(new Error('dial'), 'start_failed'),
              );
            } else if (outage === 'connection_lost') {
              const session = new AbortController();
              dial.mockResolvedValueOnce({
                client: { ...fakeClient, signal: session.signal },
              });
              query.mockImplementationOnce(() => {
                session.abort();
                return Promise.reject(new Error('disconnected'));
              });
            } else if (outage === 'lapsed') {
              query.mockRejectedValueOnce(
                new IsolatedClientError({
                  kind: 'not_found',
                  message:
                    'This operation requires a live client lease on this connection.',
                  retry: { kind: 'never' },
                }),
              );
            }
            if (failClosed) {
              await expect(read(true)).rejects.toMatchObject({
                payload: {
                  kind: 'unavailable',
                  code: 'core.managedDelegation.daemonUnavailable',
                  retry: { kind: 'same_request' },
                },
              });
              expect(local).not.toHaveBeenCalled();
            } else {
              await expect(read(false)).resolves.toEqual({
                ok: false,
                error: 'local',
              });
              expect(local).toHaveBeenCalledTimes(1);
            }
            expect(getContext).toHaveBeenCalledTimes(
              outage === 'latched' ? 0 : 1,
            );
            expect(dial).toHaveBeenCalledTimes(
              outage === 'latched' || outage === 'host_unavailable' ? 0 : 1,
            );
            expect(query).toHaveBeenCalledTimes(
              outage === 'connection_lost' || outage === 'lapsed' ? 1 : 0,
            );
            expect(noteFallback.mock.calls).toEqual(
              outage === 'latched' || outage === 'lapsed'
                ? []
                : [['delegation_reads', outage]],
            );
          }
        }
      },
    );

    it('keeps compatible scopes and storage local but never retries a confinement refusal', async () => {
      local.mockClear();
      configureRoute({ latched: true });
      await expect(route[method](params, local)).resolves.toMatchObject({
        error: 'local',
      });
      for (const config of [
        { appManagedWorkspace: true },
        { platform: 'freebsd' },
      ] as const) {
        configureRoute({ ...config, latched: true });
        await expect(read(true)).resolves.toMatchObject({ error: 'local' });
        expect(getContext).not.toHaveBeenCalled();
      }
      configureRoute();
      query.mockRejectedValueOnce(
        new IsolatedClientError({
          kind: 'capability_unavailable',
          message: 'Legacy storage',
          retry: { kind: 'never' },
        }),
      );
      await expect(read(true)).resolves.toMatchObject({ error: 'local' });
      expect(local).toHaveBeenCalledTimes(4);
      local.mockClear();
      query.mockRejectedValueOnce(
        new IsolatedClientError({
          kind: 'internal',
          code: 'core.managedDelegation.runtimeError',
          message: 'Confinement refused',
          retry: { kind: 'never' },
        }),
      );
      await expect(read(true)).resolves.toMatchObject({
        ok: false,
        error:
          method === 'readDelegationChangesInDaemon'
            ? "Couldn't read the delegate's changes."
            : "Couldn't read the delegate's worktree summary.",
      });
      expect(local).not.toHaveBeenCalled();
    });
  });

  describe.each([
    'readDelegationModelsListInDaemon',
    'readDelegationOutputInDaemon',
  ] as const)('%s (CAN-9913)', (method) => {
    const scope = { workspaceId: 'proj-1', worktreeId: 'wt-1' };
    const chatId = 'chat-1';
    const modelsLocalResult = { models: [], truncated: false };
    const outputLocalResult = {
      delegationId: 'del-1',
      currentRunGeneration: 1,
      currentStatus: 'completed' as const,
      latestResultIndex: null,
      result: null,
    };
    const localResult =
      method === 'readDelegationModelsListInDaemon'
        ? modelsLocalResult
        : outputLocalResult;
    const makeLocal = (): jest.Mock<Promise<typeof localResult>> =>
      jest.fn(() => Promise.resolve(localResult));
    const read = (
      local: jest.Mock<Promise<typeof localResult>>,
    ): Promise<unknown> =>
      method === 'readDelegationModelsListInDaemon'
        ? route.readDelegationModelsListInDaemon({ scope, chatId }, () =>
            local().then(() => modelsLocalResult),
          )
        : route.readDelegationOutputInDaemon(
            { scope, chatId, delegationId: 'del-1' },
            () => local().then(() => outputLocalResult),
          );

    it.each(['darwin', 'linux', 'win32'] as const)(
      'fails closed on outages on %s without reading in process',
      async (platform) => {
        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'lapsed',
          'expired_in_flight',
        ] as const) {
          const local = makeLocal();
          configureRoute({ platform, latched: outage === 'latched' });
          if (outage === 'host_unavailable') {
            getContext.mockRejectedValueOnce(new Error('no host'));
          } else if (outage === 'start_failed') {
            dial.mockRejectedValueOnce(
              markUnreachable(new Error('dial'), 'start_failed'),
            );
          } else if (outage === 'connection_lost') {
            const session = new AbortController();
            dial.mockResolvedValueOnce({
              client: { ...fakeClient, signal: session.signal },
            });
            query.mockImplementationOnce(() => {
              session.abort();
              return Promise.reject(new Error('disconnected'));
            });
          } else if (outage === 'lapsed') {
            query.mockRejectedValueOnce(
              new IsolatedClientError({
                kind: 'not_found',
                message:
                  'This operation requires a live client lease on this connection.',
                retry: { kind: 'never' },
              }),
            );
          } else if (outage === 'expired_in_flight') {
            query.mockRejectedValueOnce(
              new IsolatedClientError({
                kind: 'not_found',
                message: 'The client lease expired.',
                retry: { kind: 'never' },
              }),
            );
          }
          try {
            await read(local);
            throw new Error(`expected ${outage} to fail closed`);
          } catch (error) {
            expect(
              typeof error === 'object' && error !== null && 'payload' in error,
            ).toBe(true);
            if (
              typeof error === 'object' &&
              error !== null &&
              'payload' in error
            ) {
              expect(error.payload).toEqual({
                kind: 'unavailable',
                message:
                  "The app's background service is unavailable. Try again in a moment.",
                retry: { kind: 'same_request' },
              });
            }
          }
          expect(local).not.toHaveBeenCalled();
          expect(getContext).toHaveBeenCalledTimes(
            outage === 'latched' ? 0 : 1,
          );
          expect(dial).toHaveBeenCalledTimes(
            outage === 'latched' || outage === 'host_unavailable' ? 0 : 1,
          );
          expect(query).toHaveBeenCalledTimes(
            outage === 'connection_lost' ||
              outage === 'lapsed' ||
              outage === 'expired_in_flight'
              ? 1
              : 0,
          );
          expect(noteFallback.mock.calls).toEqual(
            outage === 'latched' ||
              outage === 'lapsed' ||
              outage === 'expired_in_flight'
              ? []
              : [['delegation_reads', outage]],
          );
        }
      },
    );

    it('keeps unselected hosts local and surfaces daemon capability_unavailable and non-lease not_found without falling back', async () => {
      const local = makeLocal();
      configureRoute({ platform: 'freebsd', latched: true });
      await expect(read(local)).resolves.toEqual(localResult);
      expect(local).toHaveBeenCalledTimes(1);
      expect(getContext).not.toHaveBeenCalled();

      local.mockClear();
      configureRoute();
      const payloads: Array<ConstructorParameters<ClientErrorCtor>[0]> = [
        {
          kind: 'capability_unavailable' as const,
          message: `${method} unavailable on daemon`,
          retry: { kind: 'never' as const },
        },
        {
          kind: 'not_found' as const,
          code: 'core.managedDelegation.notFound',
          message: 'The delegation was not found in this chat.',
          retry: { kind: 'never' as const },
        },
        {
          kind: 'not_found' as const,
          message: 'The worktree is not available.',
          retry: { kind: 'never' as const },
        },
      ];
      for (const payload of payloads) {
        query.mockRejectedValueOnce(new IsolatedClientError(payload));
        await expect(read(local)).rejects.toMatchObject({ payload });
        expect(local).not.toHaveBeenCalled();
        expect(noteFallback).not.toHaveBeenCalled();
      }
    });
  });

  it('throws unavailable on a latched daemon without reading in process (CAN-9913 PR 7.11d)', async () => {
    configureRoute({ latched: true });
    const local = jest.fn(() => Promise.resolve([]));
    await expect(
      route.readDelegationRootsInDaemon(
        { projectId: 'p1', worktreeId: 'w1' },
        local,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.managedDelegation.daemonUnavailable',
        retry: { kind: 'same_request' },
      },
    });
    expect(local).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('stays in process on app-managed workspaces and scopes with live delegates', async () => {
    for (const config of [
      { appManagedWorkspace: true },
      { liveInProcess: true },
    ]) {
      configureRoute(config);
      const local = jest.fn(() => Promise.resolve([]));
      await expect(
        route.readDelegationRootsInDaemon(
          { projectId: 'p1', worktreeId: 'w1' },
          local,
        ),
      ).resolves.toEqual([]);
      expect(local).toHaveBeenCalledTimes(1);
      expect(query).not.toHaveBeenCalled();
    }
  });

  it('re-notifies a daemon-read lifetime scope through the production preferences notification', async () => {
    const service = lifetimeService.managedDelegationLifetimeStatus;
    const read = jest.spyOn(service, 'getLifetimeStatus');
    const notified: { projectId: string; worktreeId: string }[] = [];
    const tracked = { projectId: 'p-settings', worktreeId: 'w-settings' };
    const unsubscribe = service.subscribe((scope) => {
      if (scope.projectId === tracked.projectId) notified.push(scope);
    });
    try {
      lifetimeService.notifyManagedDelegationLifetimePreferencesChanged();
      await Promise.resolve();
      expect(notified).toEqual([]);
      const status = {
        kind: 'available',
        occupied: 1,
        retained: 0,
        limit: 8,
        cap: 16,
        atLimit: false,
        canExtend: false,
        atCap: false,
        refusedChatIds: [],
      } as const;
      configureRoute({ queryImpl: () => Promise.resolve(status) });
      const local = jest.fn(() =>
        Promise.reject(new Error('a tracked scope is never read in process')),
      );
      await expect(
        route.readDelegationLifetimeStatusInDaemon(tracked, local),
      ).resolves.toEqual(status);
      lifetimeService.notifyManagedDelegationLifetimePreferencesChanged();
      await Promise.resolve();
      expect(notified).toEqual([tracked]);
      expect(read).not.toHaveBeenCalled();
      expect(local).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      read.mockRestore();
    }
  });

  it('keeps a daemon-read lifetime scope known to Electron so a limit change re-notifies it', async () => {
    const scope = { projectId: 'p1', worktreeId: 'w1' };
    const daemonStatus = {
      kind: 'available' as const,
      occupied: 1,
      retained: 0,
      limit: 8,
      cap: 16,
      atLimit: false,
      canExtend: false,
      atCap: false,
      refusedChatIds: [],
    };
    configureRoute({ queryImpl: () => Promise.resolve(daemonStatus) });
    trackLifetimeScope.mockClear();
    const local = jest.fn(() => Promise.resolve(daemonStatus));
    await expect(
      route.readDelegationLifetimeStatusInDaemon(scope, local),
    ).resolves.toEqual(daemonStatus);
    expect(local).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith(
      'core.managedDelegation.lifetime.status',
      scope,
    );
    expect(trackLifetimeScope).toHaveBeenCalledWith(scope);
  });

  it('keeps the lifetime status in process while Electron holds capacity refusals for the scope', async () => {
    const scope = { projectId: 'p1', worktreeId: 'w1' };
    const inProcessStatus = {
      kind: 'available' as const,
      occupied: 8,
      retained: 0,
      limit: 8,
      cap: 16,
      atLimit: true,
      canExtend: true,
      atCap: false,
      refusedChatIds: ['c1'],
    };
    configureRoute({ refusals: true });
    const local = jest.fn(() => Promise.resolve(inProcessStatus));
    await expect(
      route.readDelegationLifetimeStatusInDaemon(scope, local),
    ).resolves.toEqual(inProcessStatus);
    expect(local).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  it('falls back in process on capability_unavailable and maps core.managedDelegation.notFound without falling back', async () => {
    configureRoute({
      queryImpl: (_method, _params, CanopyClientError) =>
        Promise.reject(
          new CanopyClientError({
            kind: 'capability_unavailable',
            code: 'core.managedDelegation.capabilityUnavailable',
            message: 'Unsupported chat store',
            retry: { kind: 'never' },
          }),
        ),
    });
    const localTranscript = jest.fn(() =>
      Promise.resolve({ ok: true as const, items: [] }),
    );
    await expect(
      route.readDelegationTranscriptInDaemon(
        {
          projectId: 'p1',
          worktreeId: 'w1',
          chatId: 'c1',
          delegationId: 'd1',
          runGeneration: 1,
        },
        localTranscript,
      ),
    ).resolves.toEqual({ ok: true, items: [] });
    expect(localTranscript).toHaveBeenCalledTimes(1);

    configureRoute({
      queryImpl: (_method, _params, CanopyClientError) =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            code: 'core.managedDelegation.notFound',
            message: 'The delegation was not found in this chat.',
            retry: { kind: 'never' },
          }),
        ),
    });
    const shouldNotFallback = jest.fn(() => {
      throw new Error(
        'should not fall back for core.managedDelegation.notFound',
      );
    });
    await expect(
      route.readDelegationTranscriptPageInDaemon(
        {
          projectId: 'p1',
          worktreeId: 'w1',
          chatId: 'c1',
          delegationId: 'missing',
        },
        shouldNotFallback,
      ),
    ).resolves.toEqual({
      ok: false,
      code: 'not_found',
      error: 'The delegation was not found in this chat.',
    });
    expect(shouldNotFallback).not.toHaveBeenCalled();
  });
});

// Keep the comparison in the desktop host: the daemon must never import
// Electron's retained implementation, even from its tests.
const describeWorktreeReads =
  process.platform === 'win32' ? describe.skip : describe;
describeWorktreeReads('delegation worktree reads', () => {
  let root: string;
  let secret: Buffer;
  let socketPath: string;
  let tokenRef: string;
  let stopDaemon: () => Promise<unknown>;

  // Cold-loading the daemon graph and building the native broker can consume
  // most of the read deadline before the client has sent a single query.
  beforeAll(async () => {
    const { execFileSync } = await import('node:child_process');
    const { randomBytes } = await import('node:crypto');
    const { mkdtemp, realpath } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const pathApi = await import('node:path');
    // Exercise the real retained reader with its native confinement boundary.
    execFileSync(
      process.execPath,
      ['scripts/build-delegation-file-broker.mjs', '--host'],
      { cwd: process.cwd(), timeout: 60_000, stdio: 'pipe' },
    );
    const { startCanopyDaemon } =
      await import('../../../../../core-daemon/src/daemon');
    root = await realpath(
      await mkdtemp(pathApi.join(tmpdir(), 'delegation-equivalence-')),
    );
    secret = randomBytes(32);
    const daemon = await startCanopyDaemon({
      dataRoot: root,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      secureDataRoot: pathApi.join(root, 'secure'),
      coworkManagedDirName: '.canopy',
      environment: process.env,
      toolsNamespace: 'canopy',
      ownerSecret: secret,
    });
    stopDaemon = (): Promise<unknown> => daemon.stop('test');
    socketPath = daemon.descriptor.endpoint.path;
    tokenRef = daemon.descriptor.tokenRef;
  }, 60_000);

  afterAll(async () => {
    const { rm } = await import('node:fs/promises');
    try {
      await stopDaemon?.();
    } finally {
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  it(
    'matches daemon worktree reads with retained Electron readers (CAN-9909)',
    compareWorktreeReads,
    10_000,
  );

  async function compareWorktreeReads(): Promise<void> {
    const { execFileSync, spawn } = await import('node:child_process');
    const { createHash } = await import('node:crypto');
    const { mkdir, writeFile, rm } = await import('node:fs/promises');
    const pathApi = await import('node:path');
    const join = (...parts: string[]): string => pathApi.join(...parts);
    const { connectCanopyClient } = await import('@canopy/core-client/node');
    const { createCanopyDesktopPeerProof } =
      await import('@canopy/core-transport');
    const {
      CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
      DelegationChangesGetResultSchema,
      DelegationWorktreeSummaryResultSchema,
    } = await import('@canopy/protocol/canopy-core');
    const { FileDelegationStorage } =
      await import('@canopy/core-runtime/node/chat/delegation/storage');
    const projectId = 'equivalence-project';
    const worktreeId = 'equivalence-worktree';
    const delegationId = '11111111-1111-4111-8111-111111111111';
    const directory = join(
      root,
      'workspaces',
      projectId,
      'worktree-data',
      worktreeId,
      'delegation',
    );
    const repo = join(root, 'source');
    const checkout = join(directory, 'worktrees', delegationId);
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const runnerPath = '../../agents/claude-process-host-runner';
    const configPath = '../../pipelines/config-paths';
    jest.doMock(runnerPath, () => ({
      spawnClaudeCodeProcessOffMain: ({
        command,
        args,
        ...options
      }: {
        command: string;
        args: string[];
        cwd: string;
        env: NodeJS.ProcessEnv;
        signal: AbortSignal;
      }): ChildProcessWithoutNullStreams =>
        spawn(command, args, { ...options, stdio: 'pipe' }),
    }));
    jest.doMock(configPath, () => ({
      getBundledDelegationFileBrokerPath: (): string =>
        join(
          process.cwd(),
          `.cache/bin/${process.platform}-${process.arch}/canopy-file-broker`,
        ),
    }));
    try {
      await mkdir(repo, { recursive: true });
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.email', 'test@example.com');
      git(repo, 'config', 'user.name', 'Test');
      await writeFile(join(repo, 'retained.txt'), 'one\ntwo\n');
      await writeFile(join(repo, 'deleted.txt'), 'gone\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'Starting copy');
      const revision = git(repo, 'rev-parse', 'HEAD');
      await mkdir(join(directory, 'worktrees'), { recursive: true });
      git(repo, 'worktree', 'add', '--detach', checkout, revision);
      await writeFile(join(checkout, 'retained.txt'), 'one\nthree\n');
      await writeFile(join(checkout, 'added.txt'), 'added\n');
      await rm(join(checkout, 'deleted.txt'));
      const record: StoredDelegation = {
        version: 2,
        callKey: 'a'.repeat(64),
        requestHash: 'a'.repeat(64),
        parent: {
          projectId,
          worktreeId,
          chatId: 'chat-1',
          sessionKey: `${projectId}/${worktreeId}/chat-1`,
          harnessId: 'claude',
          turnId: 'turn-1',
          toolCallId: 'tool-1',
          runtimeGeneration: 1,
          depth: 0,
        },
        task: {
          modelId: 'sonnet',
          description: 'Read comparison',
          prompt: 'Read files',
          executionMode: 'background',
          contextPolicy: 'task_only',
          isolation: 'worktree',
        },
        createdAt: 1700000000000,
        isolationRevision: revision,
        state: {
          delegationId,
          runGeneration: 1,
          sequence: 1,
          status: 'completed',
          startedAt: 1700000000000,
          finishedAt: 1700000000001,
          finalText: 'Done',
          outputTruncated: false,
          transcript: [],
        },
        launch: {
          version: 1,
          delegationId,
          launchKey: 'a'.repeat(64),
          runGeneration: 1,
          phase: 'settled',
          terminalStatus: 'completed',
        },
        delivery: { status: 'unclaimed' },
      };
      await new FileDelegationStorage(join(directory, 'runs')).commit(record);
      const { readFile } = await import('node:fs/promises');
      const hash = createHash('sha256').update(root).digest('hex');
      const client = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: socketPath,
          auth: {
            secret: await readFile(tokenRef, 'utf8'),
            dataRootHash: hash,
          },
        },
        desktopPeerProof: (connectionId) =>
          createCanopyDesktopPeerProof(secret, connectionId, hash),
        clientName: 'delegation-equivalence',
        clientVersion: '0',
        definitions: {
          queries: CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
          instructions: CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
      });
      try {
        await client.instruction('core.client.lease.acquire', {
          clientInstanceId: 'delegation-equivalence',
          interfaceKind: 'desktop',
          label: 'Read comparison',
          interactive: false,
          foreground: false,
          renewalIntervalMs: 1000,
          _meta: { idempotencyKey: 'equivalence-lease' },
        });
        const retained =
          await import('../../agents/delegation/manage-workspace');
        const params = { projectId, worktreeId, delegationId, revision };
        const local = {
          directory,
          delegationId,
          revision,
          signal: new AbortController().signal,
        };
        const summary = DelegationWorktreeSummaryResultSchema.parse(
          await client.query('core.managedDelegation.worktree.summary', params),
        );
        expect(summary.summary).toEqual(
          await retained.readIsolatedDelegationWorktreeSummary({
            ...local,
            record,
          }),
        );
        const compareChanges = async (): Promise<
          ReturnType<typeof DelegationChangesGetResultSchema.parse>
        > => {
          const actual = DelegationChangesGetResultSchema.parse(
            await client.query('core.managedDelegation.changes.get', params),
          );
          const expected = await retained.readIsolatedDelegationChanges(local);
          expect(
            actual.changes.files.map(({ path, change }) => ({ path, change })),
          ).toEqual(
            expected.files.map(({ path, change }) => ({ path, change })),
          );
          const changedLines = (diff: string | undefined): string[] =>
            (diff ?? '')
              .split('\n')
              .filter(
                (line) => /^[+-]/.test(line) && !/^(---|\+\+\+)/.test(line),
              );
          for (const entry of actual.changes.files)
            expect(changedLines(entry.diff)).toEqual(
              changedLines(
                expected.files.find((file) => file.path === entry.path)?.diff,
              ),
            );
          return actual;
        };
        await compareChanges();
        git(checkout, 'rm', '--cached', '--quiet', 'retained.txt');
        await writeFile(join(checkout, '.gitignore'), 'retained.txt\n');
        expect(
          (await compareChanges()).changes.files.find(
            (file) => file.path === 'retained.txt',
          ),
        ).toMatchObject({ change: 'modified' });
        await rm(join(checkout, 'retained.txt'));
        expect(
          (await compareChanges()).changes.files.find(
            (file) => file.path === 'retained.txt',
          ),
        ).toMatchObject({ change: 'deleted' });
      } finally {
        await client.close();
      }
    } finally {
      jest.dontMock(runnerPath);
      jest.dontMock(configPath);
    }
  }
});

describe('delegation control in-process fallback (CAN-9909)', () => {
  it('settles in process only for a pre-send unreachable daemon or a missing owner', async () => {
    await jest.isolateModulesAsync(async () => {
      const { CanopyClientError } = await import('@canopy/core-client');
      const { markUnreachable } = await import('../electron-daemon-connection');
      const { isDaemonControlFallback, tryDaemonControl } =
        await import('../core-managed-delegation-adapter');
      const ownerMissing = (
        code:
          | 'core.managedDelegation.ownerUnavailable'
          | 'worker.agent.ownerUnavailable',
      ): Error =>
        new CanopyClientError({
          kind: 'unavailable',
          code,
          message: 'No desktop owner is connected.',
          retry: { kind: 'same_idempotency_key' },
        });

      // Before the send: the daemon never saw the control.
      expect(
        isDaemonControlFallback(
          markUnreachable(new Error('down'), 'host_unavailable'),
        ),
      ).toBe(true);
      // Mid-call: the daemon may already have applied it, so only a control
      // that is safe to settle twice repeats in process.
      expect(
        isDaemonControlFallback(
          markUnreachable(new Error('lost'), 'connection_lost'),
        ),
      ).toBe(false);
      expect(
        isDaemonControlFallback(
          markUnreachable(new Error('lost again'), 'connection_lost'),
          { repeatable: true },
        ),
      ).toBe(true);

      // core-daemon's owner host-request failures: only a missing owner is
      // ownerUnavailable; a timed-out, full or closed request is retried
      // with the same key and never repeated in process.
      const { DelegationHostRequestError, delegationHostRequestFailure } =
        await import('@canopy/core-runtime/node/agent/delegation-control');
      expect(
        delegationHostRequestFailure(
          new DelegationHostRequestError('owner_unavailable', 'gone'),
          'core.managedDelegation',
        ).payload,
      ).toMatchObject({
        kind: 'unavailable',
        code: 'core.managedDelegation.ownerUnavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      for (const reason of ['timed_out', 'queue_full', 'closed'] as const) {
        const failure = delegationHostRequestFailure(
          new DelegationHostRequestError(reason, reason),
          'worker.agent',
        );
        expect(failure.payload).toMatchObject({
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        });
        expect(failure.payload.code).toBeUndefined();
        expect(
          isDaemonControlFallback(new CanopyClientError(failure.payload), {
            repeatable: true,
          }),
        ).toBe(false);
      }
      expect(
        isDaemonControlFallback(
          ownerMissing('core.managedDelegation.ownerUnavailable'),
        ),
      ).toBe(true);
      expect(
        isDaemonControlFallback(ownerMissing('worker.agent.ownerUnavailable')),
      ).toBe(true);
      // An owner that timed out may still run it: retried, not repeated here.
      expect(
        isDaemonControlFallback(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'The desktop owner did not settle the request.',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      ).toBe(false);
      expect(
        isDaemonControlFallback(
          new CanopyClientError({
            kind: 'permission_denied',
            message: 'Refused.',
            retry: { kind: 'never' },
          }),
        ),
      ).toBe(false);
      expect(isDaemonControlFallback(new Error('boom'))).toBe(false);

      await expect(tryDaemonControl(() => Promise.resolve(3))).resolves.toEqual(
        { value: 3 },
      );
      await expect(
        tryDaemonControl(() =>
          Promise.reject(
            ownerMissing('core.managedDelegation.ownerUnavailable'),
          ),
        ),
      ).resolves.toBeNull();
      const refused = new Error('refused');
      await expect(
        tryDaemonControl(() => Promise.reject(refused)),
      ).rejects.toBe(refused);
    });
  });
});

describe('attached Windows desktop: delegation control settles in process (CAN-9909)', () => {
  // A Windows desktop that only attached is not the daemon's proven peer
  // (until the CAN-6986 handover), so its session's manifest offers no
  // control. Every control settles in process before anything is sent.
  it('stop, stopAll, native interrupt and Off revocation never reach the daemon', async () => {
    const instruction = jest.fn(() =>
      Promise.reject(new Error('A control was sent to the daemon.')),
    );
    const attachedSession = {
      instruction,
      signal: new AbortController().signal,
      manifest: { has: (): boolean => false },
    };
    const stopManagedDelegationForUser = jest.fn(() =>
      Promise.resolve({ ok: true as const, value: { accepted: true } }),
    );
    const stopAllManagedDelegationsForUser = jest.fn(() =>
      Promise.resolve({ ok: true as const, value: { stopped: 2 } }),
    );
    const revokeManagedDelegations = jest.fn(() => Promise.resolve());
    const stopNativeSubagentForClaudeSession = jest.fn(() =>
      Promise.resolve('stopped' as const),
    );
    const handlers = new Map<
      string,
      (_event: unknown, ...args: unknown[]) => unknown
    >();
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<Record<string, unknown>>('@canopy/core-platform'),
      hostPlatformOperatingSystem: (): 'win32' => 'win32',
    }));
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
        Promise.resolve({ authorityId: 'local-1' }),
      getElectronDaemonConnections: (): {
        get: () => Promise<{ client: typeof attachedSession }>;
      } => ({
        get: (): Promise<{ client: typeof attachedSession }> =>
          Promise.resolve({ client: attachedSession }),
      }),
      peekElectronDaemonHost: (): undefined => undefined,
    }));
    const localRead = jest.fn(() => Promise.resolve({ files: [] }));
    jest.doMock('../../agents/delegation/service', () => ({
      readManagedDelegationWorktreeSummaryForUser: localRead,
      readManagedDelegationChangesForUser: localRead,
      stopManagedDelegationForUser,
      stopAllManagedDelegationsForUser,
      revokeManagedDelegations,
    }));
    jest.doMock(
      '@canopy/desktop-shared/node/agent/providers/claude/claude-session',
      () => ({
        stopNativeSubagentForClaudeSession,
      }),
    );
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: (
        channel: string,
        handler: (_event: unknown, ...args: unknown[]) => unknown,
      ): void => {
        handlers.set(channel, handler);
      },
    }));
    jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
      ...jest.requireActual<object>('@canopy/core-runtime/node/agent/session'),
      listDelegationActivity: (): readonly unknown[] => [],
      parseDelegationSessionKey: (): null => null,
      subscribeDelegationActivity: (): (() => void) => (): void => undefined,
      // The in-process native interrupt reads the session through the port.
      agentSessionRuntime: (): object => ({
        getClaudeNativeSubagentTaskForSession: (): {
          taskId: string;
          backgrounded: boolean;
        } => ({
          taskId: 'task-1',
          backgrounded: false,
        }),
        getCodexNativeSubagentInterruptState: (): string => 'not_found',
      }),
    }));
    jest.doMock('../../lib/window-send', () => ({
      sendToAllWindows: jest.fn(),
    }));
    jest.doMock('../../services/desktop-session-snapshot-invalidation', () => ({
      requestDesktopSessionSnapshotInvalidation: jest.fn(),
    }));
    await jest.isolateModulesAsync(async () => {
      try {
        const route = await import('../daemon-delegation-control-route');
        const adapter = await import('../core-managed-delegation-adapter');
        const { registerManagedDelegationHandlers } =
          await import('../../ipc/managed-delegation');
        const { interruptNativeSubagent } =
          await import('../../ipc/native-subagents');
        const lifecycle = await import('../../agents/delegation/lifecycle');
        const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
        registerManagedDelegationHandlers();
        const invoke = (channel: string, payload: unknown): Promise<unknown> =>
          Promise.resolve(
            handlers.get(channel)?.({ sender: { id: 1 } }, payload),
          );
        const target = {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
        };

        // Windows stays selected; the manifest decides per session.
        expect(route.selectDaemonDelegationControl()).toBe(true);
        expect(adapter.lacksDaemonControl(attachedSession)).toBe(true);
        expect(
          adapter.lacksDaemonControl({
            manifest: { has: (): boolean => true },
          }),
        ).toBe(false);

        await expect(
          invoke(IPC_CHANNELS.managedDelegationStop, {
            ...target,
            delegationId: 'del-1',
          }),
        ).resolves.toEqual({ ok: true });
        expect(stopManagedDelegationForUser).toHaveBeenCalledWith(
          target,
          'del-1',
        );

        await expect(
          invoke(IPC_CHANNELS.managedDelegationStopAll, target),
        ).resolves.toEqual({ ok: true, stopped: 2 });
        expect(stopAllManagedDelegationsForUser).toHaveBeenCalledWith(target);

        await expect(
          interruptNativeSubagent({
            ...target,
            subagentKind: 'claude-native',
            subagentId: 'sub-1',
          }),
        ).resolves.toEqual({ ok: true });
        expect(stopNativeSubagentForClaudeSession).toHaveBeenCalledTimes(1);

        // Mode Off: the daemon policy update is refused before the send, so
        // preferences settles it in process (isDaemonControlFallback), and
        // the revocation lifecycle revokes live delegates in process.
        const policyRefusal = await route
          .updateDelegationPolicyInDaemon({ mode: 'off' })
          .then(
            () => null,
            (error: unknown) => error,
          );
        expect(policyRefusal).toBeInstanceOf(
          adapter.DaemonControlNotOfferedError,
        );
        expect(adapter.isDaemonControlFallback(policyRefusal)).toBe(true);
        lifecycle.installDelegationLifecycle({
          shutdown: () => Promise.resolve(),
          isDeliveryActive: () => false,
          claimDelivery: () => false,
          releaseDelivery: () => undefined,
          retireDelivery: () => undefined,
        });
        await lifecycle.revokeDelegationLifecycle();
        expect(revokeManagedDelegations).toHaveBeenCalledTimes(1);

        expect(instruction).not.toHaveBeenCalled();

        // The IPC sender, never a request field, selects the outage policy.
        const { getElectronDaemonHealth } =
          await import('../electron-daemon-health');
        const bridge = await import('../../remote-control/host/bridge-window');
        const latch = jest
          .spyOn(getElectronDaemonHealth(), 'isLatched')
          .mockReturnValue(true);
        const sender = jest
          .spyOn(bridge, 'resolveRemoteBridgeSender')
          .mockImplementation(({ id }) => (id === 2 ? 'controller' : null));
        try {
          const request = {
            ...target,
            delegationId: 'del-1',
            revision: 'a'.repeat(40),
            failClosed: false,
          };
          const invalid = { ...request, revision: 'invalid' };
          await expect(
            invoke(IPC_CHANNELS.managedDelegationWorktreeSummary, invalid),
          ).resolves.toEqual({
            ok: false,
            error: 'Invalid managed delegation request.',
          });
          await expect(
            invoke(IPC_CHANNELS.managedDelegationChanges, invalid),
          ).rejects.toThrow('Invalid managed delegation request');
          for (const channel of [
            IPC_CHANNELS.managedDelegationWorktreeSummary,
            IPC_CHANNELS.managedDelegationChanges,
          ]) {
            localRead.mockClear();
            await expect(invoke(channel, request)).rejects.toMatchObject({
              payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
            });
            expect(localRead).not.toHaveBeenCalled();
            await expect(
              handlers.get(channel)?.({ sender: { id: 2 } }, request),
            ).resolves.toMatchObject({ ok: true });
            expect(localRead).toHaveBeenCalledTimes(1);
            localRead.mockRejectedValueOnce(new Error('local reader failed'));
            await expect(
              handlers.get(channel)?.({ sender: { id: 2 } }, request),
            ).resolves.toEqual({
              ok: false,
              error:
                channel === IPC_CHANNELS.managedDelegationChanges
                  ? "Couldn't read the delegate's changes."
                  : "Couldn't read the delegate's worktree summary.",
            });
          }
        } finally {
          sender.mockRestore();
          latch.mockRestore();
        }
      } finally {
        for (const name of [
          '@canopy/core-platform',
          '../electron-daemon-access',
          '../../agents/delegation/service',
          '@canopy/desktop-shared/node/agent/providers/claude/claude-session',
          '../../ipc/register',
          '@canopy/core-runtime/node/agent/session',
          '../../lib/window-send',
          '../../services/desktop-session-snapshot-invalidation',
        ])
          jest.dontMock(name);
      }
    });
  });
});

describe('fail-closed daemon outage errors pass universal dispatcher schemas (CAN-9913 PR 7.11d)', () => {
  it('returns retryable unavailable through createCanopyDispatcher for plan, hook-source and observability outages', async () => {
    // Reuse the immutable protocol/runtime graphs instead of loading duplicate
    // copies inside the isolated registry, keeping worker heap well below the
    // CI limit. No schema is stubbed.
    const coreRuntime = jest.requireActual<typeof DelegationControlCoreRuntime>(
      '@canopy/core-runtime',
    );
    // The plan and hook-source routes import CanopyOperationError from this
    // subpath; pin it too so the dispatcher sees the same error class.
    const coreRuntimeErrors = jest.requireActual<object>(
      '@canopy/core-runtime/runtime/errors',
    );
    const obsRuntime = jest.requireActual<typeof ObsRuntime>(
      '@canopy/core-runtime/observability',
    );
    const coreClient = jest.requireActual<typeof ArchiveListCoreClient>(
      '@canopy/core-client',
    );

    const emptyModule = (): object => ({});
    const mockedModules = [
      '@canopy/core-runtime',
      '@canopy/core-runtime/runtime/errors',
      '@canopy/core-runtime/observability',
      '@canopy/core-client',
      '@canopy/core-platform',
      '../electron-daemon-access',
      '../electron-daemon-health',
    ];

    await jest.isolateModulesAsync(async () => {
      let latched = true;
      const mockFilesContext = jest.fn<Promise<unknown>, []>(() =>
        Promise.reject(new Error('daemon offline')),
      );
      const mockGet = jest.fn<Promise<unknown>, [unknown, unknown]>(() =>
        Promise.reject(new Error('unexpected daemon connect')),
      );
      const mockNoteFallback = jest.fn();

      jest.doMock('@canopy/core-runtime', () => coreRuntime);
      jest.doMock(
        '@canopy/core-runtime/runtime/errors',
        () => coreRuntimeErrors,
      );
      jest.doMock('@canopy/core-runtime/observability', () => obsRuntime);
      jest.doMock('@canopy/core-client', () => coreClient);
      jest.doMock('@canopy/core-platform', () => ({
        hostPlatformOperatingSystem: (): 'darwin' => 'darwin',
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): { get: jest.Mock } => ({
          get: mockGet,
        }),
        getElectronDaemonFilesContext: mockFilesContext,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: () => void;
          noteFallback: jest.Mock;
        } => ({
          isLatched: (): boolean => latched,
          setConsumerEnabled: (): void => undefined,
          noteFallback: mockNoteFallback,
        }),
      }));

      try {
        const { LOCAL_DESKTOP_AUTHORITY_ID } =
          await import('../desktop-runtime-identity');
        const { listPlansInDaemon, getPlanInDaemon } =
          await import('../../lib/daemon-plan-read-route');
        const { withDaemonHookSourceRead } =
          await import('../../lib/daemon-hook-source-route');
        const { routeObservabilityReadsOnDaemon } =
          await import('../daemon-observability-read-route');

        const planInProcessList = jest.fn(() => Promise.resolve({ plans: [] }));
        const planInProcessGet = jest.fn(() => Promise.resolve({ plan: null }));

        const hookSourceInProcessGet = jest.fn(() =>
          Promise.resolve({
            sourceKind: 'hook' as const,
            triggerName: 'pr:create',
            effectiveActions: null,
            layers: [],
          }),
        );
        const hookSourceHandlers = withDaemonHookSourceRead({
          queries: {
            'core.initiatedWork.source.get': hookSourceInProcessGet,
            'core.initiatedWork.source.list': () =>
              Promise.resolve({ sources: [] }),
          },
        });

        const obsInProcessMetrics = jest.fn(() =>
          Promise.reject(new Error('in-process metrics should not run')),
        );
        const obsInProcessTabSummary = jest.fn(() =>
          Promise.reject(new Error('in-process tab summary should not run')),
        );
        const obsModel: ObsRuntime.ObservabilityReadModel = {
          loadAuditOverview: () => ({
            version: 1,
            historicalMode: 'forward-only',
            retentionDays: 30,
            recentEntries: [],
          }),
          loadHistory: () => Promise.resolve({ entries: [], hasMore: false }),
          loadTranscript: () =>
            Promise.resolve({ type: 'not_available' as const }),
          loadUsageTimeseries: () =>
            Promise.reject(new Error('in-process timeseries should not run')),
          loadUsageMetrics: obsInProcessMetrics,
          loadUsageMetricsView: () =>
            Promise.reject(new Error('in-process metrics view should not run')),
          loadUsageTabSummary: obsInProcessTabSummary,
          getRetentionDays: () => 30,
          subscribe: () => (): void => undefined,
        };
        const obsHandlers = obsRuntime.createCoreObservabilityHandlers(
          routeObservabilityReadsOnDaemon(
            obsModel,
            () => ({ pendingWrites: false, generation: 1 }),
            (page) => Promise.resolve(page),
          ),
        );

        const dispatcher = coreRuntime.createCanopyDispatcher({
          profile: 'core+worker',
          definitions: {
            queries: {
              ...protocol.CORE_PLAN_QUERY_DEFINITIONS,
              ...protocol.CORE_INITIATED_WORK_SOURCE_QUERIES,
              ...protocol.CORE_OBSERVABILITY_QUERIES,
            },
            instructions: {},
            streams: {},
          },
          handlers: {
            queries: {
              'core.plan.list': ({ scope }) =>
                listPlansInDaemon(scope, planInProcessList),
              'core.plan.get': ({ scope, planId }) =>
                getPlanInDaemon(scope, planId, planInProcessGet),
              'core.plan.detected.list': () =>
                Promise.resolve({ detected: [] }),
              ...hookSourceHandlers.queries,
              ...obsHandlers.queries,
            },
            instructions: {},
            streams: {},
          },
        });

        const relayMainCaller = {
          principalId: 'local-desktop-renderer:main',
          clientInstanceId:
            'renderer-relay:00000000-0000-4000-8000-000000000003',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop' as const,
          grants: [
            protocol.PLAN_GRANTS.read,
            protocol.CORE_INITIATED_WORK_SOURCE_GRANTS.read,
            protocol.CORE_OBSERVABILITY_GRANTS.read,
          ],
        };

        const expectedQueryUnavailable = {
          payload: {
            kind: 'unavailable',
            retry: { kind: 'same_request' },
          },
        };

        // Both a latched daemon and an unreachable daemon must survive the
        // universal dispatcher's closed protocol error schemas intact.
        for (const isLatched of [true, false]) {
          latched = isLatched;
          mockNoteFallback.mockClear();

          await expect(
            dispatcher.query(
              'core.plan.list',
              { scope: { projectId: 'proj-1', worktreeId: 'wt-1' } },
              { caller: relayMainCaller },
            ),
          ).rejects.toMatchObject(expectedQueryUnavailable);

          await expect(
            dispatcher.query(
              'core.plan.get',
              {
                scope: { projectId: 'proj-1', worktreeId: 'wt-1' },
                planId: 'plan-1',
              },
              { caller: relayMainCaller },
            ),
          ).rejects.toMatchObject(expectedQueryUnavailable);

          await expect(
            dispatcher.query(
              'core.initiatedWork.source.get',
              {
                sourceKind: 'hook',
                target: { kind: 'project', workspaceId: 'proj-1' },
                triggerName: 'pr:create',
              },
              { caller: relayMainCaller },
            ),
          ).rejects.toMatchObject(expectedQueryUnavailable);

          await expect(
            dispatcher.query(
              'core.observability.usage.query',
              {
                kind: 'metrics',
                request: { startDate: '2026-12-01', endDate: '2026-12-11' },
              },
              { caller: relayMainCaller },
            ),
          ).rejects.toMatchObject(expectedQueryUnavailable);

          await expect(
            dispatcher.query(
              'core.observability.summary.get',
              { kind: 'tab', request: { tab: 'cost' } },
              { caller: relayMainCaller },
            ),
          ).rejects.toMatchObject(expectedQueryUnavailable);

          if (!isLatched) {
            expect(mockNoteFallback).toHaveBeenCalledWith(
              'plan_reads',
              'host_unavailable',
            );
            expect(mockNoteFallback).toHaveBeenCalledWith(
              'hook_source_reads',
              'host_unavailable',
            );
            expect(mockNoteFallback).toHaveBeenCalledWith(
              'observability_reads',
              'host_unavailable',
            );
          }
        }

        expect(planInProcessList).not.toHaveBeenCalled();
        expect(planInProcessGet).not.toHaveBeenCalled();
        expect(hookSourceInProcessGet).not.toHaveBeenCalled();
        expect(obsInProcessMetrics).not.toHaveBeenCalled();
        expect(obsInProcessTabSummary).not.toHaveBeenCalled();
      } finally {
        for (const name of mockedModules) {
          jest.doMock(name, emptyModule);
          jest.dontMock(name);
        }
      }
    });
  });
});

describe('search query on the agent host route (CAN-9913 7.9h)', () => {
  const { DAEMON_SEARCH_PLATFORMS, selectDaemonSearchRoute } =
    jest.requireActual<typeof SearchRouteModule>('../daemon-search-route');
  const { createDesktopRuntime } =
    jest.requireActual<typeof DesktopRuntimeModule>('../desktop-runtime');
  const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
    typeof DesktopRuntimeIdentityModule
  >('../desktop-runtime-identity');
  const { CanopyClientError } = jest.requireActual<
    typeof ArchiveListCoreClient
  >('@canopy/core-client');
  const { CanopyOperationError } = jest.requireActual<
    typeof DelegationControlCoreRuntime
  >('@canopy/core-runtime');
  const { AGENT_HOST_NAMESPACES } = jest.requireActual<
    typeof AgentHostingModule
  >('@canopy/core-runtime/node/agent/hosting');
  const { STORAGE_OWNERSHIP } = jest.requireActual<
    typeof StorageOwnershipModule
  >('@canopy/core-runtime/storage');
  const { CORE_SEARCH_GRANTS } = protocol;

  const CALLER: ProtocolCanopyCoreModule.CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'search-route-golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [CORE_SEARCH_GRANTS.read],
  };

  const BASE_PARAMS: ProtocolCanopyCoreModule.CanopyQueryParams<'core.search.query'> =
    {
      query: 'needle',
      scope: {
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
      },
      sources: ['live_chat'],
      cursor: null,
      limit: 10,
    };

  const DAEMON_RESULT: ProtocolCanopyCoreModule.CanopyQueryResult<'core.search.query'> =
    {
      indexRevision: 7,
      hits: [
        {
          document: {
            documentId: 'doc-1',
            ref: { kind: 'chat', id: 'chat-1' },
            source: 'live_chat',
            title: 'Daemon search hit',
            description: null,
            provider: 'claude',
            updatedAt: '2026-12-10T00:00:00.000Z',
            archivedAt: null,
            messageCount: 3,
            reviewStatus: null,
          },
          score: 1,
          snippet: 'needle in haystack',
          matches: [{ start: 0, end: 6 }],
        },
      ],
      nextCursor: null,
    };

  function inProcessIndexFixture(): {
    index: () => Promise<SearchAdapterModule.CoreSearchIndex>;
    queryResponsive: jest.Mock;
    getIndexRevision: jest.Mock;
  } {
    const getIndexRevision = jest.fn(() => 2);
    const queryResponsive = jest.fn(() =>
      Promise.resolve([
        {
          docId: 'local-doc-1',
          source: 'live' as const,
          projectId: 'ws-1',
          worktreeId: 'wt-1',
          chatId: 'chat-local',
          title: 'Local search hit',
          description: null,
          providerType: 'claude',
          updatedAt: Date.parse('2026-12-10T00:00:00.000Z'),
          archivedAt: null,
          messageCount: 1,
          snippet: 'local needle',
          matchRanges: [{ start: 6, end: 12 }],
        },
      ]),
    );
    const index = (): Promise<SearchAdapterModule.CoreSearchIndex> =>
      Promise.resolve({ getIndexRevision, queryResponsive });
    return { index, queryResponsive, getIndexRevision };
  }

  it('enables win32 alongside darwin and linux and follows agent-host ownership fail-closed', () => {
    expect(DAEMON_SEARCH_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });

    const allDaemon: StorageOwnershipModule.StorageOwnershipRow[] =
      AGENT_HOST_NAMESPACES.map((id) => ({
        id,
        transitionOwner: 'daemon' as const,
        currentWriters: ['daemon' as const],
        schemaVersion: 1,
        backupPolicy: 'none' as const,
      }));
    const partial: StorageOwnershipModule.StorageOwnershipRow[] = allDaemon.map(
      (row, idx) =>
        idx === 0 ? { ...row, transitionOwner: 'legacy' as const } : row,
    );

    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(selectDaemonSearchRoute(STORAGE_OWNERSHIP, platform)).toBe(
        'in_process',
      );
      expect(selectDaemonSearchRoute(allDaemon, platform)).toBe('daemon');
      expect(selectDaemonSearchRoute(partial, platform)).toBe('in_process');
    }
    expect(selectDaemonSearchRoute(allDaemon, null)).toBe('in_process');
  });

  it('reads in process on the compiled route and never opens the daemon', async () => {
    const { index, queryResponsive } = inProcessIndexFixture();
    const daemonQuery = jest.fn();
    const dispatcher = createDesktopRuntime({
      searchIndex: index,
      searchReadRoute: { daemon: { query: daemonQuery } },
    });
    try {
      const result = await dispatcher.query('core.search.query', BASE_PARAMS, {
        caller: CALLER,
      });
      expect(result.indexRevision).toBe(2);
      expect(result.hits).toHaveLength(1);
      expect(result.hits[0]?.document.documentId).toBe('local-doc-1');
      expect(queryResponsive).toHaveBeenCalledTimes(1);
      expect(daemonQuery).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('routes core.search.query to the daemon with stripped authorityId, AbortSignal, and metadata, never reading in process', async () => {
    const { index, queryResponsive } = inProcessIndexFixture();
    const daemonQuery = jest.fn<
      Promise<ProtocolCanopyCoreModule.CanopyQueryResult<'core.search.query'>>,
      [
        ProtocolCanopyCoreModule.CanopyQueryParams<'core.search.query'>,
        { markReached: () => void },
        AbortSignal | undefined,
        ProtocolCanopyCoreModule.CanopyQueryRequestMetadata | undefined,
      ]
    >((_params, attempt) => {
      attempt.markReached();
      return Promise.resolve(DAEMON_RESULT);
    });
    const dispatcher = createDesktopRuntime({
      searchIndex: index,
      searchReadRoute: {
        route: () => 'daemon',
        daemon: { query: daemonQuery },
      },
    });
    const controller = new AbortController();
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const traceparent =
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    try {
      const result = await dispatcher.query('core.search.query', BASE_PARAMS, {
        caller: CALLER,
        signal: controller.signal,
        metadata: { deadlineAt, traceparent },
      });
      expect(result).toEqual(DAEMON_RESULT);
      expect(queryResponsive).not.toHaveBeenCalled();
      expect(daemonQuery).toHaveBeenCalledTimes(1);
      const [forwardedParams, , forwardedSignal, forwardedMetadata] =
        daemonQuery.mock.calls[0] ?? [];
      expect(forwardedParams).toEqual({
        ...BASE_PARAMS,
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
      });
      expect(forwardedSignal).toBeInstanceOf(AbortSignal);
      expect(forwardedSignal?.aborted).toBe(false);
      expect(forwardedMetadata).toEqual({ deadlineAt, traceparent });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('fails closed before reaching the daemon on external selectors, non-null cursor, or aborted signal', async () => {
    const { index, queryResponsive } = inProcessIndexFixture();
    const daemonQuery = jest.fn();
    const dispatcher = createDesktopRuntime({
      searchIndex: index,
      searchReadRoute: {
        route: () => 'daemon',
        daemon: { query: daemonQuery },
      },
    });
    try {
      await expect(
        dispatcher.query(
          'core.search.query',
          {
            ...BASE_PARAMS,
            scope: { ...BASE_PARAMS.scope, authorityId: 'remote-authority' },
          },
          { caller: CALLER },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });

      await expect(
        dispatcher.query(
          'core.search.query',
          {
            ...BASE_PARAMS,
            scope: { ...BASE_PARAMS.scope, targetId: 'worker-remote' },
          },
          { caller: CALLER },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });

      await expect(
        dispatcher.query(
          'core.search.query',
          { ...BASE_PARAMS, cursor: 'page-2' },
          { caller: CALLER },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        dispatcher.query('core.search.query', BASE_PARAMS, {
          caller: CALLER,
          signal: aborted.signal,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });

      expect(daemonQuery).not.toHaveBeenCalled();
      expect(queryResponsive).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('throws typed errors on unreachable daemon or daemon refusal with zero in-process fallback', async () => {
    const { index, queryResponsive } = inProcessIndexFixture();
    const daemonQuery = jest.fn();
    const dispatcher = createDesktopRuntime({
      searchIndex: index,
      searchReadRoute: {
        route: () => 'daemon',
        daemon: { query: daemonQuery },
      },
    });
    try {
      // Unreachable (fails before markReached)
      daemonQuery.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'The search service is unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        }),
      );
      const unreachableError = await dispatcher
        .query('core.search.query', BASE_PARAMS, {
          caller: CALLER,
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(unreachableError).toBeInstanceOf(CanopyOperationError);
      expect(unreachableError).toMatchObject({
        payload: { kind: 'unavailable' },
      });
      if (unreachableError instanceof CanopyOperationError) {
        expect(unreachableError.payload.code).toBeUndefined();
      }

      // Reached daemon refusal (including code stripping to match CoreSearchErrorSchema)
      daemonQuery.mockImplementationOnce(
        (_params, attempt: { markReached: () => void }) => {
          attempt.markReached();
          return Promise.reject(
            new CanopyClientError({
              kind: 'permission_denied',
              code: 'core.search.workflowRefused',
              message: 'Workflow assistant chats are not read here.',
              retry: { kind: 'never' },
            }),
          );
        },
      );
      await expect(
        dispatcher.query('core.search.query', BASE_PARAMS, {
          caller: CALLER,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          message: 'Workflow assistant chats are not read here.',
        },
      });

      // Reached daemon capability_unavailable
      daemonQuery.mockImplementationOnce(
        (_params, attempt: { markReached: () => void }) => {
          attempt.markReached();
          return Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'The daemon does not host search.',
              retry: { kind: 'never' },
            }),
          );
        },
      );
      await expect(
        dispatcher.query('core.search.query', BASE_PARAMS, {
          caller: CALLER,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          message: 'The daemon does not host search.',
        },
      });

      // Crucial: inProcessIndexFixture would have resolved cleanly if called.
      expect(queryResponsive).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('wires electronDaemonSearchReads to ElectronDaemonClient with core.search.read grant and typed unreachable failure', async () => {
    const mockGet = jest.fn<
      Promise<{ client: { query: jest.Mock; signal: AbortSignal } }>,
      [unknown, unknown]
    >();
    const mockFilesContext = jest.fn<Promise<{ authorityId: string }>, []>();
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): {
          get: (
            caller: unknown,
            signal: unknown,
          ) => Promise<{
            client: { query: jest.Mock; signal: AbortSignal };
          }>;
        } => ({
          get: (
            caller: unknown,
            signal: unknown,
          ): Promise<{
            client: { query: jest.Mock; signal: AbortSignal };
          }> => mockGet(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          mockFilesContext(),
      }));
      try {
        const searchRoute = await import('../daemon-search-route');
        const { createCoreSearchAdapter } =
          await import('../core-search-adapter');
        const { index, queryResponsive } = inProcessIndexFixture();

        const clientQuery = jest.fn().mockResolvedValue(DAEMON_RESULT);
        const sessionController = new AbortController();
        mockFilesContext.mockResolvedValue({
          authorityId: 'daemon-authority-1',
        });
        mockGet.mockResolvedValue({
          client: { query: clientQuery, signal: sessionController.signal },
        });

        const routed = searchRoute.routeCoreSearchQueries(
          createCoreSearchAdapter(index),
          { route: () => 'daemon' },
        );
        const signal = new AbortController().signal;
        const deadlineAt = new Date(Date.now() + 30_000).toISOString();
        const handlerContext: DelegationControlCoreRuntime.CanopyHandlerContext =
          {
            requestId: 'req-search-1',
            caller: CALLER,
            metadata: { deadlineAt },
            signal,
          };

        await expect(
          routed.queries['core.search.query'](BASE_PARAMS, handlerContext),
        ).resolves.toEqual(DAEMON_RESULT);

        expect(mockGet).toHaveBeenCalledWith(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:search-reads',
            authorityId: 'daemon-authority-1',
            interfaceKind: 'desktop',
            grants: [CORE_SEARCH_GRANTS.read],
          },
          expect.any(AbortSignal),
        );
        expect(clientQuery).toHaveBeenCalledWith(
          'core.search.query',
          {
            ...BASE_PARAMS,
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          },
          { signal, metadata: { deadlineAt } },
        );
        expect(queryResponsive).not.toHaveBeenCalled();

        // Unreachable host -> typed unavailable CanopyOperationError, no fallback
        mockFilesContext.mockRejectedValueOnce(new Error('host down'));
        await expect(
          routed.queries['core.search.query'](BASE_PARAMS, handlerContext),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });

        // Session drops mid-query with untyped error -> typed unavailable, no fallback
        clientQuery.mockImplementationOnce(() => {
          sessionController.abort();
          return Promise.reject(new Error('socket closed'));
        });
        await expect(
          routed.queries['core.search.query'](BASE_PARAMS, handlerContext),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(queryResponsive).not.toHaveBeenCalled();
      } finally {
        jest.dontMock('../electron-daemon-access');
      }
    });
  });
  /**
   * CAN-9907 L0-1: main's star forwards to the daemon on every platform and
   * never runs `gh` itself. The daemon's typed CLI refusals come back as the
   * same outcomes; anything else, a daemon that stars another repository, an
   * unreachable host, or a caller cancel during setup answers `failed`.
   */
  describe('source repository star route (CAN-9907 L0-1)', () => {
    type StarRoute = typeof StarRouteModule;
    const mockStarGet = jest.fn<
      Promise<{ client: unknown }>,
      [unknown, unknown]
    >();
    const mockStarFilesContext = jest.fn<Promise<unknown>, []>();
    const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
    let star: StarRoute;
    let ClientError: typeof ArchiveListCoreClient.CanopyClientError;
    const TARGET = { owner: 'acme', repo: 'widget' };
    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonConnections: (): unknown => ({
            get: (caller: unknown, signal: unknown) =>
              mockStarGet(caller, signal),
          }),
          getElectronDaemonFilesContext: (): Promise<unknown> =>
            mockStarFilesContext(),
        }));
        ({ CanopyClientError: ClientError } =
          await import('@canopy/core-client'));
        star = await import('../daemon-source-repository-star-route');
      });
    });
    afterAll(() => {
      jest.dontMock('../electron-daemon-access');
    });
    beforeEach(() => {
      instruction.mockReset();
      mockStarFilesContext
        .mockReset()
        .mockResolvedValue({ authorityId: 'local' });
      mockStarGet.mockReset().mockResolvedValue({ client: { instruction } });
    });
    const run = (
      signal = new AbortController().signal,
    ): Promise<GitHubCliStarOutcome> =>
      star.starSourceRepositoryOnDaemon(TARGET, { signal });
    const refusal = (
      code: `core.${string}.${string}`,
    ): ArchiveListCoreClient.CanopyClientError =>
      new ClientError({
        kind: 'failed_precondition',
        code,
        message: 'refused',
        retry: { kind: 'never' },
      });

    it('is selected on every platform and sends only the star grant', async () => {
      expect(star.DAEMON_SOURCE_REPOSITORY_STAR_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      instruction.mockResolvedValueOnce({ repository: TARGET });
      await expect(run()).resolves.toEqual({ kind: 'starred' });
      expect(mockStarGet).toHaveBeenCalledWith(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:source-repository-star',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: ['core.integration.star'],
        },
        expect.any(AbortSignal),
      );
      const [name, params, options] = instruction.mock.calls[0];
      expect([name, params]).toEqual([
        'core.integration.sourceRepository.star',
        {},
      ]);
      expect((options as { signal?: unknown }).signal).toBeInstanceOf(
        AbortSignal,
      );
    });

    it('maps daemon refusals and fails closed on everything else', async () => {
      instruction.mockRejectedValueOnce(
        refusal('core.integration.githubCli.notInstalled'),
      );
      await expect(run()).resolves.toEqual({ kind: 'not-installed' });
      instruction.mockRejectedValueOnce(
        refusal('core.integration.notAuthenticated'),
      );
      await expect(run()).resolves.toEqual({ kind: 'not-authenticated' });
      instruction.mockRejectedValueOnce(
        refusal('core.integration.sourceRepository.star.failed'),
      );
      await expect(run()).resolves.toMatchObject({ kind: 'failed' });
      // The daemon starred its own, different build repository.
      instruction.mockResolvedValueOnce({
        repository: { owner: 'acme', repo: 'other' },
      });
      await expect(run()).resolves.toMatchObject({ kind: 'failed' });
      // No daemon host: no fallback, nothing sent.
      mockStarFilesContext.mockRejectedValueOnce(new Error('host down'));
      instruction.mockClear();
      await expect(run()).resolves.toMatchObject({ kind: 'failed' });
      expect(instruction).not.toHaveBeenCalled();
    });

    it('answers at once when the caller cancels during connection setup', async () => {
      let acquiring: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        acquiring = resolve;
      });
      mockStarGet.mockImplementationOnce(() => {
        acquiring();
        return new Promise(() => undefined);
      });
      const controller = new AbortController();
      const pending = run(controller.signal);
      await started;
      controller.abort(new Error('cancelled'));
      await expect(pending).resolves.toMatchObject({ kind: 'failed' });
      expect(instruction).not.toHaveBeenCalled();
    });

    it('answers failed when the daemon never replies within the deadline', async () => {
      jest.useFakeTimers();
      try {
        let sent: () => void = () => undefined;
        const requested = new Promise<void>((resolve) => {
          sent = resolve;
        });
        instruction.mockImplementationOnce(() => {
          sent();
          return new Promise(() => undefined);
        });
        const pending = run();
        await requested;
        await jest.advanceTimersByTimeAsync(star.STAR_REPLY_DEADLINE_MS);
        await expect(pending).resolves.toMatchObject({ kind: 'failed' });
      } finally {
        jest.useRealTimers();
      }
    });

    it('starts nothing for an already cancelled call', async () => {
      const controller = new AbortController();
      controller.abort(new Error('cancelled'));
      mockStarFilesContext.mockClear();
      await expect(run(controller.signal)).resolves.toMatchObject({
        kind: 'failed',
      });
      expect(mockStarFilesContext).not.toHaveBeenCalled();
      expect(mockStarGet).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
    });
  });

  /**
   * CAN-9912 L6: settings:github-cli-status reads core-daemon's
   * core.integration.githubCli.status.read on main's peer session, on every
   * platform, with no in-process fallback. The legacy response it maps back
   * to equals the old in-process mapping for every observation, except the
   * raw token source, which never crosses.
   */
  describe('GitHub CLI status route (CAN-9912 L6)', () => {
    type CliStatusRoute = typeof CliStatusRouteModule;
    const mockCliGet = jest.fn<
      Promise<{ client: unknown }>,
      [unknown, unknown]
    >();
    const mockCliFilesContext = jest.fn<Promise<unknown>, []>();
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
    const has = jest.fn<boolean, [string, string]>();
    let route: CliStatusRoute;
    let legacyGitHubCliStatus: (typeof GitHubAuthModule)['legacyGitHubCliStatus'];
    let projectStatus: (
      observation: GitHubCliObservation,
    ) => Promise<CoreIntegrationGitHubCliStatusReadResult>;
    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonConnections: (): unknown => ({
            get: (caller: unknown, signal: unknown) =>
              mockCliGet(caller, signal),
          }),
          getElectronDaemonFilesContext: (): Promise<unknown> =>
            mockCliFilesContext(),
        }));
        route = await import('../daemon-github-cli-status-route');
        ({ legacyGitHubCliStatus } = await import('../../lib/github-auth'));
        const { projectGitHubCliStatus } =
          await import('@canopy/core-runtime/node/github');
        projectStatus = (
          observation: GitHubCliObservation,
        ): Promise<CoreIntegrationGitHubCliStatusReadResult> =>
          Promise.resolve(projectGitHubCliStatus(observation));
      });
    });
    afterAll(() => {
      jest.dontMock('../electron-daemon-access');
    });
    beforeEach(() => {
      query.mockReset();
      has.mockReset().mockReturnValue(true);
      mockCliFilesContext
        .mockReset()
        .mockResolvedValue({ authorityId: 'local' });
      mockCliGet
        .mockReset()
        .mockResolvedValue({ client: { query, manifest: { has } } });
    });
    const connected = (): CliStatusRoute['readGitHubCliStatusInDaemon'] =>
      route.readGitHubCliStatusInDaemon;

    it('composes the real desktop owners without installing the daemon-only status query', async () => {
      const { DESKTOP_QUERY_DEFINITIONS } =
        await import('../desktop-query-definitions');
      const dispatcher = createDesktopRuntime();
      try {
        expect(Object.keys(DESKTOP_QUERY_DEFINITIONS)).not.toContain(
          'core.integration.githubCli.status.read',
        );
      } finally {
        await dispatcher.shutdown();
      }
    });

    it('is selected on every platform and sends only its own grant', async () => {
      expect(route.DAEMON_GITHUB_CLI_STATUS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const answer = {
        state: 'disconnected',
        githubCli: {
          login: null,
          tokenSourceKind: null,
          environmentVariable: null,
          hasCredentialStoreLogin: false,
          unavailableReason: null,
        },
      };
      query.mockResolvedValueOnce(answer);
      await expect(
        connected()({
          platform: () => 'win32',
          isLatched: () => false,
          environment: () => ({}),
        }),
      ).resolves.toEqual(answer);
      expect(mockCliGet).toHaveBeenCalledWith(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:github-cli-status',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: ['core.integration.githubCli.status.read'],
        },
        expect.any(AbortSignal),
      );
      const [name, params] = query.mock.calls[0];
      expect([name, params]).toEqual([
        'core.integration.githubCli.status.read',
        {},
      ]);
    });

    it("hands main's own github.com token variables to the daemon, per call", async () => {
      expect(
        route.githubCliEnvironmentTokens({
          GH_TOKEN: 'gh-a',
          GITHUB_TOKEN: 'gh-b',
          GH_ENTERPRISE_TOKEN: 'enterprise',
          GH_CONFIG_DIR: '/x',
        }),
      ).toEqual({ GH_TOKEN: 'gh-a', GITHUB_TOKEN: 'gh-b' });
      expect(
        route.githubCliEnvironmentTokens({
          GH_TOKEN: '',
          GITHUB_TOKEN: 'x'.repeat(16_385),
        }),
      ).toBeUndefined();
      query.mockResolvedValueOnce({});
      await connected()({
        platform: () => 'linux',
        isLatched: () => false,
        environment: () => ({ GITHUB_TOKEN: 'gh-b', HOME: '/home/u' }),
      });
      expect(query.mock.calls[0][1]).toEqual({
        environmentTokens: { GITHUB_TOKEN: 'gh-b' },
      });
    });

    // Audit #434: main's own gh profile, for this status read only.
    it("hands main's absolute GH_CONFIG_DIR to the daemon, and nothing else", async () => {
      const absolute =
        process.platform === 'win32' ? 'C:\\Users\\u\\gh' : '/home/u/gh';
      expect(
        route.githubCliStatusHandoff({ GH_CONFIG_DIR: absolute, HOME: '/h' }),
      ).toEqual({ configDirectory: absolute });
      for (const GH_CONFIG_DIR of ['', 'relative/gh', `/${'a'.repeat(4096)}`])
        expect(route.githubCliStatusHandoff({ GH_CONFIG_DIR })).toEqual({});
      query.mockResolvedValueOnce({});
      await connected()({
        platform: () => 'linux',
        isLatched: () => false,
        environment: () => ({ GH_CONFIG_DIR: absolute, GH_TOKEN: 'gh-a' }),
      });
      expect(query.mock.calls[0][1]).toEqual({
        environmentTokens: { GH_TOKEN: 'gh-a' },
        configDirectory: absolute,
      });
    });

    it('fails closed as unavailable and never reads in process', async () => {
      const base = {
        platform: (): 'linux' => 'linux',
        isLatched: (): boolean => false,
        environment: (): Record<string, string> => ({}),
      };
      await expect(
        connected()({ ...base, isLatched: () => true }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        connected()({ ...base, platform: () => null }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      mockCliFilesContext.mockRejectedValueOnce(new Error('host down'));
      await expect(connected()(base)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      has.mockReturnValueOnce(false);
      await expect(connected()(base)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(query).not.toHaveBeenCalled();
      // The daemon's own failure passes through as it answered.
      const own = new Error('daemon refused');
      query.mockRejectedValueOnce(own);
      await expect(connected()(base)).rejects.toBe(own);
    });

    it('stops waiting at the deadline or on the caller cancel', async () => {
      jest.useFakeTimers();
      try {
        query.mockImplementation(() => new Promise(() => undefined));
        const base = {
          platform: (): 'darwin' => 'darwin',
          isLatched: (): boolean => false,
        };
        const pending = connected()(base);
        const settled = expect(pending).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await jest.advanceTimersByTimeAsync(
          route.GITHUB_CLI_STATUS_REPLY_DEADLINE_MS,
        );
        await settled;
        const controller = new AbortController();
        const cancelled = connected()(base, controller.signal);
        controller.abort(new Error('cancelled'));
        await expect(cancelled).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('maps back to the old in-process response for every observation', async () => {
      const entry = (
        active: boolean,
        login: string,
        tokenSource: string,
      ): { active: boolean; login: string; tokenSource: string } => ({
        active,
        login,
        tokenSource,
      });
      const observations: GitHubCliObservation[] = [
        { kind: 'not-installed' },
        { kind: 'unparseable-output' },
        { kind: 'failed' },
        { kind: 'hosts', entries: [] },
        { kind: 'hosts', entries: [entry(false, 'octo', 'keyring')] },
        { kind: 'hosts', entries: [entry(false, 'env', 'GH_TOKEN')] },
        {
          kind: 'hosts',
          entries: [
            entry(true, 'env-user', 'GITHUB_TOKEN'),
            entry(false, 'octo', 'keyring'),
          ],
        },
        { kind: 'hosts', entries: [entry(true, 'env-only', 'GH_TOKEN')] },
        { kind: 'hosts', entries: [entry(true, 'octo', 'keyring')] },
        { kind: 'hosts', entries: [entry(true, '', 'keyring')] },
      ];
      for (const observation of observations) {
        const legacy = legacyGitHubCliStatus(observation);
        const mapped = route.legacyGitHubCliStatusFromDaemon(
          await projectStatus(observation),
        );
        expect({ observation, mapped }).toEqual({
          observation,
          mapped: legacy,
        });
      }
      // A config file path never crosses: the kind stands in for it.
      const path = '/home/u/.config/gh/hosts.yml';
      const fileObservation: GitHubCliObservation = {
        kind: 'hosts',
        entries: [entry(true, 'octo', path)],
      };
      const mapped = route.legacyGitHubCliStatusFromDaemon(
        await projectStatus(fileObservation),
      );
      expect(mapped).toEqual({
        ...legacyGitHubCliStatus(fileObservation),
        tokenSource: 'config-file',
      });
      expect(JSON.stringify(mapped)).not.toContain('/home/u');
    });
  });

  /**
   * CAN-9905: main's Linear API token validation forwards to the daemon on
   * every platform (darwin, linux, win32) with only core.integration.write and
   * no in-process fallback. Empty/oversized tokens short-circuit locally;
   * outages, cancellations, and timeouts fail closed as unreachable.
   */
  describe('linear token validate route (CAN-9905)', () => {
    const mockValidateGet = jest.fn<
      Promise<{ client: unknown }>,
      [unknown, unknown]
    >();
    const mockValidateFilesContext = jest.fn<Promise<unknown>, []>();
    const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
    let adapter: typeof CoreIntegrationAdapterModule;
    let dispatchLinear: typeof LinearIntegrationDispatchModule;
    let createDispatcher: typeof DelegationControlCoreRuntime.createCanopyDispatcher;
    let CORE_INSTRUCTIONS: typeof ProtocolCanopyCoreModule.CORE_INTEGRATION_INSTRUCTIONS;

    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonConnections: (): unknown => ({
            get: (caller: unknown, signal: unknown) =>
              mockValidateGet(caller, signal),
          }),
          getElectronDaemonFilesContext: (): Promise<unknown> =>
            mockValidateFilesContext(),
        }));
        ({ createCanopyDispatcher: createDispatcher } =
          await import('@canopy/core-runtime'));
        ({ CORE_INTEGRATION_INSTRUCTIONS: CORE_INSTRUCTIONS } =
          await import('@canopy/protocol/canopy-core'));
        adapter = await import('../core-integration-adapter');
        dispatchLinear = await import('../linear-integration-dispatch');
      });
    });
    afterAll(() => {
      jest.dontMock('../electron-daemon-access');
    });
    beforeEach(() => {
      instruction.mockReset();
      mockValidateFilesContext
        .mockReset()
        .mockResolvedValue({ authorityId: 'local' });
      mockValidateGet
        .mockReset()
        .mockResolvedValue({ client: { instruction } });
    });

    it('is selected on darwin/linux/win32 and projects daemon verdicts for settings:validate-linear-token', async () => {
      expect(adapter.DAEMON_LINEAR_TOKEN_VALIDATE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const dispatcher = createDispatcher({
        profile: 'core',
        definitions: {
          queries: {},
          instructions: {
            'core.integration.credential.validate':
              CORE_INSTRUCTIONS['core.integration.credential.validate'],
          },
          streams: {},
        },
        handlers: {
          queries: {},
          instructions: {
            'core.integration.credential.validate':
              adapter.createCoreIntegrationAdapter().instructions[
                'core.integration.credential.validate'
              ],
          },
          streams: {},
        },
      });
      const caller = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'renderer:settings',
        authorityId: 'local',
        interfaceKind: 'desktop' as const,
        grants: [],
      };

      instruction.mockResolvedValueOnce({ valid: true, displayName: 'Ada' });
      await expect(
        dispatchLinear.validateLinearTokenForIpc(
          dispatcher,
          caller,
          '  lin_api_test  ',
        ),
      ).resolves.toEqual({
        authenticated: true,
        displayName: 'Ada',
        error: null,
      });
      expect(mockValidateGet).toHaveBeenCalledWith(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:linear-token-validate',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: ['core.integration.write'],
        },
        expect.any(AbortSignal),
      );
      expect(instruction.mock.calls[0]?.slice(0, 2)).toEqual([
        'core.integration.credential.validate',
        { credentialKind: 'linear.apiToken', secret: 'lin_api_test' },
      ]);

      instruction.mockResolvedValueOnce({ valid: true });
      await expect(
        dispatchLinear.validateLinearTokenForIpc(dispatcher, caller, 'lin_ok'),
      ).resolves.toEqual({ authenticated: true, displayName: '', error: null });

      instruction.mockResolvedValueOnce({
        valid: false,
        errorKind: 'unauthorized',
      });
      await expect(
        dispatchLinear.validateLinearTokenForIpc(dispatcher, caller, 'lin_bad'),
      ).resolves.toEqual({
        authenticated: false,
        displayName: null,
        error: adapter.INVALID_LINEAR_TOKEN,
      });

      // Blank and over-cap inputs do not dial the daemon.
      instruction.mockClear();
      await expect(
        dispatchLinear.validateLinearTokenForIpc(dispatcher, caller, '   '),
      ).resolves.toEqual({
        authenticated: false,
        displayName: null,
        error: null,
      });
      await expect(
        dispatchLinear.validateLinearTokenForIpc(
          dispatcher,
          caller,
          'x'.repeat(16385),
        ),
      ).resolves.toEqual({
        authenticated: false,
        displayName: null,
        error: adapter.INVALID_LINEAR_TOKEN,
      });
      expect(instruction).not.toHaveBeenCalled();
    });

    it('fails closed on daemon outage, cancellation, and deadline timeout', async () => {
      mockValidateFilesContext.mockRejectedValueOnce(new Error('host down'));
      await expect(
        adapter.validateLinearTokenOnDaemon('lin_api_1', {
          signal: new AbortController().signal,
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'unreachable' });
      expect(instruction).not.toHaveBeenCalled();

      // Blank direct call never dials daemon.
      mockValidateFilesContext.mockClear();
      await expect(
        adapter.validateLinearTokenOnDaemon('   ', {
          signal: new AbortController().signal,
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'invalid' });
      expect(mockValidateFilesContext).not.toHaveBeenCalled();

      // Cancel during connection setup settles immediately.
      let acquiring: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        acquiring = resolve;
      });
      mockValidateGet.mockImplementationOnce(() => {
        acquiring();
        return new Promise(() => undefined);
      });
      const controller = new AbortController();
      const pending = adapter.validateLinearTokenOnDaemon('lin_api_cancel', {
        signal: controller.signal,
      });
      await started;
      controller.abort(new Error('cancelled'));
      await expect(pending).resolves.toEqual({
        valid: false,
        errorKind: 'unreachable',
      });
      expect(instruction).not.toHaveBeenCalled();

      // Stalled daemon reply settles at LINEAR_TOKEN_VALIDATE_REPLY_DEADLINE_MS.
      jest.useFakeTimers();
      try {
        let sent: () => void = () => undefined;
        const requested = new Promise<void>((resolve) => {
          sent = resolve;
        });
        instruction.mockImplementationOnce(() => {
          sent();
          return new Promise(() => undefined);
        });
        const stalled = adapter.validateLinearTokenOnDaemon('lin_api_stall', {
          signal: new AbortController().signal,
        });
        await requested;
        await jest.advanceTimersByTimeAsync(
          adapter.LINEAR_TOKEN_VALIDATE_REPLY_DEADLINE_MS,
        );
        await expect(stalled).resolves.toEqual({
          valid: false,
          errorKind: 'unreachable',
        });
      } finally {
        jest.useRealTimers();
      }
    });
  });
});

/**
 * CAN-9907 L0: `core.integration.get`, `list`, `resource.list` and
 * `resource.get` run on core-daemon. Main's dispatcher forwards each on its
 * own peer session with its desktop-only peer grant and answers `unavailable`
 * when the daemon cannot, reading nothing in process. A Linear read the
 * daemon answers notAuthenticated while main's file holds a key seeds the
 * daemon's copy once and asks again (never under owned custody). The preview
 * channels map the daemon's typed answers back to the legacy results, with
 * the scope main's own channel reports.
 */
describe('core.integration reads on core-daemon (CAN-9907 L0)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
  const has = jest.fn<boolean, [string, string]>();
  let latched = false;
  let route: typeof IntegrationConnectionsRouteModule;
  let adapter: typeof CoreIntegrationAdapterModule;
  let dispatchLinear: typeof LinearIntegrationDispatchModule;
  let createDispatcher: typeof DelegationControlCoreRuntime.createCanopyDispatcher;
  let OperationError: typeof DelegationControlCoreRuntime.CanopyOperationError;
  let QUERIES: typeof ProtocolCanopyCoreModule.CORE_INTEGRATION_QUERIES;
  let PEER_GRANT: typeof ProtocolCanopyCoreModule.CORE_INTEGRATION_CONNECTIONS_PEER_GRANT;
  const caller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'renderer:settings',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.integration.read' as const],
  };

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (descriptor: unknown, signal: unknown) =>
            mockGet(descriptor, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          mockFilesContext(),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => latched,
        }),
      }));
      ({
        createCanopyDispatcher: createDispatcher,
        CanopyOperationError: OperationError,
      } = await import('@canopy/core-runtime'));
      ({
        CORE_INTEGRATION_QUERIES: QUERIES,
        CORE_INTEGRATION_CONNECTIONS_PEER_GRANT: PEER_GRANT,
      } = await import('@canopy/protocol/canopy-core'));
      route = await import('../daemon-integration-connections-route');
      adapter = await import('../core-integration-adapter');
      dispatchLinear = await import('../linear-integration-dispatch');
    });
  });
  afterAll(() => {
    forgetDoMock('../electron-daemon-access');
    forgetDoMock('../electron-daemon-health');
  });
  beforeEach(() => {
    latched = false;
    query.mockReset();
    has.mockReset().mockReturnValue(true);
    mockFilesContext.mockReset().mockResolvedValue({ authorityId: 'local' });
    mockGet.mockReset().mockResolvedValue({
      client: { query, manifest: { has } },
    });
  });

  /** Main's dispatcher over the adapter's four forwarded reads. */
  const mainDispatcher =
    (): CoreIntegrationAdapterModule.CoreIntegrationDispatcher =>
      createDispatcher({
        profile: 'core',
        definitions: {
          queries: {
            'core.integration.get': QUERIES['core.integration.get'],
            'core.integration.list': QUERIES['core.integration.list'],
            'core.integration.resource.list':
              QUERIES['core.integration.resource.list'],
            'core.integration.resource.get':
              QUERIES['core.integration.resource.get'],
          },
          instructions: {},
          streams: {},
        },
        handlers: {
          queries: adapter.createCoreIntegrationAdapter().queries,
          instructions: {},
          streams: {},
        },
      });

  it('forwards all four reads to core-daemon on every platform with its desktop-only peer grant', async () => {
    expect(route.DAEMON_INTEGRATION_CONNECTIONS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const connection = {
      integrationId: 'github',
      kind: 'github',
      accountLabel: '',
      state: 'connected',
      capabilities: ['pull-requests', 'repositories'],
      githubCredential: { tokenSource: 'pat', storedCredential: 'present' },
      revision: 0,
    };
    query.mockImplementation((name) =>
      Promise.resolve(
        name === 'core.integration.get'
          ? connection
          : name === 'core.integration.list'
            ? { items: [connection], nextCursor: null }
            : name === 'core.integration.resource.list'
              ? { resources: [], nextCursor: null }
              : {
                  integrationId: 'linear',
                  resourceId: 'CAN-1',
                  kind: 'issue',
                  name: 'Title',
                  locator: 'https://linear.app/acme/issue/CAN-1/title',
                  capabilities: [],
                  updatedAt: '2026-12-19T00:00:00.000Z',
                  linearIssue: {
                    description: null,
                    status: null,
                    statusType: null,
                    assignee: null,
                    assigneeAvatarUrl: null,
                    project: null,
                  },
                  credentialScope: 'daemon-scope',
                },
      ),
    );
    const dispatcher = mainDispatcher();
    const scope = { authorityId: 'local-desktop' };
    await expect(
      dispatcher.query(
        'core.integration.get',
        { scope, integrationId: 'github' },
        { caller },
      ),
    ).resolves.toEqual(connection);
    await expect(
      dispatcher.query('core.integration.list', { scope }, { caller }),
    ).resolves.toEqual({ items: [connection], nextCursor: null });
    await dispatcher.query(
      'core.integration.resource.list',
      {
        integrationId: 'github',
        kinds: ['repository'],
        query: null,
        cursor: null,
        limit: 50,
      },
      { caller },
    );
    await dispatcher.query(
      'core.integration.resource.get',
      { integrationId: 'linear', resourceId: 'CAN-1' },
      { caller },
    );
    // The daemon serves its own authority: the forwarded reads carry no scope.
    expect(query.mock.calls.map(([name, params]) => [name, params])).toEqual([
      ['core.integration.get', { integrationId: 'github' }],
      ['core.integration.list', { pageSize: 100 }],
      [
        'core.integration.resource.list',
        {
          integrationId: 'github',
          kinds: ['repository'],
          query: null,
          cursor: null,
          limit: 50,
        },
      ],
      [
        'core.integration.resource.get',
        { integrationId: 'linear', resourceId: 'CAN-1' },
      ],
    ]);
    expect(mockGet).toHaveBeenCalledWith(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:integration-connections',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: [PEER_GRANT],
      },
      expect.any(AbortSignal),
    );
  });

  it('answers unavailable and reads nothing in process when the daemon cannot serve', async () => {
    const dispatcher = mainDispatcher();
    has.mockReturnValue(false);
    await expect(
      dispatcher.query('core.integration.list', {}, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(query).not.toHaveBeenCalled();
    latched = true;
    mockGet.mockClear();
    await expect(
      dispatcher.query(
        'core.integration.get',
        { integrationId: 'linear' },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(mockGet).not.toHaveBeenCalled();
    latched = false;
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      dispatcher.query(
        'core.integration.get',
        { integrationId: 'github-cli' },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses another authority or a target before asking the daemon', async () => {
    const dispatcher = mainDispatcher();
    await expect(
      dispatcher.query(
        'core.integration.list',
        { scope: { authorityId: 'remote' } },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    await expect(
      dispatcher.query(
        'core.integration.get',
        {
          scope: { authorityId: 'local-desktop', targetId: 'worker-2' },
          integrationId: 'github',
        },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('seeds the daemon Linear copy once when it has none and main has a key, never under owned custody', async () => {
    const notAuthenticated = (): Error =>
      new OperationError({
        kind: 'failed_precondition',
        code: 'core.integration.notAuthenticated',
        message: 'No working Linear API token is stored.',
        retry: { kind: 'never' },
      });
    const seedLinear = jest.fn(() => Promise.resolve());
    const linearFileHoldsKey = jest.fn(() => Promise.resolve(true));
    const routeOptions = (
      ownedCustody: boolean,
    ): IntegrationConnectionsRouteModule.IntegrationConnectionsRoute => ({
      // The fake client answers whatever `query` is primed with.
      client: () => Promise.resolve({ query, manifest: { has } } as never),
      isLatched: () => false,
      platform: () => 'linux' as const,
      seedLinear,
      linearFileHoldsKey,
      ownedCustody,
    });
    const teams: ProtocolCanopyCoreModule.CoreIntegrationResourceListParams = {
      integrationId: 'linear',
      kinds: ['team'],
      query: null,
      cursor: null,
      limit: 200,
    };
    query
      .mockRejectedValueOnce(notAuthenticated())
      .mockResolvedValueOnce({ resources: [], nextCursor: null });
    await expect(
      route.listIntegrationResourcesOnDaemon(
        teams,
        undefined,
        routeOptions(false),
      ),
    ).resolves.toEqual({ resources: [], nextCursor: null });
    expect(seedLinear).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);

    // Main's file holds nothing: the daemon's answer stands.
    linearFileHoldsKey.mockResolvedValueOnce(false);
    query.mockReset().mockRejectedValueOnce(notAuthenticated());
    await expect(
      route.getIntegrationResourceOnDaemon(
        { integrationId: 'linear', resourceId: 'CAN-1' },
        undefined,
        routeOptions(false),
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.integration.notAuthenticated' },
    });
    expect(seedLinear).toHaveBeenCalledTimes(1);

    // Owned custody: the vault's answer is final.
    query.mockReset().mockRejectedValueOnce(notAuthenticated());
    await expect(
      route.listIntegrationResourcesOnDaemon(
        teams,
        undefined,
        routeOptions(true),
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.integration.notAuthenticated' },
    });
    // A GitHub read never seeds Linear.
    query.mockReset().mockRejectedValueOnce(notAuthenticated());
    await expect(
      route.listIntegrationResourcesOnDaemon(
        { ...teams, integrationId: 'github', kinds: ['repository'] },
        undefined,
        routeOptions(false),
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.integration.notAuthenticated' },
    });
    expect(seedLinear).toHaveBeenCalledTimes(1);
  });

  it('reference-preview:linear-scope routes to core-daemon on darwin/linux/win32, seeds once on credentialStale, never under owned custody, and fails closed as null (CAN-9912 L6)', async () => {
    const stale = (): Error =>
      new OperationError({
        kind: 'failed_precondition',
        code: 'core.integration.linear.credentialStale',
        message: 'The stored Linear API token must be seeded.',
        retry: { kind: 'same_request' },
      });
    const seedLinear = jest.fn(() => Promise.resolve());
    const routeOptions = (
      platform: 'darwin' | 'linux' | 'win32',
      ownedCustody: boolean,
    ): IntegrationConnectionsRouteModule.IntegrationConnectionsRoute => ({
      client: () => Promise.resolve({ query, manifest: { has } } as never),
      isLatched: () => latched,
      platform: () => platform,
      seedLinear,
      ownedCustody,
    });

    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      query.mockResolvedValueOnce({ scope: `scope-${platform}` });
      await expect(
        route.readLinearPreviewScopeOnDaemon(
          undefined,
          routeOptions(platform, false),
        ),
      ).resolves.toEqual({ scope: `scope-${platform}` });
    }
    expect(query).toHaveBeenLastCalledWith(
      'core.integration.linear.preview.scope',
      {},
      expect.anything(),
    );
    expect(seedLinear).not.toHaveBeenCalled();

    // Mirror custody: credentialStale triggers one seed and retry.
    query
      .mockRejectedValueOnce(stale())
      .mockResolvedValueOnce({ scope: 'seeded-scope' });
    await expect(
      route.readLinearPreviewScopeOnDaemon(
        undefined,
        routeOptions('win32', false),
      ),
    ).resolves.toEqual({ scope: 'seeded-scope' });
    expect(seedLinear).toHaveBeenCalledTimes(1);

    // Owned custody: never seeds, fails closed as { scope: null }.
    query.mockRejectedValueOnce(stale());
    await expect(
      route.readLinearPreviewScopeOnDaemon(
        undefined,
        routeOptions('linux', true),
      ),
    ).resolves.toEqual({ scope: null });
    expect(seedLinear).toHaveBeenCalledTimes(1);

    // Latched, unadvertising or unreachable daemon fails closed as { scope: null }.
    latched = true;
    await expect(
      route.readLinearPreviewScopeOnDaemon(
        undefined,
        routeOptions('darwin', false),
      ),
    ).resolves.toEqual({ scope: null });
    latched = false;
    has.mockReturnValueOnce(false);
    await expect(
      route.readLinearPreviewScopeOnDaemon(
        undefined,
        routeOptions('darwin', false),
      ),
    ).resolves.toEqual({ scope: null });
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(route.readLinearPreviewScopeOnDaemon()).resolves.toEqual({
      scope: null,
    });
  });

  it('reference-preview:linear-issue maps the daemon core.integration.resource.get answers to the legacy results with daemon scope', async () => {
    const dispatcher = mainDispatcher();
    query.mockResolvedValueOnce({
      integrationId: 'linear',
      resourceId: 'CAN-7',
      kind: 'issue',
      name: 'Fix the thing',
      locator: 'https://linear.app/acme/issue/CAN-7/fix-the-thing',
      capabilities: [],
      updatedAt: '2026-12-18T10:00:00.000Z',
      linearIssue: {
        description: 'Short',
        status: 'In Progress',
        statusType: 'started',
        assignee: 'Ada',
        assigneeAvatarUrl: null,
        project: 'Core',
      },
      credentialScope: 'daemon-scope',
    });
    await expect(
      dispatchLinear.readLinearIssueForIpc(dispatcher, caller, {
        identifier: 'CAN-7',
        workspaceSlug: 'acme',
      }),
    ).resolves.toEqual({
      status: 'ok',
      scope: 'daemon-scope',
      preview: {
        identifier: 'CAN-7',
        title: 'Fix the thing',
        url: 'https://linear.app/acme/issue/CAN-7/fix-the-thing',
        description: 'Short',
        status: 'In Progress',
        statusType: 'started',
        assignee: 'Ada',
        assigneeAvatarUrl: null,
        project: 'Core',
        updatedAt: '2026-12-18T10:00:00.000Z',
      },
    });
    expect(query).toHaveBeenLastCalledWith(
      'core.integration.resource.get',
      { integrationId: 'linear', resourceId: 'CAN-7', workspaceSlug: 'acme' },
      expect.anything(),
    );

    const failing = (payload: object): Promise<never> =>
      Promise.reject(new OperationError(payload as never));
    query
      .mockImplementationOnce(() =>
        failing({
          kind: 'not_found',
          code: 'core.integration.resource.notFound',
          message: 'The Linear credential reaches no such issue.',
          retry: { kind: 'never' },
        }),
      )
      .mockResolvedValueOnce({ scope: 'daemon-scope' });
    await expect(
      dispatchLinear.readLinearIssueForIpc(dispatcher, caller, {
        identifier: 'CAN-8',
      }),
    ).resolves.toEqual({ status: 'unavailable', scope: 'daemon-scope' });
    query.mockImplementationOnce(() =>
      failing({
        kind: 'resource_exhausted',
        message: 'Linear is rate limiting requests.',
        retry: { kind: 'same_request', delayMs: 3_000 },
      }),
    );
    await expect(
      dispatchLinear.readLinearIssueForIpc(dispatcher, caller, {
        identifier: 'CAN-9',
      }),
    ).resolves.toEqual({ status: 'rate-limited', retryAfterMs: 3_000 });
    // A rejected credential answers disconnected; the daemon already holds the
    // scope back on its shared preview reader.
    query.mockImplementation(() =>
      failing({
        kind: 'failed_precondition',
        code: 'core.integration.notAuthenticated',
        message: 'No working Linear API token is stored.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      dispatchLinear.readLinearIssueForIpc(dispatcher, caller, {
        identifier: 'CAN-10',
      }),
    ).resolves.toEqual({ status: 'disconnected' });
    // An unreachable daemon fails closed with no in-process reader fallback.
    has.mockReturnValue(false);
    query.mockReset();
    await expect(
      dispatchLinear.readLinearIssueForIpc(dispatcher, caller, {
        identifier: 'CAN-11',
      }),
    ).resolves.toEqual({ status: 'failed' });
    await expect(
      dispatchLinear.readLinearTeamKeysForIpc(dispatcher, caller),
    ).resolves.toEqual({ status: 'disconnected' });
    expect(query).not.toHaveBeenCalled();
  });

  it('reference-preview:linear-teams collects every core.integration.resource.list page from the daemon into one legacy catalog', async () => {
    const dispatcher = mainDispatcher();
    const team = (
      key: string,
    ): ProtocolCanopyCoreModule.CoreIntegrationResourceListResult['resources'][number] => ({
      integrationId: 'linear',
      resourceId: key,
      kind: 'team',
      name: key,
      locator: '',
      capabilities: [],
      updatedAt: '2026-12-19T09:00:00.000Z',
    });
    query
      .mockResolvedValueOnce({
        resources: [team('ABC'), team('CAN')],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({ resources: [team('ZED')], nextCursor: null })
      .mockResolvedValueOnce({ scope: 'daemon-scope' });
    await expect(
      dispatchLinear.readLinearTeamKeysForIpc(dispatcher, caller),
    ).resolves.toEqual({
      status: 'ok',
      scope: 'daemon-scope',
      keys: ['ABC', 'CAN', 'ZED'],
      fetchedAt: Date.parse('2026-12-19T09:00:00.000Z'),
    });
    expect(query.mock.calls.map(([name, params]) => [name, params])).toEqual([
      [
        'core.integration.resource.list',
        {
          integrationId: 'linear',
          kinds: ['team'],
          query: null,
          cursor: null,
          limit: 200,
        },
      ],
      [
        'core.integration.resource.list',
        {
          integrationId: 'linear',
          kinds: ['team'],
          query: null,
          cursor: 'page-2',
          limit: 200,
        },
      ],
      ['core.integration.linear.preview.scope', {}],
    ]);
    query
      .mockImplementationOnce(() =>
        Promise.reject(
          new OperationError({
            kind: 'resource_exhausted',
            message: 'Linear is rate limiting requests.',
            retry: { kind: 'same_request', delayMs: 60_000 },
          }),
        ),
      )
      .mockResolvedValueOnce({ scope: 'daemon-scope' });
    await expect(
      dispatchLinear.readLinearTeamKeysForIpc(dispatcher, caller),
    ).resolves.toEqual({
      status: 'rate-limited',
      scope: 'daemon-scope',
      retryAfterMs: 60_000,
    });
    query
      .mockResolvedValueOnce({ resources: [], nextCursor: null })
      .mockResolvedValueOnce({ scope: null });
    await expect(
      dispatchLinear.readLinearTeamKeysForIpc(dispatcher, caller),
    ).resolves.toEqual({ status: 'disconnected' });
  });
});

const emptyClaudeModsModule = (): object => ({});

/**
 * Unmocks a path given to `jest.doMock`. Jest (jest-runtime 30) keeps a
 * path's factory until the path is mocked again, and a factory made beside an
 * isolated load pins that module graph; swapping in one that holds nothing
 * lets it go.
 */
function forgetDoMock(modulePath: string): void {
  jest.doMock(modulePath, emptyClaudeModsModule);
  jest.dontMock(modulePath);
}

describe('Claude Mods daemon route (CAN-9911)', () => {
  // Share one isolated module load across the route, preferences client,
  // foreign-commit effects, and outbox tests while pinning the immutable
  // runtime/protocol/shared packages, so this block never multiplies module
  // registries in the Jest worker heap.
  let loadedRoute: typeof DaemonClaudeModsRoute;
  let createDaemonPreferencesClient: typeof PreferencesDaemonClientModule.createDaemonPreferencesClient;
  let applyForeignHostEffects: typeof PreferenceCommitEffectsModule.applyForeignHostEffects;
  let PreferenceOutboxStore: typeof PreferenceOutboxModule.PreferenceOutboxStore;
  let createPreferenceOutboxPort: typeof PreferenceOutboxModule.createPreferenceOutboxPort;
  let DEFAULT_PREFERENCES: typeof PreferencesDefaultsModule.DEFAULT_PREFERENCES;
  let CanopyClientError: typeof ArchiveListCoreClient.CanopyClientError;
  let currentClaudeModConsentEpoch: typeof ClaudeModConsentEpochModule.currentClaudeModConsentEpoch;

  let mockPlatform: 'darwin' | 'linux' | 'win32' = 'win32';
  let mockLatched = false;
  let mockFlagEnabled = true;
  let mockDataDir = '/tmp/claude-mods-data';
  let mockFilesContext: jest.Mock<
    Promise<{ authorityId: string; canonicalDataRoot: string }>,
    []
  > = jest.fn(() =>
    Promise.resolve({
      authorityId: 'local',
      canonicalDataRoot: '/tmp/claude-mods-data',
    }),
  );
  let mockGet: jest.Mock = jest.fn();
  let mockNoteFallback: jest.Mock = jest.fn();
  let mockSetConsumerEnabled: jest.Mock = jest.fn();
  let mockReload: jest.Mock = jest.fn(() => Promise.resolve());
  let mockSyncPreferences: jest.Mock = jest.fn(() => Promise.resolve());
  let mockBumpConsentEpoch: jest.Mock = jest.fn();
  let mockResolveConfigDir: jest.Mock<string, []> = jest.fn(
    () => '/mock/claude-config',
  );
  let callOrder: string[] = [];

  const pinnedModules = [
    '@canopy/core-runtime',
    '@canopy/core-runtime/runtime/errors',
    '@canopy/core-runtime/node/preferences',
    '@canopy/core-runtime/storage',
    '@canopy/core-client',
    '@canopy/core-client/outcome',
    '@canopy/protocol/plans',
    '@canopy/protocol/preferences',
    '@canopy/protocol/telemetry',
    '@canopy/protocol/feature-flags',
    '@canopy/desktop-shared/node/preferences/defaults',
    '@canopy/desktop-shared/types',
    '@canopy/desktop-shared/node/lib/detached-work',
    '@canopy/execution-engine/node/lib/atomic-file',
    '@canopy/execution-engine/node/lib/damaged-copies',
  ];
  const testDoubleModules = [
    '@canopy/core-platform',
    '../electron-daemon-access',
    '../electron-daemon-health',
    '../../feature-flags',
    '../../lib/paths',
    '../../lib/claude-mod-admission-service',
    '../../lib/preferences-store',
    '@canopy/desktop-shared/node/claude/claude-mod-consent-epoch',
    '@canopy/desktop-shared/node/claude/claude-mod-admission-launch',
    '../../lib/resolve-worktree',
  ];

  beforeAll(async () => {
    const pinned = new Map<string, object>();
    for (const mod of pinnedModules) {
      pinned.set(mod, jest.requireActual<object>(mod));
    }
    const realConsentEpoch = jest.requireActual<
      typeof ClaudeModConsentEpochModule
    >('@canopy/desktop-shared/node/claude/claude-mod-consent-epoch');

    for (const [mod, actual] of pinned) {
      jest.doMock(mod, () => actual);
    }
    jest.doMock('@canopy/core-platform', () => ({
      hostPlatformOperatingSystem: (): 'darwin' | 'linux' | 'win32' =>
        mockPlatform,
    }));
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): {
        get: (...args: unknown[]) => unknown;
      } => ({
        get: (...args: unknown[]): unknown => mockGet(...args),
      }),
      getElectronDaemonFilesContext: (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> => mockFilesContext(),
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): {
        isLatched: () => boolean;
        noteFallback: (...args: unknown[]) => unknown;
        setConsumerEnabled: (...args: unknown[]) => unknown;
      } => ({
        isLatched: (): boolean => mockLatched,
        noteFallback: (...args: unknown[]): unknown =>
          mockNoteFallback(...args),
        setConsumerEnabled: (...args: unknown[]): unknown =>
          mockSetConsumerEnabled(...args),
      }),
    }));
    jest.doMock('../../feature-flags', () => ({
      getFeatureFlagService: (): { isEnabled: () => boolean } => ({
        isEnabled: (): boolean => mockFlagEnabled,
      }),
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: (): string => mockDataDir,
      isSameDataRoot: (a: string, b: string): Promise<boolean> =>
        Promise.resolve(a === b),
    }));
    jest.doMock('../../lib/claude-mod-admission-service', () => ({
      reloadClaudeChatsForModChange: (...args: unknown[]): unknown =>
        mockReload(...args),
    }));
    jest.doMock('../../lib/preferences-store', () => ({
      syncPreferencesFromAuthority: (...args: unknown[]): unknown =>
        mockSyncPreferences(...args),
    }));
    jest.doMock(
      '@canopy/desktop-shared/node/claude/claude-mod-consent-epoch',
      () => ({
        currentClaudeModConsentEpoch: (): number =>
          realConsentEpoch.currentClaudeModConsentEpoch(),
        bumpClaudeModConsentEpoch: (): void => {
          realConsentEpoch.bumpClaudeModConsentEpoch();
          mockBumpConsentEpoch();
        },
      }),
    );
    jest.doMock(
      '@canopy/desktop-shared/node/claude/claude-mod-admission-launch',
      () => ({
        resolveClaudeModConfigDirectory: (): string => mockResolveConfigDir(),
      }),
    );
    jest.doMock('../../lib/resolve-worktree', () => ({
      resolveRegisteredChatWorktree: (
        projectId: string,
        worktreeId: string,
      ): { projectId: string; worktreeId: string } => ({
        projectId,
        worktreeId,
      }),
      resolveWorktreeCwd: (): string => '/mock/worktree',
    }));

    await jest.isolateModulesAsync(async () => {
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ DEFAULT_PREFERENCES } =
        await import('@canopy/desktop-shared/node/preferences/defaults'));
      ({ currentClaudeModConsentEpoch } =
        await import('@canopy/desktop-shared/node/claude/claude-mod-consent-epoch'));
      loadedRoute = await import('../../lib/daemon-claude-mods-route');
      ({ createDaemonPreferencesClient } =
        await import('../preferences-daemon-client'));
      ({ applyForeignHostEffects } =
        await import('../../lib/preference-commit-effects'));
      ({ PreferenceOutboxStore, createPreferenceOutboxPort } =
        await import('../../lib/preference-outbox'));
    });
  });

  beforeEach(() => {
    mockPlatform = 'win32';
    mockLatched = false;
    mockFlagEnabled = true;
    mockDataDir = '/tmp/claude-mods-data';
    mockFilesContext = jest.fn(() =>
      Promise.resolve({
        authorityId: 'local',
        canonicalDataRoot: '/tmp/claude-mods-data',
      }),
    );
    mockGet = jest.fn();
    mockNoteFallback = jest.fn();
    mockSetConsumerEnabled = jest.fn();
    callOrder = [];
    mockReload = jest.fn(() => {
      callOrder.push('reload');
      return Promise.resolve();
    });
    mockSyncPreferences = jest.fn(() => {
      callOrder.push('sync-preferences');
      return Promise.resolve();
    });
    mockBumpConsentEpoch = jest.fn();
    mockResolveConfigDir = jest.fn(() => '/mock/claude-config');
  });

  afterEach(() => {
    loadedRoute?.resetDaemonClaudeModsSessionForTests();
  });

  afterAll(() => {
    for (const mod of [...pinnedModules, ...testDoubleModules]) {
      forgetDoMock(mod);
    }
  });

  it('selects darwin, linux, and win32 and routes claude-mods:get (claudeModsGet) with SHA-256 config dir hash only', async () => {
    const route = loadedRoute;
    expect(route.DAEMON_CLAUDE_MODS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const query = jest.fn<Promise<unknown>, [string, Record<string, unknown>]>(
      () =>
        Promise.resolve({
          enabled: true,
          modsDisabled: false,
          authorityUnreadable: false,
          plugin: {
            pluginId: 'demo@mp',
            status: 'not-allowed',
            contentDigest: `sha256:${'a'.repeat(64)}`,
          },
        }),
    );
    mockGet.mockResolvedValue({
      client: {
        query,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      },
    });
    const state = await route.getClaudeModsInDaemon({ pluginId: 'demo@mp' });
    expect(state.plugin?.status).toBe('not-allowed');
    expect(query).toHaveBeenCalledTimes(1);
    const [op, params] = query.mock.calls[0];
    expect(op).toBe('core.catalog.claudeMods.get');
    expect(params.admissionEnabled).toBe(true);
    expect(params.pluginId).toBe('demo@mp');
    expect(params.claudeConfigDirHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(params)).not.toContain('/mock/claude-config');
  });

  it('routes claude-mods:update (claudeModsUpdate) via core.catalog.claudeMods.update, reloads Claude chats on commit, and bumps consent epoch on session-mod disallow and kill switch', async () => {
    const route = loadedRoute;
    const instruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>]
    >(() =>
      Promise.resolve({
        ok: true,
        state: {
          enabled: true,
          modsDisabled: false,
          authorityUnreadable: false,
        },
      }),
    );
    mockGet.mockResolvedValue({
      client: {
        instruction,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      },
    });

    await expect(
      route.updateClaudeModsInDaemon({
        action: 'allow',
        pluginId: 'demo@mp',
        contentDigest: `sha256:${'b'.repeat(64)}`,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(instruction.mock.calls[0]?.[0]).toBe(
      'core.catalog.claudeMods.update',
    );
    expect(instruction.mock.calls[0]?.[1]?.claudeConfigDirHash).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(callOrder).toEqual(['sync-preferences', 'reload']);
    expect(mockReload).toHaveBeenCalledWith('skipped');
    expect(mockBumpConsentEpoch).not.toHaveBeenCalled();

    callOrder = [];
    await expect(
      route.updateClaudeModsInDaemon({
        action: 'disallow',
        pluginId: 'dev@claude-session',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(instruction.mock.calls[1]?.[1]?.claudeConfigDirHash).toBeUndefined();
    expect(callOrder).toEqual(['sync-preferences', 'reload']);
    expect(mockBumpConsentEpoch).toHaveBeenCalledTimes(1);
    expect(mockReload).toHaveBeenCalledWith('all');

    callOrder = [];
    await expect(
      route.updateClaudeModsInDaemon({
        action: 'set-mods-disabled',
        modsDisabled: true,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(instruction.mock.calls[2]?.[1]?.claudeConfigDirHash).toBeUndefined();
    expect(callOrder).toEqual(['sync-preferences', 'reload']);
    expect(mockBumpConsentEpoch).toHaveBeenCalledTimes(2);
    expect(mockReload).toHaveBeenLastCalledWith('all');
  });

  it('fails closed on flag-off, latched daemon, and reconciles cache and reloads on mid-call connection loss', async () => {
    const route = loadedRoute;
    mockFlagEnabled = false;
    await expect(
      route.updateClaudeModsInDaemon({
        action: 'set-mods-disabled',
        modsDisabled: true,
      }),
    ).resolves.toEqual({ ok: false, code: 'flag-off' });
    expect(mockGet).not.toHaveBeenCalled();

    mockFlagEnabled = true;
    mockLatched = true;
    await expect(route.getClaudeModsInDaemon({})).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    await expect(
      route.updateClaudeModsInDaemon({
        action: 'set-mods-disabled',
        modsDisabled: true,
      }),
    ).resolves.toEqual({ ok: false, code: 'save-failed' });

    mockLatched = false;
    callOrder = [];
    const sessionAbort = new AbortController();
    mockGet.mockResolvedValue({
      client: {
        instruction: jest.fn(() => {
          sessionAbort.abort();
          return Promise.reject(new Error('socket closed'));
        }),
        signal: sessionAbort.signal,
        manifest: { has: () => true },
      },
    });
    await expect(
      route.updateClaudeModsInDaemon({
        action: 'set-mods-disabled',
        modsDisabled: true,
      }),
    ).resolves.toEqual({ ok: false, code: 'save-outcome-unknown' });
    expect(callOrder).toEqual(['sync-preferences', 'reload']);
    expect(mockReload).toHaveBeenCalledWith('all');

    // A lost reply on `allow` refreshes preferences without reloading all chats.
    callOrder = [];
    mockReload.mockClear();
    const allowAbort = new AbortController();
    mockGet.mockResolvedValue({
      client: {
        instruction: jest.fn(() => {
          allowAbort.abort();
          return Promise.reject(new Error('socket closed'));
        }),
        signal: allowAbort.signal,
        manifest: { has: () => true },
      },
    });
    await expect(
      route.updateClaudeModsInDaemon({
        action: 'allow',
        pluginId: 'demo@mp',
        contentDigest: `sha256:${'c'.repeat(64)}`,
      }),
    ).resolves.toEqual({ ok: false, code: 'save-outcome-unknown' });
    expect(callOrder).toEqual(['sync-preferences']);
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('DaemonPreferencesClient.refresh adopts external daemon commits before readAuthority and drops stale snapshots on error', async () => {
    const liveSession = {};
    let currentModsDisabled = false;
    let currentRevision = 'rev-1';
    let failGet = false;
    const client = createDaemonPreferencesClient<{
      claudeModsDisabled: boolean;
    }>({
      route: {
        clientInstanceId: 'electron-main:preferences',
        session: (): object | null => liveSession,
        get: (): Promise<{
          revision: string;
          value: { claudeModsDisabled: boolean };
          stored: { claudeModsDisabled: boolean };
          enforcedPaths: string[];
          loadError: null;
          legacyClientLocal: { kind: 'read'; values: Record<string, never> };
        }> => {
          if (failGet) return Promise.reject(new Error('daemon disconnected'));
          return Promise.resolve({
            revision: currentRevision,
            value: { claudeModsDisabled: currentModsDisabled },
            stored: { claudeModsDisabled: currentModsDisabled },
            enforcedPaths: [],
            loadError: null,
            legacyClientLocal: { kind: 'read', values: {} },
          });
        },
        update: (): Promise<never> => Promise.reject(new Error('unused')),
        ownerUpdate: (): Promise<never> => Promise.reject(new Error('unused')),
        acknowledgeLoadError: (): Promise<void> => Promise.resolve(),
        subscribe: (): (() => void) => () => {},
      },
      codec: {
        defaults: { claudeModsDisabled: false },
        normalize: (raw: unknown): { claudeModsDisabled: boolean } => ({
          claudeModsDisabled:
            typeof raw === 'object' &&
            raw !== null &&
            Reflect.get(raw, 'claudeModsDisabled') === true,
        }),
        project: (stored: {
          claudeModsDisabled: boolean;
        }): { claudeModsDisabled: boolean } => stored,
      },
      paths: {
        document: '/mock/preferences.json',
        lastGood: '/mock/preferences.last-good.json',
      },
      log: { error: (): void => {} },
    });

    const initial = await client.readAuthority();
    expect(initial).toEqual({
      authority: 'ok',
      preferences: { claudeModsDisabled: false },
    });

    // External daemon mutation commits without an event having arrived yet.
    currentModsDisabled = true;
    currentRevision = 'rev-2';
    await client.refresh();
    const synced = await client.readAuthority();
    expect(synced).toEqual({
      authority: 'ok',
      preferences: { claudeModsDisabled: true },
    });

    // If refresh cannot reach the daemon, stale cache is dropped rather than
    // served, while preserving the comparison baseline so delayed commits and
    // reconnect recovery reads still emit foreign-commit reload effects.
    const foreignCommits: Array<{
      readonly changedKeys: ReadonlySet<string>;
      readonly previous: { claudeModsDisabled: boolean };
      readonly next: { claudeModsDisabled: boolean };
    }> = [];
    type CommitEvent = {
      readonly name: 'core.config.committed';
      readonly payload: {
        readonly commit: string;
        readonly previousRevision: string;
        readonly revision: string;
        readonly keys: string[];
      };
    };
    const listeners: Array<(event: CommitEvent) => void> = [];
    const clientWithEvents = createDaemonPreferencesClient<{
      claudeModsDisabled: boolean;
    }>({
      route: {
        clientInstanceId: 'electron-main:preferences',
        session: (): object | null => liveSession,
        get: (): Promise<{
          revision: string;
          value: { claudeModsDisabled: boolean };
          stored: { claudeModsDisabled: boolean };
          enforcedPaths: string[];
          loadError: null;
          legacyClientLocal: { kind: 'read'; values: Record<string, never> };
        }> => {
          if (failGet) return Promise.reject(new Error('daemon disconnected'));
          return Promise.resolve({
            revision: currentRevision,
            value: { claudeModsDisabled: currentModsDisabled },
            stored: { claudeModsDisabled: currentModsDisabled },
            enforcedPaths: [],
            loadError: null,
            legacyClientLocal: { kind: 'read', values: {} },
          });
        },
        update: (): Promise<never> => Promise.reject(new Error('unused')),
        ownerUpdate: (): Promise<never> => Promise.reject(new Error('unused')),
        acknowledgeLoadError: (): Promise<void> => Promise.resolve(),
        subscribe: (cb): (() => void) => {
          listeners.push(cb);
          return (): void => {
            const idx = listeners.indexOf(cb);
            if (idx !== -1) listeners.splice(idx, 1);
          };
        },
      },
      codec: {
        defaults: { claudeModsDisabled: false },
        normalize: (raw: unknown): { claudeModsDisabled: boolean } => ({
          claudeModsDisabled:
            typeof raw === 'object' &&
            raw !== null &&
            Reflect.get(raw, 'claudeModsDisabled') === true,
        }),
        project: (stored: {
          claudeModsDisabled: boolean;
        }): { claudeModsDisabled: boolean } => stored,
      },
      applyForeignCommit: (commit): Promise<void> => {
        foreignCommits.push({
          changedKeys: commit.changedKeys,
          previous: commit.previous,
          next: commit.next,
        });
        return Promise.resolve();
      },
      paths: {
        document: '/mock/preferences.json',
        lastGood: '/mock/preferences.last-good.json',
      },
      log: { error: (): void => {} },
    });

    currentModsDisabled = false;
    currentRevision = 'rev-1';
    failGet = false;
    await expect(clientWithEvents.readAuthority()).resolves.toEqual({
      authority: 'ok',
      preferences: { claudeModsDisabled: false },
    });

    // Failed refresh drops readable snapshot (acknowledged() === null).
    failGet = true;
    await clientWithEvents.refresh();
    expect(clientWithEvents.acknowledged()).toBeNull();
    await expect(clientWithEvents.readAuthority()).resolves.toMatchObject({
      authority: 'unreadable',
    });

    // Delayed daemon commit arrives after reconnect; foreign commit fires even
    // though snapshot was null after the failed refresh.
    failGet = false;
    currentModsDisabled = true;
    currentRevision = 'rev-2';
    listeners[0]?.({
      name: 'core.config.committed',
      payload: {
        commit: 'commit-2',
        previousRevision: 'rev-1',
        revision: 'rev-2',
        keys: ['claudeModsDisabled'],
      },
    });
    await clientWithEvents.readAuthority();
    expect(foreignCommits).toHaveLength(1);
    expect(foreignCommits[0]?.changedKeys.has('claudeModsDisabled')).toBe(true);
    expect(foreignCommits[0]?.previous.claudeModsDisabled).toBe(false);
    expect(foreignCommits[0]?.next.claudeModsDisabled).toBe(true);

    // Same guarantee when recovery happens via readAuthority() without an event.
    failGet = true;
    await clientWithEvents.refresh();
    expect(clientWithEvents.acknowledged()).toBeNull();
    failGet = false;
    currentModsDisabled = false;
    currentRevision = 'rev-3';
    await clientWithEvents.readAuthority();
    expect(foreignCommits).toHaveLength(2);
    expect(foreignCommits[1]?.changedKeys.has('claudeModsDisabled')).toBe(true);
    expect(foreignCommits[1]?.next.claudeModsDisabled).toBe(false);

    clientWithEvents.dispose();
    client.dispose();
  });

  it('DaemonPreferencesClient preserves foreign claudeModAdmissions revocation effects across a concurrent own admission write', async () => {
    type ModAdmission = {
      readonly pluginId: string;
      readonly contentDigest: string;
      readonly admittedAt: string;
    };
    type ModPrefs = {
      readonly claudeModAdmissions: readonly ModAdmission[];
      readonly claudeModsDisabled: boolean;
    };

    const modB: ModAdmission = {
      pluginId: 'revoked-b@mp',
      contentDigest: `sha256:${'b'.repeat(64)}`,
      admittedAt: '2026-12-11T00:00:00.000Z',
    };
    const modA: ModAdmission = {
      pluginId: 'dev-a@claude-session',
      contentDigest: `sha256:${'a'.repeat(64)}`,
      admittedAt: '2026-12-11T00:01:00.000Z',
    };

    const liveSession = {};
    const rev1 = `sha256:${'1'.repeat(64)}`;
    const rev2 = `sha256:${'2'.repeat(64)}`;
    const rev3 = `sha256:${'3'.repeat(64)}`;
    let daemonAdmissions: readonly ModAdmission[] = [modB];
    let daemonRevision = rev1;
    let failGet = false;
    const delivered: Array<{
      readonly changedKeys: ReadonlySet<string>;
      readonly previous: ModPrefs;
      readonly next: ModPrefs;
    }> = [];

    const decodeAdmissions = (raw: unknown): ModAdmission[] =>
      Array.isArray(raw)
        ? raw.filter(
            (entry): entry is ModAdmission =>
              typeof entry === 'object' &&
              entry !== null &&
              typeof Reflect.get(entry, 'pluginId') === 'string' &&
              typeof Reflect.get(entry, 'contentDigest') === 'string' &&
              typeof Reflect.get(entry, 'admittedAt') === 'string',
          )
        : [];

    const applyMockWrite = (
      patch: Record<string, unknown>,
    ): {
      revision: string;
      value: {
        claudeModAdmissions: ModAdmission[];
        claudeModsDisabled: boolean;
      };
      stored: {
        claudeModAdmissions: ModAdmission[];
        claudeModsDisabled: boolean;
      };
      enforcedPaths: string[];
      loadError: null;
      legacyClientLocal: { kind: 'read'; values: Record<string, never> };
    } => {
      const nextAdmissions = Array.isArray(patch.claudeModAdmissions)
        ? decodeAdmissions(patch.claudeModAdmissions)
        : [...daemonAdmissions];
      daemonAdmissions = nextAdmissions;
      daemonRevision = rev3;
      return {
        revision: daemonRevision,
        value: {
          claudeModAdmissions: [...daemonAdmissions],
          claudeModsDisabled: false,
        },
        stored: {
          claudeModAdmissions: [...daemonAdmissions],
          claudeModsDisabled: false,
        },
        enforcedPaths: [],
        loadError: null,
        legacyClientLocal: { kind: 'read', values: {} },
      };
    };

    const client = createDaemonPreferencesClient<ModPrefs>({
      route: {
        clientInstanceId: 'electron-main:preferences',
        session: (): object | null => liveSession,
        get: (): Promise<{
          revision: string;
          value: {
            claudeModAdmissions: ModAdmission[];
            claudeModsDisabled: boolean;
          };
          stored: {
            claudeModAdmissions: ModAdmission[];
            claudeModsDisabled: boolean;
          };
          enforcedPaths: string[];
          loadError: null;
          legacyClientLocal: { kind: 'read'; values: Record<string, never> };
        }> => {
          if (failGet) return Promise.reject(new Error('daemon disconnected'));
          return Promise.resolve({
            revision: daemonRevision,
            value: {
              claudeModAdmissions: [...daemonAdmissions],
              claudeModsDisabled: false,
            },
            stored: {
              claudeModAdmissions: [...daemonAdmissions],
              claudeModsDisabled: false,
            },
            enforcedPaths: [],
            loadError: null,
            legacyClientLocal: { kind: 'read', values: {} },
          });
        },
        update: (
          params,
        ): Promise<{
          revision: string;
          value: {
            claudeModAdmissions: ModAdmission[];
            claudeModsDisabled: boolean;
          };
          stored: {
            claudeModAdmissions: ModAdmission[];
            claudeModsDisabled: boolean;
          };
          enforcedPaths: string[];
          loadError: null;
          dropped: string[];
        }> => {
          const written = applyMockWrite(params.patch);
          return Promise.resolve({
            revision: written.revision,
            value: written.value,
            stored: written.stored,
            enforcedPaths: written.enforcedPaths,
            loadError: written.loadError,
            dropped: [],
          });
        },
        ownerUpdate: (params): Promise<ReturnType<typeof applyMockWrite>> =>
          Promise.resolve(applyMockWrite(params.patch)),
        acknowledgeLoadError: (): Promise<void> => Promise.resolve(),
        subscribe: (): (() => void) => (): void => {},
      },
      codec: {
        defaults: { claudeModAdmissions: [], claudeModsDisabled: false },
        normalize: (raw: unknown): ModPrefs => ({
          claudeModAdmissions:
            typeof raw === 'object' && raw !== null
              ? decodeAdmissions(Reflect.get(raw, 'claudeModAdmissions'))
              : [],
          claudeModsDisabled:
            typeof raw === 'object' &&
            raw !== null &&
            Reflect.get(raw, 'claudeModsDisabled') === true,
        }),
        project: (stored: ModPrefs): ModPrefs => stored,
      },
      applyForeignCommit: async (commit): Promise<void> => {
        delivered.push({
          changedKeys: commit.changedKeys,
          previous: commit.previous,
          next: commit.next,
        });
        await applyForeignHostEffects({
          origin: 'foreign',
          changedKeys: commit.changedKeys,
          ...(commit.claudeModEffect !== undefined
            ? { claudeModEffect: commit.claudeModEffect }
            : {}),
          previous: {
            ...DEFAULT_PREFERENCES,
            claudeModAdmissions: [...commit.previous.claudeModAdmissions],
            claudeModsDisabled: commit.previous.claudeModsDisabled,
          },
          next: {
            ...DEFAULT_PREFERENCES,
            claudeModAdmissions: [...commit.next.claudeModAdmissions],
            claudeModsDisabled: commit.next.claudeModsDisabled,
          },
        });
      },
      paths: {
        document: '/mock/preferences.json',
        lastGood: '/mock/preferences.last-good.json',
      },
      log: { error: (): void => {} },
    });

    // Seed cache with Mod B admitted.
    await client.readAuthority();

    // Failed refresh drops snapshot while preserving baseline [modB].
    failGet = true;
    await client.refresh();
    expect(client.acknowledged()).toBeNull();

    // Daemon revokes Mod B; then main runs a concurrent own admission write
    // for Mod A which recovers via `current()` and commits `[modA]`.
    failGet = false;
    daemonAdmissions = [];
    daemonRevision = rev2;
    await client.update(
      (latest) => ({
        claudeModAdmissions: [...latest.claudeModAdmissions, modA],
      }),
      undefined,
      { route: 'internal', conditional: true },
    );
    await new Promise<void>((resolveImmediate) => {
      setImmediate(resolveImmediate);
    });

    // Foreign revocation of Mod B must NOT be erased by the own write to
    // `claudeModAdmissions`; applyForeignCommit + reload('all') must fire.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.changedKeys.has('claudeModAdmissions')).toBe(true);
    expect(delivered[0]?.previous.claudeModAdmissions).toEqual([modB]);
    expect(delivered[0]?.next.claudeModAdmissions).toEqual([modA]);
    expect(mockReload).toHaveBeenLastCalledWith('all');
    client.dispose();
  });

  it('synchronously bumps consent epoch on CAS conflict discovery so a concurrent admission of the same session Mod with a changed digest cannot restore a foreign revocation', async () => {
    type ModAdmission = {
      pluginId: string;
      contentDigest: string;
      admittedAt: string;
    };
    type ModPrefs = {
      claudeModAdmissions: ModAdmission[];
      claudeModsDisabled: boolean;
    };

    const decodeAdmissions = (raw: unknown): ModAdmission[] => {
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((entry): ModAdmission[] => {
        if (typeof entry !== 'object' || entry === null) return [];
        const pluginId: unknown = Reflect.get(entry, 'pluginId');
        const contentDigest: unknown = Reflect.get(entry, 'contentDigest');
        const admittedAt: unknown = Reflect.get(entry, 'admittedAt');
        return typeof pluginId === 'string' &&
          typeof contentDigest === 'string' &&
          typeof admittedAt === 'string'
          ? [{ pluginId, contentDigest, admittedAt }]
          : [];
      });
    };

    const modDigestA: ModAdmission = {
      pluginId: 'dev@claude-session',
      contentDigest: `sha256:${'a'.repeat(64)}`,
      admittedAt: '2026-12-11T00:00:00.000Z',
    };
    const modDigestB: ModAdmission = {
      pluginId: 'dev@claude-session',
      contentDigest: `sha256:${'b'.repeat(64)}`,
      admittedAt: '2026-12-11T00:01:00.000Z',
    };
    const rev1 = `sha256:${'1'.repeat(64)}`;
    const rev2 = `sha256:${'2'.repeat(64)}`;
    const rev3 = `sha256:${'3'.repeat(64)}`;

    const session = {};
    let daemonRevision = rev1;
    let daemonAdmissions: ModAdmission[] = [modDigestA];
    let ownerUpdateCalls = 0;

    const makeDoc = (): {
      revision: string;
      value: {
        claudeModAdmissions: ModAdmission[];
        claudeModsDisabled: boolean;
      };
      stored: {
        claudeModAdmissions: ModAdmission[];
        claudeModsDisabled: boolean;
      };
      enforcedPaths: string[];
      loadError: null;
      legacyClientLocal: { kind: 'read'; values: Record<string, never> };
    } => ({
      revision: daemonRevision,
      value: {
        claudeModAdmissions: [...daemonAdmissions],
        claudeModsDisabled: false,
      },
      stored: {
        claudeModAdmissions: [...daemonAdmissions],
        claudeModsDisabled: false,
      },
      enforcedPaths: [],
      loadError: null,
      legacyClientLocal: { kind: 'read', values: {} },
    });

    const deliveredEffects: Array<
      | {
          readonly reload: 'all' | 'skipped';
          readonly bumpConsentEpoch: boolean;
          readonly consentEpochAlreadyBumped?: boolean;
        }
      | undefined
    > = [];

    const client = createDaemonPreferencesClient<ModPrefs>({
      route: {
        clientInstanceId: 'electron-main:test-cas-revocation',
        session: () => session,
        get: () => Promise.resolve(makeDoc()),
        update: () => Promise.reject(new Error('unexpected open update route')),
        ownerUpdate: (params) => {
          ownerUpdateCalls += 1;
          if (params.expectedRevision !== daemonRevision) {
            return Promise.reject(
              new CanopyClientError({
                kind: 'conflict',
                code: 'core.config.revisionConflict',
                message: 'revision changed',
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.config.document',
                },
              }),
            );
          }
          daemonAdmissions = decodeAdmissions(
            Reflect.get(params.patch, 'claudeModAdmissions'),
          );
          daemonRevision = rev3;
          return Promise.resolve(makeDoc());
        },
        acknowledgeLoadError: (): Promise<void> => Promise.resolve(),
        subscribe: (): (() => void) => (): void => {},
      },
      codec: {
        defaults: { claudeModAdmissions: [], claudeModsDisabled: false },
        normalize: (raw: unknown): ModPrefs => ({
          claudeModAdmissions:
            typeof raw === 'object' && raw !== null
              ? decodeAdmissions(Reflect.get(raw, 'claudeModAdmissions'))
              : [],
          claudeModsDisabled:
            typeof raw === 'object' &&
            raw !== null &&
            Reflect.get(raw, 'claudeModsDisabled') === true,
        }),
        project: (stored: ModPrefs): ModPrefs => stored,
      },
      applyForeignCommit: async (commit) => {
        deliveredEffects.push(commit.claudeModEffect);
        await applyForeignHostEffects({
          origin: 'foreign',
          changedKeys: commit.changedKeys,
          ...(commit.claudeModEffect !== undefined
            ? { claudeModEffect: commit.claudeModEffect }
            : {}),
          previous: {
            ...DEFAULT_PREFERENCES,
            claudeModAdmissions: [...commit.previous.claudeModAdmissions],
            claudeModsDisabled: commit.previous.claudeModsDisabled,
          },
          next: {
            ...DEFAULT_PREFERENCES,
            claudeModAdmissions: [...commit.next.claudeModAdmissions],
            claudeModsDisabled: commit.next.claudeModsDisabled,
          },
        });
      },
      paths: {
        document: '/mock/preferences.json',
        lastGood: '/mock/preferences.last-good.json',
      },
      log: { error: () => {} },
    });

    // 1. Seed cache with dev@claude-session at digest A and capture acceptedEpoch.
    await client.readAuthority();
    const acceptedEpoch = currentClaudeModConsentEpoch();

    // 2. Foreign writer revokes dev@claude-session on the daemon.
    daemonAdmissions = [];
    daemonRevision = rev2;

    // 3. Concurrent turn-end admission attempts to write dev@claude-session at
    //    digest B; Attempt 1 hits CAS conflict, discovers the foreign
    //    revocation, synchronously bumps consent epoch BEFORE Attempt 2 runs,
    //    and Attempt 2 supersedes without restoring the revoked Mod.
    const observedEpochs: number[] = [];
    await client.update(
      (latest) => {
        const epochNow = currentClaudeModConsentEpoch();
        observedEpochs.push(epochNow);
        if (epochNow !== acceptedEpoch) return {};
        return {
          claudeModAdmissions: [
            ...latest.claudeModAdmissions.filter(
              (entry) => entry.pluginId !== modDigestB.pluginId,
            ),
            modDigestB,
          ],
        };
      },
      undefined,
      { route: 'internal', conditional: true },
    );
    await new Promise<void>((resolveImmediate) => {
      setImmediate(resolveImmediate);
    });

    expect(ownerUpdateCalls).toBe(1);
    expect(observedEpochs).toEqual([acceptedEpoch, acceptedEpoch + 1]);
    expect(daemonAdmissions).toEqual([]);
    expect(currentClaudeModConsentEpoch()).toBe(acceptedEpoch + 1);
    expect(deliveredEffects).toEqual([
      {
        reload: 'all',
        bumpConsentEpoch: true,
        consentEpochAlreadyBumped: true,
      },
    ]);
    expect(mockReload).toHaveBeenLastCalledWith('all');

    // 4. Even if a subsequent non-epoch-gated own write re-adds the same Mod ID
    //    before emitDiscovered() runs, the observed foreign revocation effect is
    //    preserved independently of the final merged preference values.
    daemonAdmissions = [modDigestA];
    daemonRevision = rev1;
    await client.refresh();
    await new Promise<void>((resolveImmediate) => {
      setImmediate(resolveImmediate);
    });
    deliveredEffects.length = 0;
    mockReload.mockClear();
    const epochBeforeSecond = currentClaudeModConsentEpoch();
    daemonAdmissions = [];
    daemonRevision = rev2;
    await client.update(
      () => ({ claudeModAdmissions: [modDigestB] }),
      undefined,
      { route: 'internal', conditional: true },
    );
    await new Promise<void>((resolveImmediate) => {
      setImmediate(resolveImmediate);
    });

    expect(currentClaudeModConsentEpoch()).toBe(epochBeforeSecond + 1);
    expect(deliveredEffects).toEqual([
      {
        reload: 'all',
        bumpConsentEpoch: true,
        consentEpochAlreadyBumped: true,
      },
    ]);
    expect(mockReload).toHaveBeenCalledTimes(1);
    expect(mockReload).toHaveBeenLastCalledWith('all');
    client.dispose();
  });

  it('applyForeignHostEffects reloads Claude chats and bumps consent epoch on delayed foreign revocation or kill-switch commits', async () => {
    // Delayed foreign commit revoking a @claude-session Mod reloads 'all' and bumps epoch.
    const admittedAt = '2026-12-11T00:00:00.000Z';
    const digest = `sha256:${'d'.repeat(64)}`;
    await applyForeignHostEffects({
      origin: 'foreign',
      changedKeys: new Set(['claudeModAdmissions']),
      previous: {
        ...DEFAULT_PREFERENCES,
        claudeModAdmissions: [
          {
            pluginId: 'dev@claude-session',
            contentDigest: digest,
            admittedAt,
          },
        ],
      },
      next: {
        ...DEFAULT_PREFERENCES,
        claudeModAdmissions: [],
      },
    });
    expect(mockBumpConsentEpoch).toHaveBeenCalledTimes(1);
    expect(mockReload).toHaveBeenLastCalledWith('all');

    // Delayed foreign commit enabling kill switch reloads 'all' and bumps epoch.
    await applyForeignHostEffects({
      origin: 'foreign',
      changedKeys: new Set(['claudeModsDisabled']),
      previous: { ...DEFAULT_PREFERENCES, claudeModsDisabled: false },
      next: { ...DEFAULT_PREFERENCES, claudeModsDisabled: true },
    });
    expect(mockBumpConsentEpoch).toHaveBeenCalledTimes(2);
    expect(mockReload).toHaveBeenLastCalledWith('all');

    // Foreign commit adding a new admission reloads 'skipped' without bumping epoch.
    await applyForeignHostEffects({
      origin: 'foreign',
      changedKeys: new Set(['claudeModAdmissions']),
      previous: { ...DEFAULT_PREFERENCES, claudeModAdmissions: [] },
      next: {
        ...DEFAULT_PREFERENCES,
        claudeModAdmissions: [
          { pluginId: 'demo@mp', contentDigest: digest, admittedAt },
        ],
      },
    });
    expect(mockBumpConsentEpoch).toHaveBeenCalledTimes(2);
    expect(mockReload).toHaveBeenLastCalledWith('skipped');
  });

  it('neutralizes persisted pre-upgrade Claude Mod widening outbox entries before overlay and replay', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');

    type ModAdmission = {
      pluginId: string;
      contentDigest: string;
      admittedAt: string;
    };
    type OutboxPrefs = {
      claudeModAdmissions: ModAdmission[];
      claudeModsDisabled: boolean;
      editorTheme: string;
    };

    const decodeAdmissions = (raw: unknown): ModAdmission[] => {
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((entry): ModAdmission[] => {
        if (typeof entry !== 'object' || entry === null) return [];
        const pluginId: unknown = Reflect.get(entry, 'pluginId');
        const contentDigest: unknown = Reflect.get(entry, 'contentDigest');
        const admittedAt: unknown = Reflect.get(entry, 'admittedAt');
        return typeof pluginId === 'string' &&
          typeof contentDigest === 'string' &&
          typeof admittedAt === 'string'
          ? [{ pluginId, contentDigest, admittedAt }]
          : [];
      });
    };

    const tempDir = mkdtempSync(path.join(tmpdir(), 'canopy-mod-outbox-'));
    const revokedMod: ModAdmission = {
      pluginId: 'dev@claude-session',
      contentDigest: `sha256:${'f'.repeat(64)}`,
      admittedAt: '2026-12-10T00:00:00.000Z',
    };
    try {
      const seedStore = new PreferenceOutboxStore((): string => tempDir);
      await seedStore.write({
        version: 1,
        producer: 'electron_main',
        revocations: [],
        entries: [
          {
            route: 'internal',
            patch: {
              claudeModAdmissions: [revokedMod],
              claudeModsDisabled: false,
            },
          },
          {
            route: 'caller',
            patch: {
              claudeModAdmissions: [revokedMod],
              claudeModsDisabled: false,
              editorTheme: 'dark',
            },
          },
        ],
      });

      const session = {};
      const rev1 = `sha256:${'1'.repeat(64)}`;
      const rev2 = `sha256:${'2'.repeat(64)}`;
      let daemonRevision = rev1;
      let daemonState: OutboxPrefs = {
        claudeModAdmissions: [],
        claudeModsDisabled: true,
        editorTheme: 'light',
      };
      const sentPatches: Array<Record<string, unknown>> = [];

      const applyMockWrite = (
        patch: Record<string, unknown>,
      ): {
        revision: string;
        value: OutboxPrefs;
        stored: OutboxPrefs;
        enforcedPaths: string[];
        loadError: null;
        dropped: string[];
        legacyClientLocal: { kind: 'read'; values: Record<string, never> };
      } => {
        sentPatches.push({ ...patch });
        if (
          Object.prototype.hasOwnProperty.call(patch, 'claudeModAdmissions')
        ) {
          daemonState = {
            ...daemonState,
            claudeModAdmissions: decodeAdmissions(patch.claudeModAdmissions),
          };
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'claudeModsDisabled')) {
          daemonState = {
            ...daemonState,
            claudeModsDisabled: patch.claudeModsDisabled === true,
          };
        }
        if (typeof patch.editorTheme === 'string') {
          daemonState = { ...daemonState, editorTheme: patch.editorTheme };
        }
        daemonRevision = rev2;
        return {
          revision: daemonRevision,
          value: {
            ...daemonState,
            claudeModAdmissions: [...daemonState.claudeModAdmissions],
          },
          stored: {
            ...daemonState,
            claudeModAdmissions: [...daemonState.claudeModAdmissions],
          },
          enforcedPaths: [],
          loadError: null,
          dropped: [],
          legacyClientLocal: { kind: 'read', values: {} },
        };
      };

      const codec = {
        defaults: {
          claudeModAdmissions: [],
          claudeModsDisabled: false,
          editorTheme: 'light',
        },
        normalize: (raw: unknown): OutboxPrefs => ({
          claudeModAdmissions:
            typeof raw === 'object' && raw !== null
              ? decodeAdmissions(Reflect.get(raw, 'claudeModAdmissions'))
              : [],
          claudeModsDisabled:
            typeof raw === 'object' &&
            raw !== null &&
            Reflect.get(raw, 'claudeModsDisabled') === true,
          editorTheme:
            typeof raw === 'object' &&
            raw !== null &&
            typeof Reflect.get(raw, 'editorTheme') === 'string'
              ? String(Reflect.get(raw, 'editorTheme'))
              : 'light',
        }),
        project: (stored: OutboxPrefs): OutboxPrefs => stored,
      };

      let triggerReconnect = (): void => {};
      const outbox = createPreferenceOutboxPort<OutboxPrefs>({
        createClient: (seam) =>
          createDaemonPreferencesClient<OutboxPrefs>({
            route: {
              clientInstanceId: 'electron-main:test-pre-upgrade-outbox',
              session: () => session,
              get: () =>
                Promise.resolve({
                  revision: daemonRevision,
                  value: {
                    ...daemonState,
                    claudeModAdmissions: [...daemonState.claudeModAdmissions],
                  },
                  stored: {
                    ...daemonState,
                    claudeModAdmissions: [...daemonState.claudeModAdmissions],
                  },
                  enforcedPaths: [],
                  loadError: null,
                  legacyClientLocal: { kind: 'read', values: {} },
                }),
              update: (params) => Promise.resolve(applyMockWrite(params.patch)),
              ownerUpdate: (params) =>
                Promise.resolve(applyMockWrite(params.patch)),
              acknowledgeLoadError: (): Promise<void> => Promise.resolve(),
              subscribe: (): (() => void) => (): void => {},
            },
            codec,
            hooks: seam.hooks,
            ...(seam.applyForeignCommit !== undefined && {
              applyForeignCommit: seam.applyForeignCommit,
            }),
            ...(seam.onWritesOpened !== undefined && {
              onWritesOpened: seam.onWritesOpened,
            }),
            ...(seam.onSnapshotChanged !== undefined && {
              onSnapshotChanged: seam.onSnapshotChanged,
            }),
            paths: {
              document: path.join(tempDir, 'preferences.json'),
              lastGood: path.join(tempDir, 'preferences.last-good.json'),
            },
            log: { error: (): void => {} },
          }),
        codec,
        store: new PreferenceOutboxStore((): string => tempDir),
        readProjection: () =>
          Promise.resolve({
            kind: 'read',
            source: 'primary',
            preferences: {
              claudeModAdmissions: [],
              claudeModsDisabled: true,
              editorTheme: 'light',
            },
          }),
        usageDataKeys: [],
        onReconnect: (listener): (() => void) => {
          triggerReconnect = listener;
          return (): void => {};
        },
        warn: (): void => {},
        log: { error: (): void => {} },
      });

      try {
        await outbox.refresh?.();
        const read = await outbox.readAuthority();
        expect(read.authority).toBe('ok');
        if (read.authority === 'ok') {
          expect(read.preferences.claudeModAdmissions).toEqual([]);
          expect(read.preferences.claudeModsDisabled).toBe(true);
          expect(read.preferences.editorTheme).toBe('dark');
        }

        triggerReconnect();
        await outbox.flush();
        expect(daemonState.claudeModAdmissions).toEqual([]);
        expect(daemonState.claudeModsDisabled).toBe(true);
        expect(daemonState.editorTheme).toBe('dark');
        expect(sentPatches).toEqual([{ editorTheme: 'dark' }]);
      } finally {
        outbox.dispose();
      }

      // A persisted pre-upgrade revocation (removing an admission the daemon
      // still holds) is preserved via narrowing intersection, while any queued
      // re-admission in the same entry is still neutralized.
      const keptMod: ModAdmission = {
        pluginId: 'kept@marketplace',
        contentDigest: `sha256:${'1'.repeat(64)}`,
        admittedAt: '2026-12-10T00:00:00.000Z',
      };
      const revokedOfflineMod: ModAdmission = {
        pluginId: 'revoked-offline@claude-session',
        contentDigest: `sha256:${'2'.repeat(64)}`,
        admittedAt: '2026-12-10T00:00:00.000Z',
      };
      const revokeDir = mkdtempSync(
        path.join(tmpdir(), 'canopy-mod-outbox-revoke-'),
      );
      try {
        await new PreferenceOutboxStore((): string => revokeDir).write({
          version: 1,
          producer: 'electron_main',
          revocations: [],
          entries: [
            {
              route: 'internal',
              patch: {
                claudeModAdmissions: [keptMod, revokedMod],
              },
            },
          ],
        });
        daemonRevision = rev1;
        daemonState = {
          claudeModAdmissions: [keptMod, revokedOfflineMod],
          claudeModsDisabled: false,
          editorTheme: 'light',
        };
        sentPatches.length = 0;
        let triggerRevokeReconnect = (): void => {};
        const revokeOutbox = createPreferenceOutboxPort<OutboxPrefs>({
          createClient: (seam) =>
            createDaemonPreferencesClient<OutboxPrefs>({
              route: {
                clientInstanceId: 'electron-main:test-pre-upgrade-revoke',
                session: () => session,
                get: () =>
                  Promise.resolve({
                    revision: daemonRevision,
                    value: {
                      ...daemonState,
                      claudeModAdmissions: [...daemonState.claudeModAdmissions],
                    },
                    stored: {
                      ...daemonState,
                      claudeModAdmissions: [...daemonState.claudeModAdmissions],
                    },
                    enforcedPaths: [],
                    loadError: null,
                    legacyClientLocal: { kind: 'read', values: {} },
                  }),
                update: (params) =>
                  Promise.resolve(applyMockWrite(params.patch)),
                ownerUpdate: (params) =>
                  Promise.resolve(applyMockWrite(params.patch)),
                acknowledgeLoadError: (): Promise<void> => Promise.resolve(),
                subscribe: (): (() => void) => (): void => {},
              },
              codec,
              hooks: seam.hooks,
              ...(seam.applyForeignCommit !== undefined && {
                applyForeignCommit: seam.applyForeignCommit,
              }),
              ...(seam.onWritesOpened !== undefined && {
                onWritesOpened: seam.onWritesOpened,
              }),
              ...(seam.onSnapshotChanged !== undefined && {
                onSnapshotChanged: seam.onSnapshotChanged,
              }),
              paths: {
                document: path.join(revokeDir, 'preferences.json'),
                lastGood: path.join(revokeDir, 'preferences.last-good.json'),
              },
              log: { error: (): void => {} },
            }),
          codec,
          store: new PreferenceOutboxStore((): string => revokeDir),
          readProjection: () =>
            Promise.resolve({
              kind: 'read',
              source: 'primary',
              preferences: {
                claudeModAdmissions: [keptMod, revokedOfflineMod],
                claudeModsDisabled: false,
                editorTheme: 'light',
              },
            }),
          usageDataKeys: [],
          onReconnect: (listener): (() => void) => {
            triggerRevokeReconnect = listener;
            return (): void => {};
          },
          warn: (): void => {},
          log: { error: (): void => {} },
        });
        try {
          await revokeOutbox.refresh?.();
          const overlaid = await revokeOutbox.readAuthority();
          expect(overlaid.authority).toBe('ok');
          if (overlaid.authority === 'ok') {
            expect(overlaid.preferences.claudeModAdmissions).toEqual([keptMod]);
          }
          triggerRevokeReconnect();
          await revokeOutbox.flush();
          expect(daemonState.claudeModAdmissions).toEqual([keptMod]);
          expect(sentPatches).toEqual([{ claudeModAdmissions: [keptMod] }]);
        } finally {
          revokeOutbox.dispose();
        }
      } finally {
        rmSync(revokeDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Claude Mods session admission (CAN-9911)', () => {
  it('admitClaudeSessionMods uses conditional preference writes so turn-end admissions never enqueue blind outbox replays', async () => {
    const storageActual = jest.requireActual<object>(
      '@canopy/core-runtime/storage',
    );
    const featureFlagsActual = jest.requireActual<object>(
      '@canopy/protocol/feature-flags',
    );
    const mockUpdatePreferencesFile = jest.fn(() => Promise.resolve({}));
    const mockReadPreferencesFileDetailed = jest.fn(() =>
      Promise.resolve({
        authority: 'ok' as const,
        preferences: { claudeModAdmissions: [], claudeModsDisabled: false },
      }),
    );
    const mocked = [
      '@canopy/core-runtime/storage',
      '@canopy/protocol/feature-flags',
      '@canopy/desktop-shared/node/agent/session/session-manager',
      '../../feature-flags',
      '../../lib/preferences-store',
      '@canopy/desktop-shared/node/agent/claude-mod-hot-reload-question',
      '@canopy/execution-engine/node/plugins/claude-mod-admission',
    ];
    jest.doMock('@canopy/core-runtime/storage', () => storageActual);
    jest.doMock('@canopy/protocol/feature-flags', () => featureFlagsActual);
    jest.doMock(
      '@canopy/desktop-shared/node/agent/session/session-manager',
      () => ({
        markClaudeSessionsForModAdmissionChange: jest.fn(),
      }),
    );
    jest.doMock('../../feature-flags', () => ({
      getFeatureFlagService: (): { isEnabled: () => boolean } => ({
        isEnabled: (): boolean => true,
      }),
    }));
    jest.doMock('../../lib/preferences-store', () => ({
      readPreferencesFileDetailed: mockReadPreferencesFileDetailed,
      updatePreferencesFile: mockUpdatePreferencesFile,
    }));
    jest.doMock(
      '@canopy/desktop-shared/node/agent/claude-mod-hot-reload-question',
      () => ({
        currentClaudeModConsentEpoch: (): number => 7,
      }),
    );
    jest.doMock(
      '@canopy/execution-engine/node/plugins/claude-mod-admission',
      () => ({
        listClaudeSessionMods: (): Array<{
          pluginId: string;
          installPath: string;
        }> => [{ pluginId: 'dev@claude-session', installPath: '/mock/dev' }],
        inspectClaudePluginHooks: (): { success: true; hasMods: true } => ({
          success: true,
          hasMods: true,
        }),
        computeClaudePluginContentDigest: (): string =>
          `sha256:${'e'.repeat(64)}`,
      }),
    );
    try {
      await jest.isolateModulesAsync(async () => {
        const { admitClaudeSessionMods } =
          await import('../../lib/claude-mod-admission-service');
        const result = await admitClaudeSessionMods(
          '/mock/claude-config',
          'sess-1',
          7,
        );
        expect(result.success).toBe(true);
        expect(mockUpdatePreferencesFile).toHaveBeenCalledWith(
          expect.any(Function),
          undefined,
          { route: 'internal', conditional: true },
        );
      });
    } finally {
      for (const mod of mocked) {
        forgetDoMock(mod);
      }
    }
  });
});

import type * as CostLifecycleModule from '../../cost-index/lifecycle';
import type * as CostDiskUsageModule from '../../lib/archived-container-disk-usage';

describe('cost index on core-daemon: main is a client only (CAN-9905)', () => {
  /**
   * Ruling 15:13 option C: the cost index moved whole to core-daemon, its only
   * writer. Main keeps no store and no in-process fallback: every read,
   * refresh and archive step is a daemon call on main's cost session (grants
   * core.cost.read + core.cost.index), and an outage refuses as
   * runtime_unavailable. Main adds only the running and proxy-label facts,
   * and flushes its audit buffer before a refresh or an archive. The archive
   * list and disk-usage line read retained cost through the daemon and fall
   * back to no cost and the container's bytes when it can't answer.
   */
  type CostScopeView = CostReadView.CostScopeView;

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  let mockLatched = false;
  let route: typeof CostReadRoute;
  let adapter: typeof CostReadAdapter;
  let errors: typeof CostReadErrors;
  let CanopyClientError: typeof ArchiveListCoreClient.CanopyClientError;
  let markUnreachable: typeof ArchiveListElectronDaemonConnection.markUnreachable;
  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          mockFilesContext(),
        onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
          undefined,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => mockLatched,
          noteFallback: (): void => undefined,
        }),
      }));
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route = await import('../../lib/daemon-cost-read-route');
      adapter = await import('../core-cost-adapter');
      errors = await import('../../cost-index/errors');
    });
  });
  afterAll(() => {
    jest.dontMock('../electron-daemon-access');
    jest.dontMock('../electron-daemon-health');
  });

  const SCOPE = {
    kind: 'entry',
    projectId: 'cost-ws',
    worktreeId: 'cost-entry',
  } as const;
  const totals = (): CostScopeView['totals'] =>
    jest
      .requireActual<typeof CostReadView>('@canopy/protocol/cost-view')
      .createEmptyCostTotals();
  const SCOPE_VIEW: CostScopeView = {
    scope: SCOPE,
    updatedAt: '2026-11-01T00:00:00.000Z',
    building: false,
    retentionDays: 30,
    totals: totals(),
    chats: [
      {
        chatId: 'chat-1',
        label: 'Fix the build',
        state: 'open',
        totals: totals(),
        turnCount: 1,
        lastActivityAt: '2026-11-02T00:00:00.000Z',
        running: false,
        models: [],
      },
    ],
    pipelineRuns: [],
    hasCodexEstimate: false,
  };

  function session(overrides: Record<string, unknown> = {}): {
    query: jest.Mock;
    instruction: jest.Mock;
    signal: AbortSignal;
    manifest: { has: jest.Mock };
  } {
    return {
      query: jest.fn(() => Promise.resolve(SCOPE_VIEW)),
      instruction: jest.fn(() =>
        Promise.resolve({ ran: true, updatedAt: null, revision: 1 }),
      ),
      signal: new AbortController().signal,
      manifest: { has: jest.fn(() => true) },
      ...overrides,
    };
  }

  const flush = jest.fn(() => Promise.resolve());
  const host = (): CostReadRoute.CostReadRouteHost => ({
    runningByChatId: () => Promise.resolve(new Map([['chat-1', true]])),
    labelScope: (view) => Promise.resolve({ ...view, retentionDays: 31 }),
    labelChat: (view) => Promise.resolve(view),
    labelPipelineRun: (view) => Promise.resolve(view),
    flush,
  });

  beforeEach(() => {
    mockLatched = false;
    mockGet.mockReset();
    flush.mockClear();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({
      authorityId: 'local-desktop',
      canonicalDataRoot: '/data',
    });
  });

  it("reads on main's cost session with both cost grants and overlays only main's facts", async () => {
    const client = session();
    mockGet.mockResolvedValue({ client });
    const service = route.createDaemonCostService(host);
    await expect(service.getScope({ scope: SCOPE })).resolves.toMatchObject({
      retentionDays: 31,
      chats: [{ chatId: 'chat-1', running: true }],
    });
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      clientInstanceId: 'electron-main:cost-reads',
      grants: ['core.cost.read', 'core.cost.index'],
    });
    expect(client.query).toHaveBeenCalledWith('core.cost.scope.get', {
      scope: SCOPE,
    });
  });

  it('flushes main audit lines before a keyed refresh on the daemon', async () => {
    const client = session();
    mockGet.mockResolvedValue({ client });
    const service = route.createDaemonCostService(host);
    await expect(
      service.refresh({ scope: SCOPE, trigger: 'manual' }),
    ).resolves.toEqual({ ran: true, updatedAt: null, revision: 1 });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(
      client.instruction.mock.invocationCallOrder[0] ?? 0,
    );
    const [operation, params] = client.instruction.mock.calls[0] as [
      string,
      { _meta: { idempotencyKey: string } },
    ];
    expect(operation).toBe('core.cost.index.refresh');
    expect(params._meta.idempotencyKey).toEqual(expect.any(String));
  });

  it.each([
    ['latched', (): void => void (mockLatched = true)],
    [
      'unreachable',
      (): void =>
        void mockGet.mockRejectedValue(
          markUnreachable(new Error('gone'), 'host_unavailable'),
        ),
    ],
    [
      'without the cost index (a daemon from before the move)',
      (): void =>
        void mockGet.mockResolvedValue({
          client: session({ manifest: { has: jest.fn(() => false) } }),
        }),
    ],
  ])(
    'refuses as runtime_unavailable when the daemon is %s, with nothing read in process',
    async (_name, arrange) => {
      arrange();
      const refusal: unknown = await route
        .createDaemonCostService(host)
        .getScope({ scope: SCOPE })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(refusal).toBeInstanceOf(errors.CostServiceError);
      expect(
        adapter.toCostOperationError(
          refusal,
          'The cost scope could not be read.',
        ).payload,
      ).toMatchObject({
        kind: 'unavailable',
        code: 'core.cost.runtimeUnavailable',
        details: { reason: 'runtime_unavailable' },
      });
    },
  );

  it("passes the daemon's own refusal through as its operation error", async () => {
    mockGet.mockResolvedValue({
      client: session({
        query: jest.fn(() =>
          Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              code: 'core.cost.noScope',
              message: 'This work scope is not available.',
              details: { reason: 'no_scope' },
              retry: { kind: 'never' },
            }),
          ),
        ),
      }),
    });
    await expect(
      route.createDaemonCostService(host).getScope({ scope: SCOPE }),
    ).rejects.toMatchObject({
      payload: { code: 'core.cost.noScope', details: { reason: 'no_scope' } },
    });
    expect(errors.CostServiceError).toBeDefined();
  });

  describe('archive lifecycle, list and disk usage', () => {
    const mockOnCostDaemon = jest.fn();
    let lifecycle: typeof CostLifecycleModule;
    let diskUsage: typeof CostDiskUsageModule;
    let legacyCostDir = '';
    beforeAll(async () => {
      const fs = jest.requireActual<typeof CostReadNodeFs>('node:fs/promises');
      const os = jest.requireActual<typeof CostReadNodeOs>('node:os');
      const pathModule =
        jest.requireActual<typeof CostReadNodePath>('node:path');
      const root = await fs.mkdtemp(pathModule.join(os.tmpdir(), 'cost-c-'));
      legacyCostDir = pathModule.join(root, 'legacy-cost');
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../lib/daemon-cost-read-route', () => ({
          onCostDaemon: (
            operation: string,
            call: (client: unknown) => Promise<unknown>,
          ): Promise<unknown> =>
            mockOnCostDaemon(operation, call) as Promise<unknown>,
        }));
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): { flush: () => Promise<void> } => ({
            flush: (): Promise<void> => Promise.resolve(),
          }),
        }));
        lifecycle = await import('../../cost-index/lifecycle');
        jest.doMock('../../lib/paths', () => ({
          ...jest.requireActual<object>('../../lib/paths'),
          getArchivedContainerCostDir: (): string => legacyCostDir,
        }));
        jest.doMock('../../cost-index/lifecycle', () => lifecycle);
        diskUsage = await import('../../lib/archived-container-disk-usage');
      });
    });
    afterAll(() => {
      jest.dontMock('../../lib/daemon-cost-read-route');
      jest.dontMock('../../observability');
      jest.dontMock('../../lib/paths');
      jest.dontMock('../../cost-index/lifecycle');
    });
    beforeEach(() => {
      mockOnCostDaemon.mockReset();
    });

    const instructed = (): Array<[string, unknown]> =>
      mockOnCostDaemon.mock.calls.map(([operation]: [string]) => [
        operation,
        undefined,
      ]);

    it('sends each archive step to the daemon and never fails the archive', async () => {
      mockOnCostDaemon.mockRejectedValue(new Error('daemon gone'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(
          lifecycle.captureEntryCostArchive('ws', 'entry', 'container'),
        ).resolves.toBeUndefined();
        await expect(
          lifecycle.finishEntryCostArchive('ws', 'entry'),
        ).resolves.toBeUndefined();
        await expect(
          lifecycle.restoreEntryCostArchive('ws', 'container', 'entry', 'x'),
        ).resolves.toBeUndefined();
        await expect(
          lifecycle.removeEntryCost('ws', 'entry'),
        ).resolves.toBeUndefined();
      } finally {
        warn.mockRestore();
      }
      expect(instructed().map(([operation]) => operation)).toEqual([
        'core.cost.scope.archive',
        'core.cost.scope.resume',
        'core.cost.scope.restore',
        'core.cost.scope.retire',
      ]);
    });

    it('reads the archive list totals in one daemon call per project and lists without cost when it is down', async () => {
      mockOnCostDaemon.mockResolvedValue({
        containers: [
          { containerId: 'a', observedCostUsd: 1.5, bytes: 10 },
          { containerId: 'b', observedCostUsd: null, bytes: 0 },
        ],
      });
      const manifest = (id: string): never =>
        ({
          version: 1,
          id,
          projectId: 'ws',
          createdAt: '2026-11-01T00:00:00.000Z',
          kind: 'worktree',
          name: id,
          archivedAt: '2026-11-02T00:00:00.000Z',
          expiresAt: '2026-12-02T00:00:00.000Z',
          chatCount: 0,
          archivedChatCount: 0,
          executionCount: 0,
        }) as never;
      const [a, b] = await Promise.all([
        lifecycle.archivedContainerSummaryWithCost(manifest('a')),
        lifecycle.archivedContainerSummaryWithCost(manifest('b')),
      ]);
      expect(mockOnCostDaemon).toHaveBeenCalledTimes(1);
      expect(a).toMatchObject({ observedCostUsd: 1.5 });
      expect(b).not.toHaveProperty('observedCostUsd');
      mockOnCostDaemon.mockRejectedValue(new Error('daemon gone'));
      expect(
        await lifecycle.archivedContainerSummaryWithCost(manifest('a')),
      ).not.toHaveProperty('observedCostUsd');
    });

    it("adds the daemon's retained bytes to the disk-usage line, and keeps the container's bytes when it can't", async () => {
      const usage = {
        filesBytes: 100,
        gitBytes: 5,
        gitBytesComplete: true,
        totalBytes: 105,
        computedAt: '2026-11-02T00:00:00.000Z',
      };
      mockOnCostDaemon.mockResolvedValue({
        containers: [{ containerId: 'c', observedCostUsd: 2, bytes: 40 }],
      });
      await expect(
        diskUsage.withRetainedCostBytes(usage, 'ws', 'c', 'x'),
      ).resolves.toMatchObject({ filesBytes: 140, totalBytes: 145 });
      mockOnCostDaemon.mockRejectedValue(new Error('daemon gone'));
      await expect(
        diskUsage.withRetainedCostBytes(usage, 'ws', 'c', 'x'),
      ).resolves.toEqual(usage);
      // A legacy cost/ folder inside the container was already walked.
      const fs = jest.requireActual<typeof CostReadNodeFs>('node:fs/promises');
      await fs.mkdir(legacyCostDir, { recursive: true });
      mockOnCostDaemon.mockResolvedValue({
        containers: [{ containerId: 'c', observedCostUsd: 2, bytes: 40 }],
      });
      await expect(
        diskUsage.withRetainedCostBytes(usage, 'ws', 'c', 'x'),
      ).resolves.toEqual(usage);
      expect(mockOnCostDaemon).toHaveBeenCalledTimes(2);
    });
  });
});

describe('core.managedDelegation 8-op vertical slice on core-daemon (CAN-9911)', () => {
  // Socket fixture omits Windows' staged pipe-security addon; Windows routing
  // is verified by the mocked darwin/linux/win32 adapter test below.
  const posixIt = process.platform === 'win32' ? it.skip : it;
  posixIt(
    'serves get, list, lifetime.get and agent-turn-only ops over real core-daemon with lease and peer enforcement',
    async () => {
      const { createHash, randomBytes } = await import('node:crypto');
      const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } =
        await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const pathApi = await import('node:path');
      const join = (...parts: string[]): string => pathApi.join(...parts);
      const { startCanopyDaemon } =
        await import('../../../../../core-daemon/src/daemon');
      const { CanopyClientError } = await import('@canopy/core-client');
      const { connectCanopyClient } = await import('@canopy/core-client/node');
      const { createCanopyDesktopPeerProof } =
        await import('@canopy/core-transport');
      const {
        CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
        CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
        CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
      } = await import('@canopy/protocol/canopy-core');
      const { FileDelegationStorage } =
        await import('@canopy/core-runtime/node/chat/delegation/storage');
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'delegation-8op-daemon-')),
      );
      const projectId = 'proj-8op';
      const worktreeId = 'wt-8op';
      const chatId = 'chat-8op';
      const otherChatId = 'chat-other';
      const rootDelId = '11111111-1111-4111-8111-111111111101';
      const childDelId = '11111111-1111-4111-8111-111111111102';
      const foreignDelId = '11111111-1111-4111-8111-111111111103';
      const directory = join(
        root,
        'workspaces',
        projectId,
        'worktree-data',
        worktreeId,
        'delegation',
      );
      const secret = randomBytes(32);
      const daemon = await startCanopyDaemon({
        dataRoot: root,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(root, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: process.env,
        toolsNamespace: 'canopy',
        ownerSecret: secret,
        delegationReads: {
          lifetimeCap: 2048,
          worktreeExists: ({ projectId: pid, worktreeId: wid }) =>
            Promise.resolve(pid === projectId && wid === worktreeId),
        },
      });
      const makeRecord = (
        delegationId: string,
        recordChatId: string,
        createdAt: number,
        parentDelegationId?: string,
      ): StoredDelegation => {
        const key = delegationId.replace(/-/g, '').padEnd(64, '0');
        return {
          version: 2,
          ...(parentDelegationId ? { depth: 2, parentDelegationId } : {}),
          callKey: key,
          requestHash: 'b'.repeat(64),
          parent: {
            projectId,
            worktreeId,
            chatId: recordChatId,
            sessionKey: `${projectId}/${worktreeId}/${recordChatId}`,
            harnessId: 'claude',
            turnId: 'turn-1',
            toolCallId: `tool-${delegationId}`,
            runtimeGeneration: 1,
            depth: parentDelegationId ? 1 : 0,
            ...(parentDelegationId
              ? { parentDelegationId, parentRunGeneration: 1 }
              : {}),
          },
          task: {
            modelId: 'sonnet',
            description: `Task ${delegationId}`,
            prompt: 'Run check',
            executionMode: 'background',
            contextPolicy: 'task_only',
            isolation: 'shared_worktree',
          },
          createdAt,
          state: {
            delegationId,
            runGeneration: 1,
            sequence: 1,
            status: 'completed',
            startedAt: createdAt,
            finishedAt: createdAt + 10,
            finalText: `Done ${delegationId}`,
            outputTruncated: false,
            transcript: [],
          },
          launch: {
            version: 1,
            delegationId,
            launchKey: key,
            runGeneration: 1,
            phase: 'settled',
            terminalStatus: 'completed',
          },
          delivery: { status: 'unclaimed' },
        };
      };
      try {
        // Startup waits at most 1 s for the preferences owner flip; past that
        // it finishes in the background and its version 2 save would clamp
        // the seeded 2048 to the production cap. The owner record is its last
        // write, so seed only once it exists.
        const ownerRecord = join(
          root,
          'storage-records',
          'preferences',
          'owner-flip.json',
        );
        for (let attempt = 0; ; attempt += 1) {
          try {
            await readFile(ownerRecord, 'utf8');
            break;
          } catch (error) {
            if (attempt >= 300) throw error;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(
          join(root, 'preferences.json'),
          JSON.stringify({
            version: 1,
            preferences: { managedDelegationLifetimeLimit: 2048 },
          }),
        );
        const storage = new FileDelegationStorage(join(directory, 'runs'));
        await storage.commit(makeRecord(rootDelId, chatId, 1700000001000));
        await storage.commit(
          makeRecord(childDelId, chatId, 1700000002000, rootDelId),
        );
        await storage.commit(
          makeRecord(foreignDelId, otherChatId, 1700000003000),
        );

        const hash = createHash('sha256').update(root).digest('hex');
        const token = await readFile(daemon.descriptor.tokenRef, 'utf8');
        const defs = {
          queries: CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
          instructions: {
            ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
            ...CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
          },
          streams: {},
        };
        const scope = { workspaceId: projectId, worktreeId };
        const spawnParams = {
          scope,
          chatId,
          modelId: 'sonnet',
          description: 'Spawned child',
          prompt: 'Do work',
          _meta: { idempotencyKey: 'spawn-k1' },
        };

        // 1. Ordinary (unproven) peer is refused (unadvertised -> capability_unavailable).
        const ordinary = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: daemon.descriptor.endpoint.path,
            auth: { secret: token, dataRootHash: hash },
          },
          clientName: 'ordinary-peer',
          clientVersion: '0',
          definitions: defs,
        });
        try {
          expect(
            ordinary.manifest.has('operations', 'core.managedDelegation.get'),
          ).toBe(false);
          expect(
            ordinary.manifest.has('operations', 'core.managedDelegation.spawn'),
          ).toBe(false);
          await expect(
            ordinary.query('core.managedDelegation.get', {
              scope,
              chatId,
              delegationId: rootDelId,
            }),
          ).rejects.toMatchObject({
            payload: { kind: 'capability_unavailable' },
          });
          await expect(
            ordinary.instruction('core.managedDelegation.spawn', spawnParams),
          ).rejects.toMatchObject({
            payload: { kind: 'capability_unavailable' },
          });
        } finally {
          await ordinary.close();
        }

        // 2. Proven desktop peer WITHOUT a lease is refused (not_found) on all 8 ops.
        const proven = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: daemon.descriptor.endpoint.path,
            auth: { secret: token, dataRootHash: hash },
          },
          desktopPeerProof: (connectionId) =>
            createCanopyDesktopPeerProof(secret, connectionId, hash),
          clientName: 'proven-desktop',
          clientVersion: '0',
          definitions: defs,
        });
        try {
          await expect(
            proven.query('core.managedDelegation.get', {
              scope,
              chatId,
              delegationId: rootDelId,
            }),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
          await expect(
            proven.query('core.managedDelegation.list', { scope, chatId }),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
          await expect(
            proven.query('core.managedDelegation.lifetime.get', {
              scope,
              chatId,
            }),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
          await expect(
            proven.query('core.managedDelegation.models.list', {
              scope,
              chatId,
            }),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
          await expect(
            proven.query('core.managedDelegation.output.read', {
              scope,
              chatId,
              delegationId: rootDelId,
            }),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
          await expect(
            proven.instruction('core.managedDelegation.spawn', spawnParams),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
          await expect(
            proven.instruction('core.managedDelegation.steering.request', {
              message: 'Need direction',
              _meta: { idempotencyKey: 'steer-k1' },
            }),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
          await expect(
            proven.instruction('core.managedDelegation.workspace.manage', {
              scope,
              chatId,
              delegationId: rootDelId,
              operation: 'discard',
              _meta: { idempotencyKey: 'ws-k1' },
            }),
          ).rejects.toMatchObject({ payload: { kind: 'not_found' } });

          // 3. Acquire active lease and exercise all 8 ops.
          await proven.instruction('core.client.lease.acquire', {
            clientInstanceId: 'proven-desktop',
            interfaceKind: 'desktop',
            label: 'Managed delegation 8-op test',
            interactive: false,
            foreground: false,
            renewalIntervalMs: 1000,
            _meta: { idempotencyKey: 'delegation-8op-lease' },
          });

          // 3a. core.managedDelegation.get
          const got = await proven.query('core.managedDelegation.get', {
            scope,
            chatId,
            delegationId: rootDelId,
          });
          expect(got).toMatchObject({
            delegationId: rootDelId,
            status: 'completed',
            finalText: `Done ${rootDelId}`,
          });
          await expect(
            proven.query('core.managedDelegation.get', {
              scope,
              chatId,
              delegationId: foreignDelId,
            }),
          ).rejects.toMatchObject({
            payload: {
              kind: 'not_found',
              code: 'core.managedDelegation.notFound',
            },
          });
          await expect(
            proven.query('core.managedDelegation.get', {
              scope,
              chatId,
              delegationId: '../escape',
            }),
          ).rejects.toMatchObject({
            payload: {
              kind: 'not_found',
              code: 'core.managedDelegation.notFound',
            },
          });

          // 3b. core.managedDelegation.list
          const listed = await proven.query('core.managedDelegation.list', {
            scope,
            chatId,
          });
          expect(listed.items.map((item) => item.delegationId)).toEqual([
            rootDelId,
            childDelId,
          ]);
          expect(listed.nextCursor).toBeNull();
          const subtree = await proven.query('core.managedDelegation.list', {
            scope,
            chatId,
            underDelegationId: rootDelId,
          });
          expect(subtree.items.map((item) => item.delegationId)).toEqual([
            childDelId,
          ]);
          await expect(
            proven.query('core.managedDelegation.list', {
              scope,
              chatId,
              cursor: '999',
            }),
          ).rejects.toMatchObject({
            payload: {
              kind: 'invalid_argument',
              code: 'core.managedDelegation.invalidRequest',
            },
          });

          // 3c. core.managedDelegation.lifetime.get
          const lifetime = await proven.query(
            'core.managedDelegation.lifetime.get',
            { scope, chatId },
          );
          expect(lifetime).toEqual({ used: 3, limit: 2048 });
          await expect(
            proven.query('core.managedDelegation.lifetime.get', {
              scope: { workspaceId: projectId, worktreeId: 'wt-missing' },
              chatId,
            }),
          ).rejects.toMatchObject({
            payload: { kind: 'not_found' },
          });

          // 3d. The 5 agent-turn-only ops answer capability_unavailable with exact messages.
          const expectAgentTurnUnavailable = async (
            promise: Promise<unknown>,
            prefix: string,
          ): Promise<void> => {
            try {
              await promise;
              throw new Error('Expected capability_unavailable');
            } catch (error) {
              expect(error).toBeInstanceOf(CanopyClientError);
              if (!(error instanceof CanopyClientError)) throw error;
              expect(error.payload).toMatchObject({
                kind: 'capability_unavailable',
                message: `${prefix} is made from an agent's own turn; desktop agents use their delegation tools.`,
              });
            }
          };
          await expectAgentTurnUnavailable(
            proven.query('core.managedDelegation.models.list', {
              scope,
              chatId,
            }),
            'Model discovery',
          );
          await expectAgentTurnUnavailable(
            proven.query('core.managedDelegation.output.read', {
              scope,
              chatId,
              delegationId: rootDelId,
            }),
            'A result read',
          );
          await expectAgentTurnUnavailable(
            proven.instruction('core.managedDelegation.spawn', spawnParams),
            'A spawn',
          );
          await expectAgentTurnUnavailable(
            proven.instruction('core.managedDelegation.steering.request', {
              message: 'Need direction',
              _meta: { idempotencyKey: 'steer-k2' },
            }),
            'A steering request',
          );
          await expectAgentTurnUnavailable(
            proven.instruction('core.managedDelegation.workspace.manage', {
              scope,
              chatId,
              delegationId: rootDelId,
              operation: 'discard',
              _meta: { idempotencyKey: 'ws-k2' },
            }),
            'An apply or discard',
          );

          // Verify preferences.json was never modified by any of the 8 ops.
          expect(
            JSON.parse(await readFile(join(root, 'preferences.json'), 'utf8')),
          ).toEqual({
            version: 1,
            preferences: { managedDelegationLifetimeLimit: 2048 },
          });
        } finally {
          await proven.close();
        }
      } finally {
        await daemon.stop('test');
        await rm(root, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it('routes all 8 core.managedDelegation ops through core-daemon on darwin/linux/win32 and keeps main write-free', async () => {
    const query = jest.fn(async (method: string) => {
      if (method === 'core.managedDelegation.get') {
        return { delegationId: 'del-1', status: 'completed' };
      }
      if (method === 'core.managedDelegation.list') {
        return {
          items: [{ delegationId: 'del-1', status: 'completed' }],
          nextCursor: null,
        };
      }
      if (method === 'core.managedDelegation.lifetime.get') {
        return { used: 2, limit: 10 };
      }
      const { CanopyClientError } = await import('@canopy/core-client');
      throw new CanopyClientError({
        kind: 'capability_unavailable',
        message: `${method} unavailable on daemon`,
        retry: { kind: 'never' },
      });
    });
    const instruction = jest.fn(async (method: string) => {
      const { CanopyClientError } = await import('@canopy/core-client');
      throw new CanopyClientError({
        kind: 'capability_unavailable',
        message: `${method} unavailable on daemon`,
        retry: { kind: 'never' },
      });
    });
    const fakeSession = {
      query,
      instruction,
      openStream: jest.fn(),
      signal: new AbortController().signal,
      manifest: { has: (): boolean => true },
    };
    const updatePreferencesFile = jest.fn(() => {
      throw new Error('Main must never write preferences.json for these ops');
    });
    const mocked = [
      '@canopy/core-platform',
      '@canopy/core-runtime/node/agent/session',
      '../../agents/delegation/lifetime-status',
      '../../lib/paths',
      '../../lib/preferences-store',
      '../electron-daemon-access',
      '../electron-daemon-health',
      '../electron-daemon-owner',
    ];
    let platform: 'darwin' | 'linux' | 'win32' = 'win32';
    jest.doMock('@canopy/core-platform', () => ({
      hostPlatformOperatingSystem: (): 'darwin' | 'linux' | 'win32' => platform,
    }));
    jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
      worktreeHasLiveDelegations: (): boolean => false,
    }));
    jest.doMock('../../agents/delegation/lifetime-status', () => ({
      managedDelegationLifetimeStatus: {
        hasRefusals: (): boolean => false,
        track: jest.fn(),
      },
    }));
    jest.doMock('../../lib/paths', () => ({
      isAppManagedChatWorkspace: (): boolean => false,
    }));
    jest.doMock('../../lib/preferences-store', () => ({
      updatePreferencesFile,
    }));
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
        Promise.resolve({ authorityId: 'local-desktop' }),
      getElectronDaemonConnections: (): {
        get: () => Promise<{ client: typeof fakeSession }>;
      } => ({
        get: (): Promise<{ client: typeof fakeSession }> =>
          Promise.resolve({ client: fakeSession }),
      }),
      peekElectronDaemonHost: (): Record<string, never> => ({}),
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): {
        isLatched: () => boolean;
        setConsumerEnabled: jest.Mock;
        noteFallback: jest.Mock;
      } => ({
        isLatched: (): boolean => false,
        setConsumerEnabled: jest.fn(),
        noteFallback: jest.fn(),
      }),
    }));
    jest.doMock('../electron-daemon-owner', () => ({
      daemonOwnerLifetime: (): AbortSignal => new AbortController().signal,
      getDaemonPipelineOwnerClient: (): Promise<never> =>
        Promise.reject(new Error('owner not needed')),
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const { DAEMON_DELEGATION_READ_PLATFORMS } =
          await import('../daemon-delegation-route');
        const { DAEMON_DELEGATION_CONTROL_PLATFORMS } =
          await import('../daemon-delegation-control-route');
        expect(DAEMON_DELEGATION_READ_PLATFORMS).toEqual({
          darwin: true,
          linux: true,
          win32: true,
        });
        expect(DAEMON_DELEGATION_CONTROL_PLATFORMS).toEqual({
          darwin: true,
          linux: true,
          win32: true,
        });

        const { createCoreManagedDelegationAdapter } =
          await import('../core-managed-delegation-adapter');
        const { CanopyOperationError } = await import('@canopy/core-runtime');
        const adapter = createCoreManagedDelegationAdapter();
        type CanopyHandlerContext =
          DelegationControlCoreRuntime.CanopyHandlerContext;
        const makeContext = (
          key: string,
          interfaceKind: 'desktop' | 'mcp' = 'desktop',
        ): CanopyHandlerContext => ({
          requestId: `req-${key}`,
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:1',
            authorityId: 'local-desktop',
            interfaceKind,
            grants: [],
          },
          metadata: { idempotencyKey: key },
          signal: new AbortController().signal,
        });
        const scope = { workspaceId: 'proj-1', worktreeId: 'wt-1' };
        const chatId = 'chat-1';

        for (const hostOs of ['darwin', 'linux', 'win32'] as const) {
          platform = hostOs;
          await expect(
            adapter.queries?.['core.managedDelegation.get']?.(
              { scope, chatId, delegationId: 'del-1' },
              makeContext(`get-${hostOs}`),
            ),
          ).resolves.toEqual({ delegationId: 'del-1', status: 'completed' });
          await expect(
            adapter.queries?.['core.managedDelegation.list']?.(
              { scope, chatId },
              makeContext(`list-${hostOs}`),
            ),
          ).resolves.toEqual({
            items: [{ delegationId: 'del-1', status: 'completed' }],
            nextCursor: null,
          });
          await expect(
            adapter.queries?.['core.managedDelegation.lifetime.get']?.(
              { scope, chatId },
              makeContext(`life-${hostOs}`),
            ),
          ).resolves.toEqual({ used: 2, limit: 10 });
        }

        // MCP caller refused before hitting daemon.
        query.mockClear();
        await expect(
          adapter.queries?.['core.managedDelegation.get']?.(
            { scope, chatId, delegationId: 'del-1' },
            makeContext('mcp-get', 'mcp'),
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        expect(query).not.toHaveBeenCalled();

        // The 5 agent-turn-only ops route to core-daemon and surface its typed error.
        const agentTurnCalls: readonly [string, () => Promise<unknown>][] = [
          [
            'core.managedDelegation.models.list',
            (): Promise<unknown> =>
              Promise.resolve().then(() =>
                adapter.queries?.['core.managedDelegation.models.list']?.(
                  { scope, chatId },
                  makeContext('models'),
                ),
              ),
          ],
          [
            'core.managedDelegation.output.read',
            (): Promise<unknown> =>
              Promise.resolve().then(() =>
                adapter.queries?.['core.managedDelegation.output.read']?.(
                  { scope, chatId, delegationId: 'del-1' },
                  makeContext('output'),
                ),
              ),
          ],
          [
            'core.managedDelegation.spawn',
            (): Promise<unknown> =>
              Promise.resolve().then(() =>
                adapter.instructions?.['core.managedDelegation.spawn']?.(
                  {
                    scope,
                    chatId,
                    modelId: 'sonnet',
                    description: 'd',
                    prompt: 'p',
                    _meta: { idempotencyKey: 'k-spawn' },
                  },
                  makeContext('k-spawn'),
                ),
              ),
          ],
          [
            'core.managedDelegation.steering.request',
            (): Promise<unknown> =>
              Promise.resolve().then(() =>
                adapter.instructions?.[
                  'core.managedDelegation.steering.request'
                ]?.(
                  { message: 'hi', _meta: { idempotencyKey: 'k-steer' } },
                  makeContext('k-steer'),
                ),
              ),
          ],
          [
            'core.managedDelegation.workspace.manage',
            (): Promise<unknown> =>
              Promise.resolve().then(() =>
                adapter.instructions?.[
                  'core.managedDelegation.workspace.manage'
                ]?.(
                  {
                    scope,
                    chatId,
                    delegationId: 'del-1',
                    operation: 'discard',
                    _meta: { idempotencyKey: 'k-ws' },
                  },
                  makeContext('k-ws'),
                ),
              ),
          ],
        ];
        for (const [name, fn] of agentTurnCalls) {
          const call = fn();
          await expect(call).rejects.toBeInstanceOf(CanopyOperationError);
          await expect(call).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              message: `${name} unavailable on daemon`,
            },
          });
        }
        expect(query).toHaveBeenCalledWith(
          'core.managedDelegation.models.list',
          { scope, chatId },
        );
        expect(query).toHaveBeenCalledWith(
          'core.managedDelegation.output.read',
          { scope, chatId, delegationId: 'del-1' },
        );
        expect(instruction).toHaveBeenCalledWith(
          'core.managedDelegation.spawn',
          expect.objectContaining({ scope, chatId, modelId: 'sonnet' }),
        );
        expect(instruction).toHaveBeenCalledWith(
          'core.managedDelegation.steering.request',
          expect.objectContaining({ message: 'hi' }),
        );
        expect(instruction).toHaveBeenCalledWith(
          'core.managedDelegation.workspace.manage',
          expect.objectContaining({
            scope,
            chatId,
            delegationId: 'del-1',
            operation: 'discard',
          }),
        );
        expect(updatePreferencesFile).not.toHaveBeenCalled();
      });
    } finally {
      for (const mod of mocked) {
        forgetDoMock(mod);
      }
    }
  });

  it('preserves schema-valid retryable unavailable outages and missing-worktree not_found through createCanopyDispatcher for get, list, lifetime.get, models.list, and output.read', async () => {
    const coreRuntime = jest.requireActual<typeof DelegationControlCoreRuntime>(
      '@canopy/core-runtime',
    );
    const coreRuntimeErrors = jest.requireActual<
      typeof CoreRuntimeErrorsModule
    >('@canopy/core-runtime/runtime/errors');
    const coreClient = jest.requireActual<typeof ArchiveListCoreClient>(
      '@canopy/core-client',
    );

    let latched = false;
    let filesContextImpl: () => Promise<{ authorityId: string }> = () =>
      Promise.resolve({ authorityId: 'local-desktop' });
    let queryImpl: (method: string, params: unknown) => Promise<unknown> = () =>
      Promise.reject(new Error('unexpected daemon query'));
    const mockNoteFallback = jest.fn();
    const mockTrack = jest.fn();
    const fakeSession = {
      query: (method: string, params: unknown): Promise<unknown> =>
        queryImpl(method, params),
      instruction: jest.fn(),
      openStream: jest.fn(),
      signal: new AbortController().signal,
      manifest: { has: (): boolean => true },
    };

    const mocked = [
      '@canopy/core-runtime',
      '@canopy/core-runtime/runtime/errors',
      '@canopy/core-client',
      '@canopy/core-platform',
      '@canopy/core-runtime/node/agent/session',
      '../../agents/delegation/lifetime-status',
      '../../lib/paths',
      '../electron-daemon-access',
      '../electron-daemon-health',
      '../electron-daemon-owner',
    ];
    jest.doMock('@canopy/core-runtime', () => coreRuntime);
    jest.doMock('@canopy/core-runtime/runtime/errors', () => coreRuntimeErrors);
    jest.doMock('@canopy/core-client', () => coreClient);
    let currentPlatform: 'darwin' | 'linux' | 'win32' = 'darwin';
    jest.doMock('@canopy/core-platform', () => ({
      hostPlatformOperatingSystem: (): 'darwin' | 'linux' | 'win32' =>
        currentPlatform,
    }));
    jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
      worktreeHasLiveDelegations: (): boolean => false,
    }));
    jest.doMock('../../agents/delegation/lifetime-status', () => ({
      managedDelegationLifetimeStatus: {
        hasRefusals: (): boolean => false,
        track: mockTrack,
      },
    }));
    jest.doMock('../../lib/paths', () => ({
      isAppManagedChatWorkspace: (): boolean => false,
    }));
    const actualDaemonAccess = jest.requireActual<object>(
      '../electron-daemon-access',
    );
    jest.doMock('../electron-daemon-access', () => ({
      ...actualDaemonAccess,
      getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
        filesContextImpl(),
      getElectronDaemonConnections: (): {
        get: () => Promise<{ client: typeof fakeSession }>;
      } => ({
        get: (): Promise<{ client: typeof fakeSession }> =>
          Promise.resolve({ client: fakeSession }),
      }),
      peekElectronDaemonHost: (): Record<string, never> => ({}),
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): {
        isLatched: () => boolean;
        setConsumerEnabled: jest.Mock;
        noteFallback: jest.Mock;
      } => ({
        isLatched: (): boolean => latched,
        setConsumerEnabled: jest.fn(),
        noteFallback: mockNoteFallback,
      }),
    }));
    jest.doMock('../electron-daemon-owner', () => ({
      daemonOwnerLifetime: (): AbortSignal => new AbortController().signal,
      getDaemonPipelineOwnerClient: (): Promise<never> =>
        Promise.reject(new Error('owner not needed')),
    }));

    try {
      await jest.isolateModulesAsync(async () => {
        const { LOCAL_DESKTOP_AUTHORITY_ID } =
          await import('../desktop-runtime-identity');
        const { createCoreManagedDelegationAdapter } =
          await import('../core-managed-delegation-adapter');
        const adapter = createCoreManagedDelegationAdapter();
        const getHandler = adapter.queries?.['core.managedDelegation.get'];
        const listHandler = adapter.queries?.['core.managedDelegation.list'];
        const lifetimeGetHandler =
          adapter.queries?.['core.managedDelegation.lifetime.get'];
        const modelsListHandler =
          adapter.queries?.['core.managedDelegation.models.list'];
        const outputReadHandler =
          adapter.queries?.['core.managedDelegation.output.read'];
        if (
          !getHandler ||
          !listHandler ||
          !lifetimeGetHandler ||
          !modelsListHandler ||
          !outputReadHandler
        ) {
          throw new Error('Missing managedDelegation query handlers');
        }

        const dispatcher = coreRuntime.createCanopyDispatcher({
          profile: 'core+worker',
          definitions: {
            queries: protocol.CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
            instructions: {},
            streams: {},
          },
          handlers: {
            queries: {
              'core.managedDelegation.get': getHandler,
              'core.managedDelegation.list': listHandler,
              'core.managedDelegation.lifetime.get': lifetimeGetHandler,
              'core.managedDelegation.models.list': modelsListHandler,
              'core.managedDelegation.output.read': outputReadHandler,
            },
            instructions: {},
            streams: {},
          },
        });

        const caller = {
          principalId: 'local-desktop-renderer:main',
          clientInstanceId:
            'renderer-relay:00000000-0000-4000-8000-000000000004',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop' as const,
          grants: [protocol.MANAGED_DELEGATION_GRANTS.read],
        };
        const scope = { workspaceId: 'proj-outage', worktreeId: 'wt-outage' };
        const chatId = 'chat-outage';
        const delegationId = '11111111-1111-4111-8111-111111111109';

        const expectSchemaValidUnavailable = async (
          promise: Promise<unknown>,
        ): Promise<void> => {
          try {
            await promise;
            throw new Error('Expected unavailable outage error');
          } catch (error) {
            expect(error).toBeInstanceOf(coreRuntime.CanopyOperationError);
            if (!(error instanceof coreRuntime.CanopyOperationError)) {
              throw error;
            }
            expect(error.payload).toEqual({
              kind: 'unavailable',
              message:
                "The app's background service is unavailable. Try again in a moment.",
              retry: { kind: 'same_request' },
            });
            expect(
              protocol.ManagedDelegationQueryErrorSchema.safeParse(
                error.payload,
              ).success,
            ).toBe(true);
          }
        };

        // 1. Latched daemon, unreachable daemon, and both control-plane lease
        // refusals (pre-admission and in-flight expiry) preserve schema-valid
        // retryable `unavailable` through the dispatcher for all 3 reads.
        const outageCases: readonly {
          readonly name: string;
          readonly setup: () => void;
        }[] = [
          {
            name: 'latched',
            setup: (): void => {
              latched = true;
              filesContextImpl = (): Promise<{ authorityId: string }> =>
                Promise.resolve({ authorityId: 'local-desktop' });
              queryImpl = (): Promise<unknown> =>
                Promise.reject(new Error('unexpected query while latched'));
            },
          },
          {
            name: 'unreachable',
            setup: (): void => {
              latched = false;
              filesContextImpl = (): Promise<{ authorityId: string }> =>
                Promise.reject(new Error('daemon offline'));
              queryImpl = (): Promise<unknown> =>
                Promise.reject(new Error('unexpected query while unreachable'));
            },
          },
          {
            name: 'lapsed_lease',
            setup: (): void => {
              latched = false;
              filesContextImpl = (): Promise<{ authorityId: string }> =>
                Promise.resolve({ authorityId: 'local-desktop' });
              queryImpl = (): Promise<unknown> =>
                Promise.reject(
                  new coreClient.CanopyClientError({
                    kind: 'not_found',
                    message: coreRuntimeErrors.DAEMON_LEASE_REQUIRED_MESSAGE,
                    retry: { kind: 'never' },
                  }),
                );
            },
          },
          {
            name: 'expired_lease_in_flight',
            setup: (): void => {
              latched = false;
              filesContextImpl = (): Promise<{ authorityId: string }> =>
                Promise.resolve({ authorityId: 'local-desktop' });
              queryImpl = (): Promise<unknown> =>
                Promise.reject(
                  new coreClient.CanopyClientError({
                    kind: 'not_found',
                    message: 'The client lease expired.',
                    retry: { kind: 'never' },
                  }),
                );
            },
          },
        ];

        for (const outage of outageCases) {
          currentPlatform = 'darwin';
          mockNoteFallback.mockClear();
          outage.setup();
          await expectSchemaValidUnavailable(
            dispatcher.query(
              'core.managedDelegation.get',
              { scope, chatId, delegationId },
              { caller },
            ),
          );
          await expectSchemaValidUnavailable(
            dispatcher.query(
              'core.managedDelegation.list',
              { scope, chatId },
              { caller },
            ),
          );
          await expectSchemaValidUnavailable(
            dispatcher.query(
              'core.managedDelegation.lifetime.get',
              { scope, chatId },
              { caller },
            ),
          );
          for (const platform of ['darwin', 'linux', 'win32'] as const) {
            currentPlatform = platform;
            await expectSchemaValidUnavailable(
              dispatcher.query(
                'core.managedDelegation.models.list',
                { scope, chatId },
                { caller },
              ),
            );
            await expectSchemaValidUnavailable(
              dispatcher.query(
                'core.managedDelegation.output.read',
                { scope, chatId, delegationId },
                { caller },
              ),
            );
          }
          currentPlatform = 'darwin';
          if (outage.name === 'unreachable') {
            expect(mockNoteFallback).toHaveBeenCalledTimes(9);
          }
        }

        // 2. Missing worktree on lifetime.get preserves its terminal not_found
        // instead of being misclassified as a lapsed lease / background outage.
        latched = false;
        filesContextImpl = (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'local-desktop' });
        queryImpl = (): Promise<unknown> =>
          Promise.reject(
            new coreClient.CanopyClientError({
              kind: 'not_found',
              message: 'The worktree is not available.',
              retry: { kind: 'never' },
            }),
          );
        await expect(
          dispatcher.query(
            'core.managedDelegation.lifetime.get',
            { scope, chatId },
            { caller },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'not_found',
            message: 'The worktree is not available.',
            retry: { kind: 'never' },
          },
        });

        // 3. Domain core.managedDelegation.notFound on get survives unchanged.
        queryImpl = (): Promise<unknown> =>
          Promise.reject(
            new coreClient.CanopyClientError({
              kind: 'not_found',
              code: 'core.managedDelegation.notFound',
              message: 'The delegation was not found in this chat.',
              retry: { kind: 'never' },
            }),
          );
        await expect(
          dispatcher.query(
            'core.managedDelegation.get',
            { scope, chatId, delegationId },
            { caller },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'not_found',
            code: 'core.managedDelegation.notFound',
            message: 'The delegation was not found in this chat.',
            retry: { kind: 'never' },
          },
        });

        // 4. In-flight lease expiry restores in-process fallback for isolated
        // worktree summary and changes reads.
        const {
          readDelegationChangesInDaemon,
          readDelegationWorktreeSummaryInDaemon,
        } = await import('../daemon-delegation-route');
        queryImpl = (): Promise<unknown> =>
          Promise.reject(
            new coreClient.CanopyClientError({
              kind: 'not_found',
              message: 'The client lease expired.',
              retry: { kind: 'never' },
            }),
          );
        const revisionParams = {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          delegationId,
          revision: 'a'.repeat(40),
        };
        const fallbackSummary = {
          ok: false as const,
          error: 'in-process-summary',
        };
        const fallbackChanges = {
          ok: false as const,
          error: 'in-process-changes',
        };
        const localSummary = jest.fn(() => Promise.resolve(fallbackSummary));
        const localChanges = jest.fn(() => Promise.resolve(fallbackChanges));
        await expect(
          readDelegationWorktreeSummaryInDaemon(revisionParams, localSummary),
        ).resolves.toEqual(fallbackSummary);
        await expect(
          readDelegationChangesInDaemon(revisionParams, localChanges),
        ).resolves.toEqual(fallbackChanges);
        expect(localSummary).toHaveBeenCalledTimes(1);
        expect(localChanges).toHaveBeenCalledTimes(1);
      });
    } finally {
      for (const mod of mocked) {
        forgetDoMock(mod);
      }
    }
  });
});

describe('cost index stream recovery (CAN-9905)', () => {
  it('starts on the first watch and invalidates open scopes on every attach without another turn', async () => {
    let attach = (): void => {
      throw new Error('No stream');
    };
    const follow = jest.fn((handlers: { onAttached: () => void }) => {
      attach = handlers.onAttached;
      return (): void => undefined;
    });
    const forward = jest.fn().mockResolvedValue({});
    // The earlier archive suite cached a route mock with only onCostDaemon.
    jest.resetModules();
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../lib/daemon-cost-read-route', () => ({
          followCostUpdatesOnDaemon: follow,
          onCostDaemon: forward,
        }));
        const events = await import('../../cost-index/events');
        const update = jest.fn();
        events.onCostUpdated(update);
        const first = {
          kind: 'entry',
          projectId: 'ws',
          worktreeId: 'task',
        } as const;
        const second = {
          kind: 'retained',
          projectId: 'ws',
          containerId: 'archive',
        } as const;
        events.watchCostScope(1, first);
        expect(follow).toHaveBeenCalledTimes(1);
        events.watchCostScope(2, first);
        events.watchCostScope(2, second);
        events.startCostUpdates();
        expect(follow).toHaveBeenCalledTimes(1);
        attach();
        expect(update).toHaveBeenCalledWith({
          scopes: [first, second],
          revision: 0,
        });
        events.dropCostScopeWatches(2);
        forward.mockClear();
        attach();
        expect(forward).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenLastCalledWith({
          scopes: [first],
          revision: 0,
        });
        events.unwatchCostScope(1, first);
        attach();
        expect(update).toHaveBeenCalledTimes(2);
        events.resetCostEventsForTest();
      });
    } finally {
      forgetDoMock('../../lib/daemon-cost-read-route');
    }
  });

  it('recovers a retained Cost view mounted through the production view store on reattach', async () => {
    let attach = (): void => {
      throw new Error('No stream');
    };
    const follow = jest.fn((handlers: { onAttached: () => void }) => {
      attach = handlers.onAttached;
      return (): void => undefined;
    });
    const forward = jest.fn().mockResolvedValue({});
    jest.resetModules();
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../lib/daemon-cost-read-route', () => ({
          followCostUpdatesOnDaemon: follow,
          onCostDaemon: forward,
        }));
        const events = await import('../../cost-index/events');
        const { createCostScopeStore } = await import('@canopy/app-state/cost');
        const retained = {
          kind: 'retained',
          projectId: 'ws',
          containerId: 'archive',
        } as const;
        const value = { updatedAt: '2026-12-13T00:00:00.000Z' };
        const getScope = jest
          .fn()
          .mockResolvedValueOnce({
            status: 'error',
            reason: 'UNKNOWN',
            message: 'The daemon restarted.',
          })
          .mockResolvedValue({ status: 'ok', value });
        const refresh = jest.fn();
        const windowId = 7;
        // The renderer's IPC client: watch/unwatch reach main's watch map for
        // this window, and main's cost:updated broadcast reaches the store.
        const client = {
          getScope,
          getChat: jest.fn(),
          getPipelineRun: jest.fn(),
          refresh,
          watchScope: (scope: CostReadView.CostScopeRef): (() => void) => {
            events.watchCostScope(windowId, scope);
            return (): void => events.unwatchCostScope(windowId, scope);
          },
          subscribeUpdates: (
            handler: (event: CostReadView.CostUpdatedEvent) => void,
          ): (() => void) => events.onCostUpdated(handler),
        } as unknown as Parameters<typeof createCostScopeStore>[0];
        const store = createCostScopeStore(client, retained);
        const release = store.getState().attach();
        for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
        expect(store.getState().status).toBe('problem');
        expect(events.isCostScopeWatched(retained)).toBe(true);
        events.startCostUpdates();
        attach();
        for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
        expect(getScope).toHaveBeenCalledTimes(2);
        expect(store.getState().status).toBe('ready');
        expect(store.getState().value).toEqual(value);
        // Retained scopes stay read-only: no backend refresh is requested.
        expect(refresh).not.toHaveBeenCalled();
        release();
        expect(events.isCostScopeWatched(retained)).toBe(false);
        events.resetCostEventsForTest();
      });
    } finally {
      forgetDoMock('../../lib/daemon-cost-read-route');
    }
  });
});

it('keeps the cost IPC and retention adapters on the daemon with no main store (CAN-9905)', async () => {
  const { readFile, readdir } =
    jest.requireActual<typeof CostReadNodeFs>('node:fs/promises');
  const pathModule = jest.requireActual<typeof CostReadNodePath>('node:path');
  const main = pathModule.join(__dirname, '../..');
  const ipc = await readFile(pathModule.join(main, 'ipc/cost.ts'), 'utf8');
  const events = await readFile(
    pathModule.join(main, 'cost-index/events.ts'),
    'utf8',
  );
  const route = await readFile(
    pathModule.join(main, 'lib/daemon-cost-read-route.ts'),
    'utf8',
  );
  for (const [channel, operation] of [
    ['IPC_CHANNELS.costGetScope', 'core.cost.scope.get'],
    ['IPC_CHANNELS.costGetChat', 'core.cost.chat.get'],
    ['IPC_CHANNELS.costGetPipelineRun', 'core.cost.pipelineRun.get'],
    ['IPC_CHANNELS.costRefresh', 'core.cost.index.refresh'],
  ] as const) {
    expect(ipc).toContain(channel);
    expect(ipc).toContain(operation);
    expect(route).toContain(operation);
  }
  expect(ipc).toContain('IPC_CHANNELS.costWatchScope');
  expect(ipc).toContain('watchManager.watch');
  expect(events).toContain('core.cost.scope.watch');
  expect(ipc).toContain('IPC_CHANNELS.costUnwatchScope');
  expect(events).toContain('core.cost.scope.unwatch');
  expect(ipc).toContain('IPC_CHANNELS.costUpdated');
  expect(route).toContain('core.cost.updates');
  const bootstrap = await readFile(
    pathModule.join(main, 'cost-index/bootstrap.ts'),
    'utf8',
  );
  expect(bootstrap).toContain('registerCostRetentionGuard');
  expect(bootstrap).toContain('core.cost.auditDay.seal');
  expect(bootstrap).toContain('scheduleCostIndexStartup');
  const lifecycle = await readFile(
    pathModule.join(main, 'cost-index/lifecycle.ts'),
    'utf8',
  );
  expect(lifecycle).toContain('core.cost.retained.get');
  const files = await readdir(pathModule.join(main, 'cost-index'));
  expect(files).not.toContain('store.ts');
  for (const name of files.filter((file) => file.endsWith('.ts'))) {
    expect(
      await readFile(pathModule.join(main, 'cost-index', name), 'utf8'),
    ).not.toMatch(/node:fs|cost-index\/(?:store|persistence)/);
  }
});

describe('chat search index writes on core-daemon (CAN-9199 B1)', () => {
  const {
    DAEMON_SEARCH_INDEX_PLATFORMS,
    daemonSearchIndexForwarder,
    daemonWritesChatSearchIndex,
  } = jest.requireActual<typeof SearchIndexRouteModule>(
    '../daemon-search-index-route',
  );
  // Load the service while the describe is collected: earlier suites call
  // jest.resetModules(), so a load inside the test pulls its whole module
  // graph cold, which can take longer than the 5 s test budget on a busy
  // CI runner.
  const { ChatSearchService } = jest.requireActual<
    typeof ChatSearchServiceModule
  >('../../chat-search/service');
  const { STORAGE_OWNERSHIP } = jest.requireActual<
    typeof StorageOwnershipModule
  >('@canopy/core-runtime/storage');
  const daemonRows = STORAGE_OWNERSHIP.map(
    (row): StorageOwnershipModule.StorageOwnershipRow =>
      row.id === 'chat_search_index'
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row,
  );
  const settle = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));

  it('selects core-daemon as the writer on macOS, Linux and Windows only where the rows do', () => {
    expect(DAEMON_SEARCH_INDEX_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    for (const os of ['darwin', 'linux', 'win32'] as const) {
      expect(daemonWritesChatSearchIndex(STORAGE_OWNERSHIP, os)).toBe(false);
      expect(daemonWritesChatSearchIndex(daemonRows, os)).toBe(true);
    }
    expect(daemonWritesChatSearchIndex(daemonRows, null)).toBe(false);
  });

  it('sends each write once, never retries a failed one, and sends nothing while main writes its own index', async () => {
    const send = jest.fn().mockRejectedValue(new Error('daemon down'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        daemonSearchIndexForwarder(send, () => false)(
          'core.search.index.delete',
          { workspaceId: 'ws-1' },
        ),
      ).toBe(false);
      expect(send).not.toHaveBeenCalled();
      const params = {
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
        sources: ['plan' as const],
      };
      expect(
        daemonSearchIndexForwarder(send, () => true)(
          'core.search.index.refresh',
          params,
        ),
      ).toBe(true);
      await settle();
      expect(send.mock.calls).toEqual([['core.search.index.refresh', params]]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('main forwards plans writes and deletions and never opens its own index', async () => {
    const sent: unknown[] = [];
    const daemonOwned = (): never => {
      throw new Error('daemon_owned');
    };
    const service = new ChatSearchService({
      daemonIndexForwarder: (operation, params): boolean => {
        sent.push([operation, params]);
        return true;
      },
      indexerFactory: daemonOwned,
      threadedIndexerFactory: daemonOwned,
      broadcastUpdated: (): void => {},
      debounceMs: 0,
    });
    try {
      service.indexWorktreePlans('ws-1', 'wt-1', []);
      await service.deleteWorktreeDocs('ws-1', 'wt-1');
      await service.deleteWorkspaceDocs('ws-1');
      await settle();
      expect(sent).toEqual([
        [
          'core.search.index.refresh',
          { workspaceId: 'ws-1', worktreeId: 'wt-1', sources: ['plan'] },
        ],
        [
          'core.search.index.delete',
          { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        ],
        ['core.search.index.delete', { workspaceId: 'ws-1' }],
      ]);
    } finally {
      await service.close();
    }
  });
});

// CAN-9909 P4a: Codex reconstruction seeds through core-daemon.
registerDaemonCodexSeedRouteSuite();

// CAN-9909 W-a1': Claude worker runtime folders through core-daemon.
registerDaemonClaudeWorkerRuntimeRouteSuite();
registerDaemonChatPluginRouteSuite();
registerDaemonClaudeWorkerRunnerRouteSuite();

// CAN-9909: delegated command output spools through core-daemon.
registerDaemonCommandSpoolRouteSuite();

// CAN-9909: provider-usage monotonic fencing and source-timeout recovery.
registerDaemonProviderUsageFollowupSuite();

// Kept last in the file: it mocks the Cloud config and Settings modules.
// CAN-9905: a candidate Cloud API key validates on core-daemon when its Cloud
// is main's own, and the daemon's account status maps back to the Settings
// status main's probe builds (CAN-8608). Anything else probes in main.
describe('Cloud key validate route (CAN-9905)', () => {
  const BASE = 'https://cloud.example.test';
  const get = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const filesContext = jest.fn<Promise<unknown>, []>();
  const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
  const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
  // Main's key resolution (ipc/settings.ts): the candidate, else the stored key.
  const resolveKey = jest.fn<Promise<unknown>, [string | undefined]>();
  let routeSelected = true;
  let latched = false;
  let anotherBuild = false;
  // The validate revision the daemon advertises; undefined is develop's PR1.
  let revision: number | undefined = 2;
  let cloud: string | null = BASE;
  let offered = new Set([
    'core.integration.cloudAccount.endpoint.get',
    'core.integration.credential.validate',
  ]);
  let adapter: typeof CoreIntegrationAdapterModule;
  let route: typeof CloudKeyValidateRouteModule;
  let validateThroughCore: typeof CredentialValidateDispatchModule.validateCanopyCloudApiKeyThroughCore;
  let createDispatcher: typeof DelegationControlCoreRuntime.createCanopyDispatcher;
  let CORE_INSTRUCTIONS: typeof ProtocolCanopyCoreModule.CORE_INTEGRATION_INSTRUCTIONS;
  const STORED_KEY = 'csk_stored';
  const UNAVAILABLE = { authenticated: false, error: 'check unavailable' };
  const NO_CLOUD = { authenticated: false, error: 'no Cloud' };

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: unknown, signal: unknown) => get(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> => filesContext(),
        isAdmittedAnotherBuildDaemon: (): boolean => anotherBuild,
      }));
      jest.doMock('../electron-daemon-runtime-client', () => ({
        ...jest.requireActual<object>('../electron-daemon-runtime-client'),
        getDaemonDomainRoute: (): unknown => (routeSelected ? {} : null),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        ...jest.requireActual<object>('../electron-daemon-health'),
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => latched,
        }),
      }));
      jest.doMock('../../canopy-cloud/config', () => ({
        ...jest.requireActual<object>('../../canopy-cloud/config'),
        getCanopyCloudBaseUrl: (): string => {
          if (cloud === null) throw new Error('no Cloud');
          return cloud;
        },
      }));
      jest.doMock('../../ipc/settings', () => ({
        resolveCanopyCloudKeyForDaemonProbe: (
          secret: string | undefined,
        ): Promise<unknown> => resolveKey(secret),
        canopyCloudKeyCheckUnavailableStatus: (): unknown => UNAVAILABLE,
      }));
      ({ createCanopyDispatcher: createDispatcher } =
        await import('@canopy/core-runtime'));
      ({ CORE_INTEGRATION_INSTRUCTIONS: CORE_INSTRUCTIONS } =
        await import('@canopy/protocol/canopy-core'));
      adapter = await import('../core-integration-adapter');
      route =
        await import('../../canopy-cloud/daemon-cloud-key-validate-route');
      ({ validateCanopyCloudApiKeyThroughCore: validateThroughCore } =
        await import('../credential-validate-dispatch'));
    });
  });
  afterAll(() => {
    for (const path of [
      '../electron-daemon-access',
      '../electron-daemon-runtime-client',
      '../electron-daemon-health',
      '../../canopy-cloud/config',
      '../../ipc/settings',
    ])
      jest.dontMock(path);
  });
  function reset(): void {
    routeSelected = true;
    latched = false;
    anotherBuild = false;
    revision = 2;
    cloud = BASE;
    offered = new Set([
      'core.integration.cloudAccount.endpoint.get',
      'core.integration.credential.validate',
    ]);
    filesContext.mockReset().mockResolvedValue({ authorityId: 'local' });
    query.mockReset().mockResolvedValue({ baseUrl: `${BASE}/` });
    instruction.mockReset();
    get.mockReset().mockResolvedValue({
      client: {
        manifest: {
          has: (_kind: string, name: string) => offered.has(name),
          get schemaRevisions(): ReadonlyMap<string, number> {
            return new Map(
              revision === undefined
                ? []
                : [['core.integration.credential.validate', revision]],
            );
          },
        },
        query,
        instruction,
      },
    });
    resolveKey.mockReset().mockImplementation((secret) =>
      Promise.resolve(
        cloud === null
          ? {
              kind: 'answer',
              legacy: NO_CLOUD,
              outcome: { kind: 'not-configured', cause: new Error('no') },
            }
          : { kind: 'key', apiKey: secret ?? STORED_KEY, expected: cloud },
      ),
    );
  }
  beforeEach(reset);
  afterEach(() => {
    jest.useRealTimers();
  });

  // The real desktop core.integration handler behind a core dispatcher.
  function coreDispatcher(): CoreIntegrationAdapterModule.CoreIntegrationDispatcher {
    return createDispatcher({
      profile: 'core',
      definitions: {
        queries: {},
        instructions: {
          'core.integration.credential.validate':
            CORE_INSTRUCTIONS['core.integration.credential.validate'],
        },
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'core.integration.credential.validate':
            adapter.createCoreIntegrationAdapter().instructions[
              'core.integration.credential.validate'
            ],
        },
        streams: {},
      },
    });
  }

  // The Settings projection over that handler.
  function validate(secret: string | undefined): Promise<unknown> {
    const dispatcher = coreDispatcher();
    return validateThroughCore(
      {
        dispatcher: () => dispatcher,
        caller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'renderer:settings',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: [],
        }),
      },
      secret,
      () => Promise.reject(new Error('over-cap legacy path not expected')),
    );
  }

  it('maps an authenticated daemon answer to main status, field for field and in order', async () => {
    const snapshot = {
      personalOrganizationId: 'p1',
      organizations: [
        { id: 'o1', name: 'Org', createdAt: 'c', updatedAt: 'u' },
      ],
      organizationsRefreshed: true,
      teams: [],
      enforcedSettings: [],
      modelGatewayEnforcementUnavailable: false,
      orgBillingStates: [],
    };
    instruction.mockResolvedValueOnce({
      valid: true,
      missingCapabilities: ['teams-v1'],
      cloudStatus: {
        capabilities: ['pipelines-crud-v1', 'account-v1', 'organizations-v1'],
        account: { id: 'u1', email: 'ada@example.test' },
        snapshot,
        error: 'Canopy Cloud is missing required capabilities: teams-v1',
      },
    });
    const status = await validate('csk_candidate');
    // The shape main's probe returns: {...snapshot, authenticated, missingCapabilities, account, error}.
    const expected = {
      capabilities: ['pipelines-crud-v1', 'account-v1', 'organizations-v1'],
      ...snapshot,
      authenticated: true,
      missingCapabilities: ['teams-v1'],
      account: { id: 'u1', email: 'ada@example.test' },
      error: 'Canopy Cloud is missing required capabilities: teams-v1',
    };
    expect(status).toEqual(expected);
    expect(Object.keys(status as object)).toEqual(Object.keys(expected));
    expect(resolveKey).toHaveBeenCalledWith('csk_candidate');
    expect(get).toHaveBeenCalledWith(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:cloud-key-validate',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.integration.read', 'core.integration.write'],
      },
      expect.any(AbortSignal),
    );
    expect(instruction.mock.calls[0]?.slice(0, 2)).toEqual([
      'core.integration.credential.validate',
      {
        credentialKind: 'canopyCloud.apiKey',
        secret: 'csk_candidate',
        includeCloudStatus: true,
      },
    ]);
  });

  it('maps a rich account back exactly as main builds it from the same response', async () => {
    const { parseCanopyAccountSnapshot } =
      await import('@canopy/protocol/canopy-server/account-snapshot');
    const { CanopyCloudCredentialStatusSchema } =
      await import('@canopy/protocol/canopy-core');
    const payload = {
      account: { id: 'u1', email: 'ada@example.test', role: 'USER' },
      capabilities: [
        'pipelines-crud-v1',
        'account-v1',
        'organizations-v1',
        'teams-v1',
      ],
      personalOrganizationId: '6f1c2a8e-1d2b-4c3d-8e9f-0a1b2c3d4e5f',
      organizations: [
        {
          id: 'o1',
          name: 'Org',
          role: 'OWNER',
          createdAt: 'c',
          updatedAt: 'u',
          memberCount: 3,
        },
      ],
      teams: [
        {
          id: 't1',
          name: 'Team',
          organization: {
            id: 'o1',
            name: 'Org',
            createdAt: 'c',
            updatedAt: 'u',
          },
          createdAt: 'c',
          updatedAt: 'u',
        },
      ],
      enforcedSettings: [
        {
          organizationId: 'o1',
          organizationName: 'Org',
          policies: [
            {
              kind: 'telemetry-sync',
              scopes: { transcripts: true, plans: false, metadata: true },
            },
          ],
        },
      ],
      orgBillingStates: [
        { organizationId: 'o1', organizationName: 'Org', teamsEntitled: true },
      ],
      memorySearchOrganizationExternalIds: [
        '6f1c2a8e-1d2b-4c3d-8e9f-0a1b2c3d4e5f',
      ],
    };
    // Main's own status for this response (ipc/settings.ts probe).
    const parsed = parseCanopyAccountSnapshot(payload, []);
    const main = {
      ...parsed,
      authenticated: true,
      missingCapabilities: [],
      account: payload.account,
      error: null,
    };
    // The daemon's wire status for it, through the strict result schema.
    const { capabilities, ...snapshot } = parsed;
    const wire = CanopyCloudCredentialStatusSchema.parse(
      JSON.parse(
        JSON.stringify({
          capabilities,
          account: payload.account,
          snapshot,
          error: null,
        }),
      ),
    );
    const mapped = adapter.legacyCloudStatus({ valid: true }, wire);
    expect(mapped).toEqual(main);
    expect(JSON.stringify(mapped)).toBe(JSON.stringify(main));
  });

  it('keeps credentialRejected for a 401 and the empty lists of a failure', async () => {
    instruction.mockResolvedValueOnce({
      valid: false,
      errorKind: 'unauthorized',
      cloudStatus: {
        capabilities: ['account-v1'],
        account: null,
        credentialRejected: true,
        error: 'Invalid API key',
      },
    });
    const status = await validate('csk_bad');
    const expected = {
      credentialRejected: true,
      authenticated: false,
      capabilities: ['account-v1'],
      missingCapabilities: [
        'pipelines-crud-v1',
        'organizations-v1',
        'teams-v1',
      ],
      account: null,
      organizations: [],
      teams: [],
      error: 'Invalid API key',
    };
    expect(status).toEqual(expected);
    expect(Object.keys(status as object)).toEqual(Object.keys(expected));
  });

  it('sends the stored key main resolves to the daemon, as it does a candidate', async () => {
    instruction.mockResolvedValueOnce({
      valid: false,
      errorKind: 'unauthorized',
      cloudStatus: {
        capabilities: [],
        account: null,
        credentialRejected: true,
        error: 'Invalid API key',
      },
    });
    const status = (await validate(undefined)) as { error: string };
    expect(status.error).toBe('Invalid API key');
    expect(resolveKey).toHaveBeenCalledWith(undefined);
    expect(instruction.mock.calls[0]?.slice(0, 2)).toEqual([
      'core.integration.credential.validate',
      {
        credentialKind: 'canopyCloud.apiKey',
        secret: STORED_KEY,
        includeCloudStatus: true,
      },
    ]);
  });

  it('answers what needs no request in main, without the daemon', async () => {
    cloud = null;
    await expect(validate('k')).resolves.toEqual(NO_CLOUD);
    expect(get).not.toHaveBeenCalled();
    expect(instruction).not.toHaveBeenCalled();
  });

  it('reports the check unavailable, after only the calls each case reaches, and never probes in main', async () => {
    const down = (): Promise<never> => Promise.reject(new Error('down'));
    // [label, arrange, secret, endpoint reads, validate calls]
    const cases: [string, () => void, string | undefined, number, number][] = [
      ['route off', () => void (routeSelected = false), 'k', 0, 0],
      ['latched health', () => void (latched = true), 'k', 0, 0],
      ['files outage', () => filesContext.mockImplementation(down), 'k', 0, 0],
      ['session outage', () => get.mockImplementation(down), 'k', 0, 0],
      ['another build', () => void (anotherBuild = true), 'k', 0, 0],
      ['no validate revision', () => void (revision = undefined), 'k', 0, 0],
      ['validate revision 1', () => void (revision = 1), 'k', 0, 0],
      [
        'endpoint not offered',
        () => offered.delete('core.integration.cloudAccount.endpoint.get'),
        'k',
        0,
        0,
      ],
      [
        'validate not offered',
        () => offered.delete('core.integration.credential.validate'),
        'k',
        0,
        0,
      ],
      ['endpoint refused', () => query.mockImplementation(down), 'k', 1, 0],
      [
        'another Cloud',
        () => query.mockResolvedValue({ baseUrl: 'https://other.test' }),
        'k',
        1,
        0,
      ],
      [
        'validate refused',
        () => instruction.mockImplementation(down),
        'k',
        1,
        1,
      ],
      [
        'no status',
        () => instruction.mockResolvedValue({ valid: true }),
        'k',
        1,
        1,
      ],
      [
        'success without snapshot',
        () =>
          instruction.mockResolvedValue({
            valid: true,
            cloudStatus: { capabilities: [], account: null, error: null },
          }),
        'k',
        1,
        1,
      ],
    ];
    for (const [label, arrange, secret, reads, sends] of cases) {
      reset();
      arrange();
      await expect(validate(secret)).resolves.toEqual(UNAVAILABLE);
      expect([
        label,
        resolveKey.mock.calls.length,
        query.mock.calls.length,
        instruction.mock.calls.length,
      ]).toEqual([label, 1, reads, sends]);
    }
  });

  it('never sends the key to a same-build daemon whose manifest predates the fixed refusal text', async () => {
    // A dev restart can reattach to a daemon built from develop (PR1): same
    // version stamp, both operations offered, but no validate revision 2.
    revision = undefined;
    const answer = await route.validateCanopyCloudApiKeyInDaemon(
      BASE,
      'csk_candidate',
      new AbortController().signal,
    );
    expect(answer).toEqual({ unavailable: 'not_offered' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
    expect(instruction).not.toHaveBeenCalled();
    // Settings reports the check unavailable; main never probes the key.
    reset();
    revision = undefined;
    await expect(validate('csk_candidate')).resolves.toEqual(UNAVAILABLE);
    expect(instruction).not.toHaveBeenCalled();
    expect(
      JSON.stringify([query.mock.calls, instruction.mock.calls]),
    ).not.toContain('csk_candidate');
  });

  it('reports the check unavailable when attaching to the daemon outlasts the deadline', async () => {
    jest.useFakeTimers();
    get.mockImplementation(() => new Promise<never>(() => undefined));
    let answered = false;
    const settled = validate('k').finally(() => {
      answered = true;
    });
    await jest.advanceTimersByTimeAsync(
      route.DAEMON_CLOUD_KEY_VALIDATE_DEADLINE_MS - 1,
    );
    expect(answered).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(settled).resolves.toEqual(UNAVAILABLE);
    expect(instruction).not.toHaveBeenCalled();
  });

  it('rejects a call cancelled during the daemon check without probing in main', async () => {
    // With the write grant, so each call reaches the handler and is
    // cancelled there rather than refused before it.
    const caller = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'renderer:settings',
      authorityId: 'local',
      interfaceKind: 'desktop' as const,
      grants: ['core.integration.write' as const],
    };
    const params = {
      credentialKind: 'canopyCloud.apiKey' as const,
      secret: 'k',
    };
    // During attach: the key is never sent.
    const attaching = new AbortController();
    get.mockImplementation(() => {
      attaching.abort();
      return new Promise<never>(() => undefined);
    });
    await expect(
      coreDispatcher().instruction(
        'core.integration.credential.validate',
        params,
        { caller, signal: attaching.signal },
      ),
    ).rejects.toBeDefined();
    expect(instruction).not.toHaveBeenCalled();
    // During the validate call itself.
    reset();
    const sending = new AbortController();
    instruction.mockImplementationOnce(
      (_name, _params, options) =>
        new Promise((_resolve, reject) => {
          const { signal } = options as { signal: AbortSignal };
          signal.addEventListener('abort', () => reject(new Error('aborted')));
          sending.abort();
        }),
    );
    await expect(
      coreDispatcher().instruction(
        'core.integration.credential.validate',
        params,
        { caller, signal: sending.signal },
      ),
    ).rejects.toBeDefined();
    expect(instruction).toHaveBeenCalledTimes(1);
  });
});

import { registerDaemonCloudSignInRouteSuite } from './daemon-cloud-sign-in-route-suite';
registerDaemonCloudSignInRouteSuite();
import { registerLinearIssueSearchRouteSuite } from './daemon-linear-issue-search-route-suite';
registerLinearIssueSearchRouteSuite();
registerDaemonTelemetrySyncRouteSuite();
registerDaemonTerminalProfileRouteSuite();
registerDaemonWorkspaceAccRouteSuite();
import { registerDaemonSplitPrMapRouteSuite } from './daemon-split-pr-map-route-suite';
registerDaemonSplitPrMapRouteSuite();
import { registerDaemonPrWorktreeStatusRouteSuite } from './daemon-pr-worktree-status-route-suite';
import { registerDaemonWatcherStoreRouteSuite } from './daemon-watcher-store-route-suite';
registerDaemonPrWorktreeStatusRouteSuite();
registerDaemonWatcherStoreRouteSuite();

describe('worktree panel layout daemon route, IPC, persistence facade, and fork (CAN-9905)', () => {
  const SAMPLE_LAYOUT = {
    version: 1 as const,
    grid: {
      orientation: 1 as const,
      width: 1200,
      height: 800,
      root: {
        type: 'leaf' as const,
        groupId: 'g-1',
        panels: [{ panelId: 'p-1', kind: 'chat' as const }],
        activePanelId: 'p-1',
        size: 1200,
      },
    },
    activeGroupId: 'g-1',
    mostRecentActiveGroupIds: ['g-1'],
  };

  it('routes panel-layout:load, panel-layout:save, and panel-layout:delete on darwin, linux, and win32 with aux-bounds canonicalization, cowork customization, fail-closed errors, and zero local fs writer', async () => {
    const nodeFs = jest.requireActual<typeof NodeFsSync>('node:fs');
    const nodePath = jest.requireActual<typeof CostReadNodePath>('node:path');
    const persistenceSource = nodeFs.readFileSync(
      nodePath.join(__dirname, '../../panels/persistence.ts'),
      'utf8',
    );
    expect(persistenceSource).not.toMatch(/node:fs/);
    expect(persistenceSource).not.toMatch(/writeFileSync|rmSync|mkdirSync/);

    const actualAccess = jest.requireActual<typeof ElectronDaemonAccessModule>(
      '../electron-daemon-access',
    );
    const actualConnection = jest.requireActual<
      typeof ArchiveListElectronDaemonConnection
    >('../electron-daemon-connection');
    const actualClient = jest.requireActual<typeof ArchiveListCoreClient>(
      '@canopy/core-client',
    );
    const actualRuntime = jest.requireActual<
      typeof DelegationControlCoreRuntime
    >('@canopy/core-runtime');

    let mockPlatform = 'darwin';
    let mockLatched = false;
    let mockWorkEntryWorkspace = false;
    const mockGet = jest.fn();
    const mockFilesContext = jest.fn(() =>
      Promise.resolve({
        authorityId: 'local',
        canonicalDataRoot: '/data',
      }),
    );
    const mockAdoptOwner = jest.fn(() => Promise.resolve({}));
    const mockUpdateWorkEntry = jest.fn<Promise<boolean>, unknown[]>(() =>
      Promise.resolve(true),
    );
    const mockReadWorkEntryRegistryRowState = jest.fn<
      Promise<string>,
      unknown[]
    >(() => Promise.resolve('present'));
    const mockCanonicalize = jest.fn(<T>(layout: T): T => layout);
    const registeredHandlers = new Map<
      string,
      (event: unknown, ...args: unknown[]) => unknown
    >();

    const MOCKED = [
      '@canopy/core-platform',
      '@canopy/core-client',
      '@canopy/core-runtime',
      '../electron-daemon-connection',
      '../electron-daemon-access',
      '../electron-daemon-health',
      '../electron-daemon-owner',
      '../../lib/paths',
      '../../ipc/register',
      '../../lib/workspace-registry',
      '../../panels/aux-window-service',
      '../../lib/cowork-work-entries',
    ];

    let routeMod!: typeof DaemonPanelLayoutRouteModule;
    let persistenceMod!: typeof PanelLayoutPersistenceModule;
    let ipcMod!: typeof PanelLayoutIpcModule;
    let surfaceAllowlistMod!: typeof SurfaceAllowlistModule;
    let allowlistGenMod!: typeof InterfaceAllowlistGenModule;

    try {
      jest.resetModules();
      jest.doMock('@canopy/core-platform', () => ({
        hostPlatformOperatingSystem: (): string => mockPlatform,
      }));
      jest.doMock('@canopy/core-client', () => actualClient);
      jest.doMock('@canopy/core-runtime', () => actualRuntime);
      jest.doMock('../electron-daemon-connection', () => actualConnection);
      jest.doMock('../electron-daemon-access', () => ({
        ...actualAccess,
        getElectronDaemonConnections: (): { get: typeof mockGet } => ({
          get: mockGet,
        }),
        getElectronDaemonFilesContext: mockFilesContext,
        isAdmittedAnotherBuildDaemon: (): boolean => false,
        onElectronDaemonLeaseActive: (): (() => undefined) => (): undefined =>
          undefined,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: () => undefined;
          noteFallback: () => undefined;
        } => ({
          isLatched: (): boolean => mockLatched,
          setConsumerEnabled: (): undefined => undefined,
          noteFallback: (): undefined => undefined,
        }),
      }));
      jest.doMock('../electron-daemon-owner', () => ({
        getDaemonOwnerSession: mockAdoptOwner,
      }));
      jest.doMock('../../lib/paths', () => ({
        getDataDir: (): string => '/data',
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }));
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (
          channel: string,
          handler: (event: unknown, ...args: unknown[]) => unknown,
        ): void => {
          registeredHandlers.set(channel, handler);
        },
      }));
      jest.doMock('../../lib/workspace-registry', () => ({
        isWorkEntryWorkspace: (): boolean => mockWorkEntryWorkspace,
      }));
      jest.doMock('../../panels/aux-window-service', () => ({
        canonicalizePanelAuxWindowBounds: mockCanonicalize,
      }));
      jest.doMock('../../lib/cowork-work-entries', () => ({
        updateWorkEntry: mockUpdateWorkEntry,
        readWorkEntryRegistryRowState: mockReadWorkEntryRegistryRowState,
      }));

      await jest.isolateModulesAsync(async () => {
        routeMod = await import('../../panels/daemon-panel-layout-route');
        persistenceMod = await import('../../panels/persistence');
        ipcMod = await import('../../ipc/panel-layout');
        surfaceAllowlistMod =
          await import('../renderer-relay/surface-allowlist');
        allowlistGenMod =
          await import('../renderer-relay/interface-allowlist.generated');
      });

      const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
      ipcMod.registerPanelLayoutHandlers();

      const offered = new Set([
        'core.panelLayout.default.get',
        'core.panelLayout.default.save',
        'core.panelLayout.mode.get',
        'core.panelLayout.mode.initialize',
        'core.panelLayout.mode.save',
        'core.panelLayout.worktree.get',
        'core.panelLayout.worktree.save',
        'core.panelLayout.worktree.delete',
      ]);
      const query = jest.fn((op: string): Promise<unknown> => {
        if (op === 'core.panelLayout.worktree.get') {
          return Promise.resolve({
            layout: { ...SAMPLE_LAYOUT, hasUserChanges: true },
          });
        }
        return Promise.reject(new Error(`unexpected query ${op}`));
      });
      const instruction = jest.fn((op: string): Promise<unknown> => {
        if (op === 'core.panelLayout.worktree.save') {
          return Promise.resolve({ saved: true });
        }
        if (op === 'core.panelLayout.worktree.delete') {
          return Promise.resolve({});
        }
        return Promise.reject(new Error(`unexpected instruction ${op}`));
      });
      mockGet.mockResolvedValue({
        close: jest.fn(() => Promise.resolve()),
        client: {
          manifest: {
            has: (_kind: string, op: string): boolean => offered.has(op),
          },
          signal: new AbortController().signal,
          query,
          instruction,
        },
      });

      // Platforms darwin, linux, and win32 all select daemon routing.
      for (const p of ['darwin', 'linux', 'win32']) {
        mockPlatform = p;
        expect(routeMod.selectDaemonPanelLayout()).toBe(true);
      }

      // IPC panel-layout:load routes to core.panelLayout.worktree.get.
      const loaded = await registeredHandlers.get(
        IPC_CHANNELS.panelLayoutLoad,
      )?.({}, { projectId: 'proj-1', worktreeId: 'wt-1' });
      expect(loaded).toEqual({
        layout: { ...SAMPLE_LAYOUT, hasUserChanges: true },
      });
      expect(query).toHaveBeenCalledWith(
        'core.panelLayout.worktree.get',
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        expect.anything(),
      );

      // IPC panel-layout:save canonicalizes aux bounds and marks cowork customized.
      mockWorkEntryWorkspace = true;
      const fakeSender = { id: 42 };
      await registeredHandlers.get(IPC_CHANNELS.panelLayoutSave)?.(
        { sender: fakeSender },
        { projectId: 'cw-1', worktreeId: 'entry-1', layout: SAMPLE_LAYOUT },
      );
      expect(mockCanonicalize).toHaveBeenCalledWith(SAMPLE_LAYOUT, fakeSender);
      expect(instruction).toHaveBeenCalledWith(
        'core.panelLayout.worktree.save',
        {
          workspaceId: 'cw-1',
          worktreeId: 'entry-1',
          layout: SAMPLE_LAYOUT,
          hasUserChanges: true,
        },
        expect.anything(),
      );
      expect(mockUpdateWorkEntry).toHaveBeenCalledWith('cw-1', 'entry-1', {
        hasUserChanges: true,
      });

      // hasUserChanges: false does NOT mark cowork customized.
      mockUpdateWorkEntry.mockClear();
      await registeredHandlers.get(IPC_CHANNELS.panelLayoutSave)?.(
        { sender: fakeSender },
        {
          projectId: 'cw-1',
          worktreeId: 'entry-1',
          layout: SAMPLE_LAYOUT,
          hasUserChanges: false,
        },
      );
      expect(mockUpdateWorkEntry).not.toHaveBeenCalled();

      // IPC panel-layout:delete routes to core.panelLayout.worktree.delete.
      await registeredHandlers.get(IPC_CHANNELS.panelLayoutDelete)?.(
        {},
        { projectId: 'proj-1', worktreeId: 'wt-1' },
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.panelLayout.worktree.delete',
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        expect.anything(),
      );

      // Persistence facade delegates async calls & flushAllSync is a safe no-op.
      expect(
        await persistenceMod.panelLayoutPersistenceStore.loadWorktreeLayout(
          'proj-1',
          'wt-1',
        ),
      ).toEqual({ ...SAMPLE_LAYOUT, hasUserChanges: true });
      expect(() =>
        persistenceMod.panelLayoutPersistenceStore.flushAllSync(),
      ).not.toThrow();

      // A Work Entry proven gone (rolled back) gets no daemon write.
      mockUpdateWorkEntry.mockClear();
      mockUpdateWorkEntry.mockResolvedValueOnce(false);
      mockReadWorkEntryRegistryRowState.mockResolvedValueOnce('absent');
      const callsBeforeGoneEntry = instruction.mock.calls.length;
      await registeredHandlers.get(IPC_CHANNELS.panelLayoutSave)?.(
        { sender: fakeSender },
        { projectId: 'cw-1', worktreeId: 'entry-gone', layout: SAMPLE_LAYOUT },
      );
      expect(mockUpdateWorkEntry).toHaveBeenCalledTimes(1);
      expect(instruction.mock.calls.length).toBe(callsBeforeGoneEntry);

      // Latched daemon fails closed. The Work Entry is marked customized
      // before the write (CAN-9912 rollback ordering), so the mark still runs.
      mockLatched = true;
      mockUpdateWorkEntry.mockClear();
      await expect(
        registeredHandlers.get(IPC_CHANNELS.panelLayoutSave)?.(
          { sender: fakeSender },
          { projectId: 'cw-1', worktreeId: 'entry-1', layout: SAMPLE_LAYOUT },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
        },
      });
      expect(mockUpdateWorkEntry).toHaveBeenCalledTimes(1);

      // Dual renderer relay defense: generated allowlist lists them, surface allowlist blocks them.
      expect(
        allowlistGenMod.INTERFACE_RELAY_ALLOWLIST.authority.query,
      ).toContain('core.panelLayout.worktree.get');
      expect(
        allowlistGenMod.INTERFACE_RELAY_ALLOWLIST.authority.instruction,
      ).toContain('core.panelLayout.worktree.save');
      expect(
        allowlistGenMod.INTERFACE_RELAY_ALLOWLIST.authority.instruction,
      ).toContain('core.panelLayout.worktree.delete');
      expect(
        surfaceAllowlistMod.relayAllows(
          'main',
          'query',
          'core.panelLayout.worktree.get',
        ),
      ).toBe(false);
      expect(
        surfaceAllowlistMod.relayAllows(
          'main',
          'instruction',
          'core.panelLayout.worktree.save',
        ),
      ).toBe(false);
      expect(
        surfaceAllowlistMod.relayAllows(
          'main',
          'instruction',
          'core.panelLayout.worktree.delete',
        ),
      ).toBe(false);

      // cancelPendingWrite rejects a queued IPC save with typed `cancelled`.
      // A non-Work-Entry workspace keeps the save on the direct path, so it is
      // queued behind the first save synchronously and never marks anything.
      mockLatched = false;
      mockWorkEntryWorkspace = false;
      mockUpdateWorkEntry.mockClear();
      let releaseFirstSave!: () => void;
      const firstSaveStarted = new Promise<void>((resolve) => {
        instruction.mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolve();
              releaseFirstSave = (): void => res({ saved: true });
            }),
        );
      });
      const firstSave =
        persistenceMod.panelLayoutPersistenceStore.saveWorktreeLayout(
          'proj-cancel',
          'wt-cancel',
          SAMPLE_LAYOUT,
        );
      await firstSaveStarted;
      const queuedIpcSave = registeredHandlers.get(
        IPC_CHANNELS.panelLayoutSave,
      )?.(
        { sender: fakeSender },
        {
          projectId: 'proj-cancel',
          worktreeId: 'wt-cancel',
          layout: SAMPLE_LAYOUT,
          hasUserChanges: true,
        },
      );
      persistenceMod.panelLayoutPersistenceStore.cancelPendingWrite(
        'proj-cancel',
        'wt-cancel',
      );
      const callsBeforeRelease = instruction.mock.calls.length;
      releaseFirstSave();
      await firstSave;
      await expect(queuedIpcSave).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      expect(instruction.mock.calls.length).toBe(callsBeforeRelease);
      expect(mockUpdateWorkEntry).not.toHaveBeenCalled();

      // Cancellation while session acquisition is paused must also reject with
      // typed `cancelled` (never rewritten to `unavailable`), send zero RPCs,
      // and never reach `markWorkEntryCustomized` (non-Work-Entry workspace).
      routeMod.resetDaemonPanelLayoutSessionForTests();
      mockUpdateWorkEntry.mockClear();
      const sessionHandle = {
        close: jest.fn(() => Promise.resolve()),
        client: {
          manifest: {
            has: (_kind: string, op: string): boolean => offered.has(op),
          },
          signal: new AbortController().signal,
          query,
          instruction,
        },
      };
      let releaseSessionAcquire!: () => void;
      const sessionAcquireStarted = new Promise<void>((resolve) => {
        mockGet.mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolve();
              releaseSessionAcquire = (): void => res(sessionHandle);
            }),
        );
      });
      const callsBeforeSessionAcquire = instruction.mock.calls.length;
      const acquiringIpcSave = registeredHandlers.get(
        IPC_CHANNELS.panelLayoutSave,
      )?.(
        { sender: fakeSender },
        {
          projectId: 'proj-cancel-acquire',
          worktreeId: 'wt-cancel-acquire',
          layout: SAMPLE_LAYOUT,
          hasUserChanges: true,
        },
      );
      await sessionAcquireStarted;
      persistenceMod.panelLayoutPersistenceStore.cancelPendingWrite(
        'proj-cancel-acquire',
        'wt-cancel-acquire',
      );
      releaseSessionAcquire();
      await expect(acquiringIpcSave).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      expect(instruction.mock.calls.length).toBe(callsBeforeSessionAcquire);
      expect(mockUpdateWorkEntry).not.toHaveBeenCalled();
      mockGet.mockResolvedValue(sessionHandle);

      // drainPendingSaves waits for an in-flight save to commit and bounds hangs.
      let releaseDrainSave!: () => void;
      let drainSaveSettled = false;
      const drainSaveStarted = new Promise<void>((resolve) => {
        instruction.mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolve();
              releaseDrainSave = (): void => {
                drainSaveSettled = true;
                res({ saved: true });
              };
            }),
        );
      });
      const inFlightSave =
        persistenceMod.panelLayoutPersistenceStore.saveWorktreeLayout(
          'proj-drain',
          'wt-drain',
          SAMPLE_LAYOUT,
        );
      await drainSaveStarted;
      const drainPromise =
        persistenceMod.panelLayoutPersistenceStore.drainPendingSaves(1_000);
      expect(drainSaveSettled).toBe(false);
      releaseDrainSave();
      await Promise.all([inFlightSave, drainPromise]);
      expect(drainSaveSettled).toBe(true);

      // Bounded drain exits cleanly when a daemon save hangs past its deadline.
      instruction.mockImplementationOnce(() => new Promise(() => undefined));
      void persistenceMod.panelLayoutPersistenceStore
        .saveWorktreeLayout('proj-hang', 'wt-hang', SAMPLE_LAYOUT)
        .catch(() => undefined);
      const startedAt = Date.now();
      await persistenceMod.panelLayoutPersistenceStore.drainPendingSaves(40);
      expect(Date.now() - startedAt).toBeLessThan(1_000);

      // Shutdown drain (no explicit short timeout) quiesces new save admission
      // and awaits an accepted in-flight save until daemon acknowledgement.
      routeMod.resetDaemonPanelLayoutSessionForTests();
      mockGet.mockResolvedValue(sessionHandle);
      let releaseShutdownSave!: () => void;
      let shutdownSaveDone = false;
      const shutdownSaveStarted = new Promise<void>((resolve) => {
        instruction.mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolve();
              releaseShutdownSave = (): void => {
                shutdownSaveDone = true;
                res({ saved: true });
              };
            }),
        );
      });
      const acceptedAtQuit =
        persistenceMod.panelLayoutPersistenceStore.saveWorktreeLayout(
          'proj-quit',
          'wt-quit',
          SAMPLE_LAYOUT,
        );
      await shutdownSaveStarted;
      const shutdownDrain =
        persistenceMod.panelLayoutPersistenceStore.drainPendingSaves();
      // New saves after shutdown drain begins are rejected immediately.
      await expect(
        persistenceMod.panelLayoutPersistenceStore.saveWorktreeLayout(
          'proj-quit',
          'wt-late',
          SAMPLE_LAYOUT,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
        },
      });
      expect(shutdownSaveDone).toBe(false);
      releaseShutdownSave();
      await Promise.all([acceptedAtQuit, shutdownDrain]);
      expect(shutdownSaveDone).toBe(true);
    } finally {
      routeMod?.resetDaemonPanelLayoutSessionForTests();
      for (const mod of MOCKED) {
        jest.dontMock(mod);
      }
      jest.resetModules();
    }
  });

  it('awaits async daemon-backed loadPanelLayout and savePanelLayout in forkOpenWorktreeTabs', async () => {
    const { forkOpenWorktreeTabs } =
      await import('../../lib/worktree-open-tabs-fork');
    const saved: Array<{
      projectId: string;
      worktreeId: string;
      layout: unknown;
    }> = [];
    const loadPanelLayout = jest.fn(() =>
      Promise.resolve({
        ...SAMPLE_LAYOUT,
        grid: {
          ...SAMPLE_LAYOUT.grid,
          root: {
            ...SAMPLE_LAYOUT.grid.root,
            panels: [
              {
                panelId: 'p-1',
                kind: 'chat' as const,
                instance: { chatId: 'tab-src' },
              },
            ],
            activePanelId: 'p-1',
          },
        },
      }),
    );
    const savePanelLayout = jest.fn(
      (
        projectId: string,
        worktreeId: string,
        layout: unknown,
      ): Promise<void> => {
        saved.push({ projectId, worktreeId, layout });
        return Promise.resolve();
      },
    );
    await forkOpenWorktreeTabs(
      {
        projectId: 'proj-fork',
        sourceWorktreeId: 'wt-src',
        destinationWorktreeId: 'wt-dst',
        forkPanelLayout: true,
      },
      {
        readTabs: () =>
          Promise.resolve({
            version: 1,
            tabs: [
              {
                id: 'tab-src',
                title: 'Chat 1',
                messages: [],
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            activeTabId: 'tab-src',
          }),
        writeTabs: () => Promise.resolve(undefined),
        copyTabs: () => Promise.resolve(undefined),
        resolveCwd: () => '/tmp/wt-src',
        getCurrentBranch: () => Promise.resolve('main'),
        nextId: () => 'tab-dst',
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        loadPanelLayout,
        savePanelLayout,
        nextAuxWindowId: () => 'aux-1',
      },
    );
    expect(loadPanelLayout).toHaveBeenCalledWith('proj-fork', 'wt-src');
    expect(savePanelLayout).toHaveBeenCalledTimes(1);
    expect(saved[0]).toMatchObject({
      projectId: 'proj-fork',
      worktreeId: 'wt-dst',
    });
  }, 30_000);

  it('blocks writes from a provisional grid after a transient layout read failure, retries on recovery, and awaits pending saves on flushAndAwaitPendingPanelLayoutSaves (CAN-9905)', async () => {
    const previousWindow = Object.getOwnPropertyDescriptor(
      globalThis,
      'window',
    );
    const previousDocument = Object.getOwnPropertyDescriptor(
      globalThis,
      'document',
    );
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const listeners = new Map<string, Set<() => void>>();
    // A holder, so the listener the bridge registers is not narrowed to null.
    const status: { listener: ((status: { state: string }) => void) | null } = {
      listener: null,
    };
    const savedLayoutFromDisk = {
      version: 1 as const,
      grid: {
        orientation: 1 as const,
        width: 1200,
        height: 800,
        root: {
          type: 'leaf' as const,
          groupId: 'saved-group',
          panels: [
            { panelId: 'saved-files', kind: 'file-explorer' as const },
            { panelId: 'saved-terminal', kind: 'terminal' as const },
          ],
          activePanelId: 'saved-files',
          size: 1200,
        },
      },
      activeGroupId: 'saved-group',
      mostRecentActiveGroupIds: ['saved-group'],
      hasUserChanges: true,
    };
    let readShouldFail = true;
    const loadWorktreeLayout = jest.fn(
      (req: { projectId: string; worktreeId: string }) => {
        if (req.worktreeId === 'wt-corrupt') {
          return Promise.resolve({
            layout: null,
            fileState: 'corrupt' as const,
          });
        }
        if (req.worktreeId === 'wt-edit-race') {
          if (readShouldFail) {
            return Promise.reject(new Error('Background service unavailable'));
          }
          return Promise.resolve({
            layout: null,
            fileState: 'absent' as const,
          });
        }
        if (readShouldFail) {
          return Promise.reject(new Error('Background service unavailable'));
        }
        return Promise.resolve({
          layout: savedLayoutFromDisk,
          fileState: 'present' as const,
        });
      },
    );
    const loadDefaultLayout = jest.fn(
      (): Promise<{ layout: unknown }> => Promise.resolve({ layout: null }),
    );
    const saveWorktreeLayout = jest.fn<
      Promise<void>,
      [
        {
          projectId: string;
          worktreeId: string;
          layout: { activeGroupId?: string };
        },
      ]
    >(() => Promise.resolve());
    const fakeWindow = {
      addEventListener: (event: string, cb: () => void): void => {
        const set = listeners.get(event) ?? new Set();
        set.add(cb);
        listeners.set(event, set);
      },
      removeEventListener: (event: string, cb: () => void): void => {
        listeners.get(event)?.delete(cb);
      },
      api: {
        panelLayout: {
          loadWorktreeLayout,
          saveWorktreeLayout,
          loadDefaultLayout,
        },
        backgroundService: {
          onStatusChanged: (
            cb: (status: { state: string }) => void,
          ): (() => void) => {
            status.listener = cb;
            return (): void => {
              if (status.listener === cb) status.listener = null;
            };
          },
        },
      },
    };
    const MOCKED_RENDERER = [
      '@/stores/workspaceLayoutModeStore',
      '@/lib/panels/browser-panel-migration',
      '@/lib/panels/start-page',
      '@/lib/panels/scope-panel-kinds',
      '@/stores/standaloneChatStore',
      '@/stores/chatStore',
      '@/stores/browserStore',
      '@/stores/terminalStore',
      '@/components/terminal/terminalDrawerExitSubscription',
      '@/lib/paired-teardown',
    ];
    try {
      Object.defineProperty(globalThis, 'window', {
        value: fakeWindow,
        configurable: true,
        writable: true,
      });
      jest.resetModules();
      jest.doMock('@/stores/workspaceLayoutModeStore', () => ({
        getWorkspaceLayoutMode: (): 'advanced' => 'advanced',
        useWorkspaceLayoutModeStore: {
          getState: (): {
            entries: Record<string, never>;
            load: () => Promise<'advanced'>;
          } => ({
            entries: {},
            load: (): Promise<'advanced'> => Promise.resolve('advanced'),
          }),
        },
      }));
      jest.doMock('@/lib/panels/browser-panel-migration', () => ({
        prepareBrowserPanelMigration: (
          _key: string,
          layout: unknown,
        ): Promise<{ layout: unknown; finalize: () => Promise<void> }> =>
          Promise.resolve({
            layout,
            finalize: (): Promise<void> => Promise.resolve(),
          }),
        readBrowserStateAhead: (): Promise<null> => Promise.resolve(null),
      }));
      jest.doMock('@/lib/panels/start-page', () => ({
        maybeOpenStartPage: (): Promise<void> => Promise.resolve(),
      }));
      jest.doMock('@/lib/panels/scope-panel-kinds', () => ({
        ensureScopePanelRules: (): void => undefined,
        layoutScopeServesPanelKind: (): boolean => true,
        removeScopeUnavailablePanels: (): void => undefined,
      }));
      jest.doMock('@/stores/standaloneChatStore', () => ({
        useStandaloneChatStore: {
          getState: (): { markWorkEntryCustomized: jest.Mock } => ({
            markWorkEntryCustomized: jest.fn(),
          }),
        },
      }));
      jest.doMock('@/stores/chatStore', () => ({
        useChatStore: {
          getState: (): Record<string, Record<string, never>> => ({
            worktreeChats: {},
            tabsByWorktree: {},
            activeTabByWorktree: {},
          }),
        },
      }));
      jest.doMock('@/stores/browserStore', () => ({
        useBrowserStore: {
          getState: (): { sessionsByWorktree: Record<string, never> } => ({
            sessionsByWorktree: {},
          }),
        },
      }));
      jest.doMock('@/stores/terminalStore', () => ({
        ensureTerminalWorktreeHydrated: (): Promise<void> => Promise.resolve(),
        useTerminalStore: {
          getState: (): { terminalsByWorktree: Record<string, never> } => ({
            terminalsByWorktree: {},
          }),
        },
      }));
      jest.doMock(
        '@/components/terminal/terminalDrawerExitSubscription',
        () => ({
          ensureTerminalDrawerExitSubscription: (): void => undefined,
        }),
      );
      jest.doMock('@/lib/paired-teardown', () => ({
        registerPairedTeardown: (): void => undefined,
      }));

      let bridge!: typeof PersistenceBridgeModule;
      let layoutStoreMod!: typeof PanelLayoutStoreModule;
      await jest.isolateModulesAsync(async () => {
        layoutStoreMod =
          await import('../../../renderer/src/stores/panelLayoutStore');
        bridge =
          await import('../../../renderer/src/lib/panels/persistence-bridge');
      });
      Object.defineProperty(globalThis, 'document', {
        value: dom.window.document,
        configurable: true,
        writable: true,
      });

      const key = 'proj-transient/wt-transient';
      await bridge.ensureWorktreePanelLayout(key);
      // Provisional default grid is mounted, but verification is pending so writes are blocked.
      expect(
        layoutStoreMod.usePanelLayoutStore.getState().layouts[key],
      ).toBeDefined();
      expect(bridge.isPendingWorktreeLayoutReadVerification(key)).toBe(true);

      // Mutating the provisional grid and flushing must NOT write over the unread layout.
      bridge.schedulePanelLayoutSave(key);
      await bridge.flushAndAwaitPendingPanelLayoutSaves();
      expect(saveWorktreeLayout).not.toHaveBeenCalled();

      // Daemon recovers: retry loads and restores the real saved layout from disk.
      readShouldFail = false;
      expect(status.listener).not.toBeNull();
      status.listener?.({ state: 'ok' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridge.isPendingWorktreeLayoutReadVerification(key)).toBe(false);
      const restored = layoutStoreMod.usePanelLayoutStore
        .getState()
        .serializeLayout(key);
      expect(restored?.activeGroupId).toBe('saved-group');
      expect(saveWorktreeLayout).not.toHaveBeenCalled();

      // Now that the real layout is loaded, a user edit + quit flush saves and awaits completion.
      let releaseFlushSave!: () => void;
      let flushSaveDone = false;
      saveWorktreeLayout.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFlushSave = (): void => {
              flushSaveDone = true;
              resolve();
            };
          }),
      );
      bridge.schedulePanelLayoutSave(key);
      const flushPromise = bridge.flushAndAwaitPendingPanelLayoutSaves();
      expect(saveWorktreeLayout).toHaveBeenCalledTimes(1);
      expect(flushSaveDone).toBe(false);
      releaseFlushSave();
      await flushPromise;
      expect(flushSaveDone).toBe(true);

      // Previously failed saves are retried during flushAndAwaitPendingPanelLayoutSaves
      // and return `{ settled: false }` from flushPanelLayoutSavesForProject instead of throwing.
      saveWorktreeLayout.mockClear();
      saveWorktreeLayout.mockRejectedValueOnce(
        new Error('Brief daemon outage'),
      );
      const failedFlushOutcome =
        await bridge.flushPanelLayoutSavesForProject('proj-transient');
      expect(failedFlushOutcome).toEqual({ settled: true });
      bridge.schedulePanelLayoutSave(key);
      const failingProjectFlush =
        await bridge.flushPanelLayoutSavesForProject('proj-transient');
      expect(failingProjectFlush).toEqual({ settled: false });
      expect(saveWorktreeLayout).toHaveBeenCalledTimes(1);
      // On clean quit after daemon recovers, flushAndAwaitPendingPanelLayoutSaves
      // retries the previously failed key and persists it.
      saveWorktreeLayout.mockResolvedValueOnce(undefined);
      await expect(
        bridge.flushAndAwaitPendingPanelLayoutSaves(),
      ).resolves.toEqual({ committed: true });
      expect(saveWorktreeLayout).toHaveBeenCalledTimes(2);

      // Close/quit with a stalled daemon: a rejected last save is reported as
      // uncommitted, so main keeps the window for a retry instead of dropping
      // the edit; the retry commits it once the daemon answers.
      saveWorktreeLayout.mockClear();
      saveWorktreeLayout.mockRejectedValueOnce(new Error('Daemon stalled'));
      bridge.schedulePanelLayoutSave(key);
      await expect(
        bridge.flushAndAwaitPendingPanelLayoutSaves(),
      ).resolves.toEqual({ committed: false });
      await expect(
        bridge.flushAndAwaitPendingPanelLayoutSaves(),
      ).resolves.toEqual({ committed: true });
      expect(saveWorktreeLayout).toHaveBeenCalledTimes(2);

      // A real edit to the provisional grid during an outage never replaces the
      // recovered saved grid: the saved splits win and the merged result saves.
      readShouldFail = true;
      const editedKey = 'proj-transient/wt-edited';
      await bridge.ensureWorktreePanelLayout(editedKey);
      expect(bridge.isPendingWorktreeLayoutReadVerification(editedKey)).toBe(
        true,
      );
      const provisional = layoutStoreMod.usePanelLayoutStore
        .getState()
        .serializeLayout(editedKey);
      if (provisional === null) {
        throw new Error('Expected a provisional layout before the edit');
      }
      expect(
        layoutStoreMod.usePanelLayoutStore
          .getState()
          .splitGroup(editedKey, provisional.activeGroupId, 'right'),
      ).not.toBeNull();
      saveWorktreeLayout.mockClear();
      readShouldFail = false;
      status.listener?.({ state: 'ok' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridge.isPendingWorktreeLayoutReadVerification(editedKey)).toBe(
        false,
      );
      expect(
        layoutStoreMod.usePanelLayoutStore.getState().serializeLayout(editedKey)
          ?.activeGroupId,
      ).toBe('saved-group');
      await bridge.flushAndAwaitPendingPanelLayoutSaves();
      const editedSaves = saveWorktreeLayout.mock.calls.filter(
        ([request]) => request.worktreeId === 'wt-edited',
      );
      expect(editedSaves.length).toBeGreaterThan(0);
      for (const [request] of editedSaves)
        expect(request.layout.activeGroupId).toBe('saved-group');

      // Corrupt fileState must stay write-blocked and unhydrated (never treated as absent).
      const corruptKey = 'proj-transient/wt-corrupt';
      await bridge.ensureWorktreePanelLayout(corruptKey);
      expect(bridge.isPendingWorktreeLayoutReadVerification(corruptKey)).toBe(
        true,
      );
      saveWorktreeLayout.mockClear();
      bridge.schedulePanelLayoutSave(corruptKey);
      await bridge.flushAndAwaitPendingPanelLayoutSaves();
      expect(saveWorktreeLayout).not.toHaveBeenCalled();

      // Recovery edit-loss guard: a user edit made while loadDefaultLayout is
      // awaited after confirming absence is preserved and NOT overwritten by the
      // asynchronously fetched default template.
      readShouldFail = true;
      const raceKey = 'proj-race/wt-edit-race';
      await bridge.ensureWorktreePanelLayout(raceKey);
      expect(bridge.isPendingWorktreeLayoutReadVerification(raceKey)).toBe(
        true,
      );
      let releaseDefaultTemplate!: () => void;
      const defaultFetchStarted = new Promise<void>((resolve) => {
        loadDefaultLayout.mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolve();
              releaseDefaultTemplate = (): void =>
                res({ layout: savedLayoutFromDisk });
            }),
        );
      });
      readShouldFail = false;
      status.listener?.({ state: 'ok' });
      await defaultFetchStarted;
      // Verification must remain pending during the default template fetch.
      expect(bridge.isPendingWorktreeLayoutReadVerification(raceKey)).toBe(
        true,
      );
      // Perform a real layout edit on the provisional grid while the template fetch is held.
      const beforeEdit = layoutStoreMod.usePanelLayoutStore
        .getState()
        .serializeLayout(raceKey);
      if (beforeEdit === null) {
        throw new Error('Expected provisional layout before edit');
      }
      const splitGroupId = layoutStoreMod.usePanelLayoutStore
        .getState()
        .splitGroup(raceKey, beforeEdit.activeGroupId, 'right');
      expect(splitGroupId).not.toBeNull();
      saveWorktreeLayout.mockClear();
      releaseDefaultTemplate();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridge.isPendingWorktreeLayoutReadVerification(raceKey)).toBe(
        false,
      );
      // The fetched default template (`saved-group`) must NOT have overwritten the user's edit.
      const afterRace = layoutStoreMod.usePanelLayoutStore
        .getState()
        .serializeLayout(raceKey);
      expect(afterRace?.activeGroupId).toBe(splitGroupId);
      expect(afterRace?.activeGroupId).not.toBe('saved-group');
      // And flushing persists the edited grid once absence is confirmed.
      await bridge.flushAndAwaitPendingPanelLayoutSaves();
      expect(saveWorktreeLayout).toHaveBeenCalledTimes(1);
    } finally {
      for (const mod of MOCKED_RENDERER) {
        jest.dontMock(mod);
      }
      jest.resetModules();
      if (previousWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', previousWindow);
      }
      if (previousDocument === undefined) {
        Reflect.deleteProperty(globalThis, 'document');
      } else {
        Object.defineProperty(globalThis, 'document', previousDocument);
      }
      dom.window.close();
    }
  }, 30_000);
});
