/**
 * CAN-9910 (W611) migration golden, desktop side: the Automations page's
 * list, create, delete, Run now and Run in leave Electron main for
 * core-daemon (`core.automation.manage.*`) under the launching desktop's
 * `core.automation.manage` grant, on every platform. The daemon's own
 * handlers (run here in a real dispatcher over a real automation store) read
 * each request against the store, refuse an unknown schedule without asking
 * main, and reach main back through the one `core:automation` owner scope
 * with the revision they read. Who asked stays in main behind a single-use
 * ticket bound to its operation; an answer outside the page's shapes is
 * refused; and nothing falls back to main when the daemon or main's owner
 * session is missing. W622 adds the install dialog's shared install, a
 * capability package's install stages and a shared workflow review's
 * approval on the same route.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import { createAutomationStoreModule } from '@canopy/core-runtime/node/automation/module';
import type * as DesktopTypes from '@canopy/desktop-shared/types';
import {
  AUTOMATION_MANAGE_GRANT,
  WorkerPipelineHostResultSchema,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import type * as ManageRoute from '../../automations/daemon-automation-manage-route';
import type * as RouteCore from '../../automations/automation-manage-route-core';
import type * as StoreRoute from '../../lib/daemon-automation-store-route';

type Row = Record<string, unknown>;
type ScopeHandler = (
  request: WorkerPipelineHostRequest,
  signal: AbortSignal,
) => Promise<{ result: unknown }>;
type ManageOwner = NonNullable<
  Parameters<typeof StoreRoute.serveAutomationManage>[0]
>;
type OwnerRequest = Parameters<ManageOwner>[0];

const person = {
  provenance: { actor: 'person', via: 'desktop' },
  personEditor: true,
  artifactBinder: true,
} as unknown as Parameters<typeof ManageRoute.automationManageDaemon.create>[1];

export function registerAutomationManageDesktopSuite(): void {
  describe('CAN-9910 W611 Automations page routes through core-daemon', () => {
    let root: string;
    let route: typeof ManageRoute;
    let core: typeof RouteCore;
    let store: typeof StoreRoute;
    let scopes: Map<string, ScopeHandler>;
    let descriptors: Row[];
    let ensured: number;
    let reachable: boolean;
    let callerGrants: CanopyCallerDescriptor['grants'] | null;

    /** Raises the owner request through main's registered scope handler. */
    const raiseThroughMain = async (
      request: OwnerRequest,
      signal: AbortSignal,
    ): Promise<Record<string, never> | null> => {
      const handler = scopes.get('core:automation');
      if (!handler) return null;
      const answer = await handler(
        {
          requestId: 'r1',
          executionId: 'core:automation',
          jobId: '_run',
          stepId: '_run',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request,
        },
        signal,
      );
      const result = WorkerPipelineHostResultSchema.parse(answer.result);
      if (result.status !== 'owner')
        throw new Error(
          'message' in result && typeof result.message === 'string'
            ? result.message
            : 'owner failed',
        );
      if (result.value.kind !== 'automation.manage')
        throw new Error('unexpected kind');
      return result.value.response as Record<string, never>;
    };

    const manageRoute = (): typeof ManageRoute.automationManageDaemon =>
      route.automationManageDaemon;

    const seed = (ids: string[]): string => {
      const raw = JSON.stringify({
        version: 1,
        activities: ids.map((id) => ({
          version: 1,
          id,
          name: id,
          enabled: true,
          createdAt: '2026-12-19T09:00:00.000Z',
          updatedAt: '2026-12-19T09:00:00.000Z',
          failureCount: 0,
          action: { type: 'worktree_pipeline' },
          schedule: { kind: 'cron', expression: '0 9 * * *' },
        })),
        recentRuns: [],
      });
      writeFileSync(path.join(root, 'automations.json'), raw);
      return createHash('sha256').update(raw).digest('hex');
    };

    const load = async (
      platform: 'darwin' | 'linux' | 'win32' = 'darwin',
    ): Promise<void> => {
      jest.resetModules();
      const module = createAutomationStoreModule(
        root,
        flushDirectory,
        platform === 'win32',
        undefined,
        { raise: raiseThroughMain },
      );
      const dispatcher = createCanopyDispatcher({
        profile: 'core+worker',
        definitions: module.definitions,
        handlers: module.handlers,
      });
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string => platform,
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): { setConsumerEnabled: () => void } => ({
          setConsumerEnabled: (): void => undefined,
        }),
      }));
      // The socket client's error, from the registry the route loads.
      const { CanopyClientError } = await import('@canopy/core-client');
      const overTheWire = async <T>(call: () => Promise<T>): Promise<T> => {
        try {
          return await call();
        } catch (error) {
          const payload =
            typeof error === 'object' && error !== null && 'payload' in error
              ? error.payload
              : undefined;
          throw payload ? new CanopyClientError(payload as never) : error;
        }
      };
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'desktop' }),
        getElectronDaemonConnections: (): {
          get: (descriptor: CanopyCallerDescriptor) => Promise<unknown>;
        } => ({
          get: (descriptor: CanopyCallerDescriptor): Promise<unknown> => {
            descriptors.push({ ...descriptor });
            if (!reachable)
              return Promise.reject(new Error('connect ECONNREFUSED'));
            const caller: CanopyCallerDescriptor = {
              ...descriptor,
              grants: callerGrants ?? descriptor.grants,
            };
            return Promise.resolve({
              client: {
                query: (op: string, params: unknown): Promise<unknown> =>
                  overTheWire(() =>
                    dispatcher.query(op as never, params as never, { caller }),
                  ),
                instruction: (op: string, params: unknown): Promise<unknown> =>
                  overTheWire(() =>
                    dispatcher.instruction(op as never, params as never, {
                      caller,
                    }),
                  ),
              },
            });
          },
        }),
      }));
      jest.doMock('../../pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> => {
          ensured += 1;
          return Promise.resolve();
        },
        setDaemonPipelineOwnerScopeHandler: (
          scope: string,
          handler: ScopeHandler | null,
        ): void => {
          if (handler) scopes.set(scope, handler);
          else scopes.delete(scope);
        },
      }));
      route = await import('../../automations/daemon-automation-manage-route');
      core = await import('../../automations/automation-manage-route-core');
      store = await import('../../lib/daemon-automation-store-route');
    };

    beforeEach(() => {
      root = mkdtempSync(path.join(tmpdir(), 'w611-desktop-'));
      scopes = new Map();
      descriptors = [];
      ensured = 0;
      reachable = true;
      callerGrants = null;
    });
    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
      jest.resetModules();
    });

    it("routes each page channel's handler to its core-daemon operation, never the service", () => {
      const source = readFileSync(
        path.join(__dirname, '..', '..', 'ipc', 'automations.ts'),
        'utf8',
      );
      // The census pins the operations to this route (daemon-routes.mjs
      // automation_manage); this pins each channel's handler to the route.
      // The golden file mocks the channel catalog; read the real one.
      const { IPC_CHANNELS } = jest.requireActual<typeof DesktopTypes>(
        '@canopy/desktop-shared/types',
      );
      const routes: [string, string, string, string][] = [
        [
          IPC_CHANNELS.automationsList,
          'automations:list',
          'automationsList',
          'list',
        ],
        [
          IPC_CHANNELS.automationsCreate,
          'automations:create',
          'automationsCreate',
          'create',
        ],
        [
          IPC_CHANNELS.automationsDelete,
          'automations:delete',
          'automationsDelete',
          'delete',
        ],
        [
          IPC_CHANNELS.automationsRunNow,
          'automations:run-now',
          'automationsRunNow',
          'runNow',
        ],
        [
          IPC_CHANNELS.automationsMoveSchedule,
          'automations:move-schedule',
          'automationsMoveSchedule',
          'moveSchedule',
        ],
        // W622.
        [
          IPC_CHANNELS.automationsInstallShared,
          'automations:install-shared',
          'automationsInstallShared',
          'installShared',
        ],
        [
          IPC_CHANNELS.automationsCapabilityPackageInstall,
          'automations:capability-package:install',
          'automationsCapabilityPackageInstall',
          'installCapabilityPackage',
        ],
        [
          IPC_CHANNELS.automationsSharedPipelineReviewApprove,
          'automations:shared-pipeline-review:approve',
          'automationsSharedPipelineReviewApprove',
          'approveSharedPipelineReview',
        ],
      ];
      const operations: Record<string, string> = {
        list: 'core.automation.manage.list',
        create: 'core.automation.manage.create',
        delete: 'core.automation.manage.delete',
        runNow: 'core.automation.manage.runNow',
        moveSchedule: 'core.automation.manage.moveSchedule',
        installShared: 'core.automation.manage.installShared',
        installCapabilityPackage:
          'core.automation.manage.installCapabilityPackage',
        approveSharedPipelineReview:
          'core.automation.manage.approveSharedPipelineReview',
      };
      const route = readFileSync(
        path.join(
          __dirname,
          '..',
          '..',
          'automations',
          'daemon-automation-manage-route.ts',
        ),
        'utf8',
      );
      for (const [channel, wire, constant, method] of routes) {
        expect(channel).toBe(wire);
        const start = source.search(
          new RegExp(`IPC_CHANNELS\\.${constant}\\b`),
        );
        expect(start).toBeGreaterThan(0);
        const next = source.indexOf('registerIpcHandler', start);
        const handler = source.slice(start, next === -1 ? undefined : next);
        expect(handler).toContain(`automationManageDaemon.${method}(`);
        expect(handler).not.toMatch(
          /\bservice\.(list|delete|runNow|moveSchedule)\(/,
        );
        expect(handler).not.toContain('createAutomationFromForm(');
        // W622: the install and approval work runs only as the owner host.
        for (const inMain of [
          'installSharedAutomation(',
          'installAutomationPipelines(',
          'previewAutomationPipelines(',
          'installAutomationCapabilityPackage(',
          'removeAutomationCapabilityPackageInstall(',
          'installCapabilityPackageStage(',
          'service.approveSharedPipelineReview(',
        ])
          expect(handler).not.toContain(inMain);
        expect(route).toContain(`'${operations[method] ?? ''}'`);
      }
    });

    it('sends every page request to core-daemon under the manage grant, with main attached first', async () => {
      await load();
      const revision = seed(['r']);
      const seen: OwnerRequest[] = [];
      store.serveAutomationManage((request) => {
        seen.push(request);
        const answer: Record<string, CanopyJsonValue> =
          request.request.op === 'list'
            ? { activities: [{ id: 'r' }], recentRuns: [] }
            : { ok: true };
        return Promise.resolve(answer);
      });
      // Serving opens main's owner session once; each request opens it again.
      ensured = 0;
      await expect(
        route.automationManageDaemon.list({ scope: 'selected-context' }),
      ).resolves.toEqual({ activities: [{ id: 'r' }], recentRuns: [] });
      await expect(
        route.automationManageDaemon.create(
          {
            name: 'Daily',
            schedule: { kind: 'cron', expression: '0 9 * * *' },
            action: { type: 'worktree_pipeline' },
          } as never,
          person,
        ),
      ).resolves.toEqual({ ok: true });
      await route.automationManageDaemon.delete(
        { id: 'r', keepPipeline: true },
        person,
      );
      await route.automationManageDaemon.runNow({ id: 'r' });
      await route.automationManageDaemon.moveSchedule({ id: 'r', to: 'local' });
      expect(seen.map((request) => request.request.op)).toEqual([
        'list',
        'create',
        'delete',
        'runNow',
        'moveSchedule',
      ]);
      for (const request of seen) expect(request.revision).toBe(revision);
      expect(descriptors).toHaveLength(5);
      for (const descriptor of descriptors)
        expect(descriptor).toMatchObject({
          clientInstanceId: 'electron-main:automation-manage',
          interfaceKind: 'desktop',
          grants: [AUTOMATION_MANAGE_GRANT],
        });
      expect(ensured).toBe(5);
      expect(route.DAEMON_AUTOMATION_MANAGE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('serves win32 and linux the same way', async () => {
      for (const platform of ['win32', 'linux'] as const) {
        await load(platform);
        seed(['r']);
        store.serveAutomationManage(() => Promise.resolve({ ok: true }));
        await expect(
          route.automationManageDaemon.runNow({ id: 'r' }),
        ).resolves.toEqual({ ok: true });
      }
      // Two fresh module graphs.
    }, 30_000);

    it('is refused before any handler without the manage grant', async () => {
      await load();
      seed(['r']);
      callerGrants = [];
      const owner = jest.fn(() => Promise.resolve({ ok: true }));
      store.serveAutomationManage(owner);
      await expect(
        route.automationManageDaemon.runNow({ id: 'r' }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(owner).not.toHaveBeenCalled();
    });

    it("answers a schedule the daemon's store doesn't hold without asking main", async () => {
      await load();
      seed(['kept']);
      const owner = jest.fn(() => Promise.resolve({ ok: true }));
      store.serveAutomationManage(owner);
      const refused = { ok: false, error: 'Activity not found.' };
      await expect(
        route.automationManageDaemon.delete({ id: 'gone' }, person),
      ).resolves.toEqual(refused);
      await expect(
        route.automationManageDaemon.runNow({ id: 'gone' }),
      ).resolves.toEqual(refused);
      await expect(
        route.automationManageDaemon.moveSchedule({ id: 'gone', to: 'cloud' }),
      ).resolves.toEqual(refused);
      expect(owner).not.toHaveBeenCalled();
    });

    it('keeps who asked in main behind a single-use ticket bound to its operation', async () => {
      await load();
      seed(['r']);
      const taken: unknown[] = [];
      store.serveAutomationManage((request) => {
        const { request: page } = request;
        if (page.op === 'create' || page.op === 'delete') {
          // Nothing about the window rides the wire but the ticket.
          expect(Object.keys(page).sort()).toEqual(
            page.op === 'create'
              ? ['callerTicket', 'op', 'request']
              : ['callerTicket', 'id', 'op'],
          );
          const other = page.op === 'create' ? 'delete' : 'create';
          expect(
            core.takeAutomationManageCaller(other, page.callerTicket),
          ).toBeUndefined();
          taken.push(
            core.takeAutomationManageCaller(page.op, page.callerTicket),
          );
          // Taken once only.
          expect(
            core.takeAutomationManageCaller(page.op, page.callerTicket),
          ).toBeUndefined();
        }
        return Promise.resolve({ ok: true });
      });
      await route.automationManageDaemon.create(
        {
          name: 'Daily',
          schedule: { kind: 'cron', expression: '0 9 * * *' },
          action: { type: 'worktree_pipeline' },
        } as never,
        person,
      );
      await route.automationManageDaemon.delete({ id: 'r' }, person);
      // The take that crossed operations consumed the first tickets; the
      // matching take after it found nothing.
      expect(taken).toEqual([undefined, undefined]);

      store.serveAutomationManage((request) => {
        const { request: page } = request;
        if (page.op === 'create' || page.op === 'delete')
          taken.push(
            core.takeAutomationManageCaller(page.op, page.callerTicket),
          );
        return Promise.resolve({ ok: true });
      });
      taken.length = 0;
      await route.automationManageDaemon.delete({ id: 'r' }, person);
      expect(taken).toEqual([person]);
    });

    it('carries move choices as JSON and passes a choice request through', async () => {
      await load();
      seed(['r']);
      const seen: OwnerRequest[] = [];
      store.serveAutomationManage((request) => {
        seen.push(request);
        return Promise.resolve({
          ok: false,
          needs: 'destination',
          error: 'Choose a cloud project.',
          candidates: [
            { destination: { kind: 'project', projectId: 'p' }, label: 'P' },
          ],
        });
      });
      await expect(
        route.automationManageDaemon.moveSchedule({
          id: 'r',
          to: 'cloud',
          destination: { kind: 'project', projectId: 'p', extra: undefined },
        }),
      ).resolves.toMatchObject({ needs: 'destination' });
      expect(seen[0]?.request).toEqual({
        op: 'moveSchedule',
        id: 'r',
        to: 'cloud',
        destination: { kind: 'project', projectId: 'p' },
      });
    });

    it("carries a page far past the error-detail bound, and keeps main's own error message", async () => {
      await load();
      seed(['r']);
      // A real list: many schedules whose prompts and run output are long.
      const prompt = 'x'.repeat(40_000);
      const activities = Array.from({ length: 60 }, (_, index) => ({
        id: `a${index}`,
        action: { type: 'worktree_prompt', prompt },
      }));
      const recentRuns = Array.from({ length: 100 }, (_, index) => ({
        id: `run${index}`,
        output: prompt.slice(0, 4_000),
      }));
      store.serveAutomationManage((request) => {
        if (request.request.op === 'list')
          return Promise.resolve(
            core.toAutomationManageAnswer({ activities, recentRuns }),
          );
        return Promise.resolve(
          core.automationManageOwnerFailure(
            new Error('Switch to the workspace that owns this automation.'),
          ),
        );
      });
      const listed = await manageRoute().list({});
      expect(listed.activities).toHaveLength(60);
      expect(listed.recentRuns).toHaveLength(100);
      expect(listed.activities[0]).toEqual(activities[0]);
      await expect(manageRoute().runNow({ id: 'r' })).rejects.toMatchObject({
        payload: {
          kind: 'internal',
          message: 'Switch to the workspace that owns this automation.',
        },
      });
      // A create whose prompt is past the error-detail bound still goes.
      const seen: unknown[] = [];
      store.serveAutomationManage((request) => {
        seen.push(request.request);
        return Promise.resolve({ ok: true });
      });
      await manageRoute().create(
        {
          name: 'Long',
          schedule: { kind: 'cron', expression: '0 9 * * *' },
          action: { type: 'worktree_prompt', prompt },
        } as never,
        person,
      );
      expect(seen[0]).toMatchObject({
        op: 'create',
        request: { action: { prompt } },
      });
    });

    it('lets main answer a pending usage-limit resume the store no longer holds', async () => {
      await load();
      seed(['kept']);
      const owner = jest.fn(
        (): Promise<Record<string, CanopyJsonValue>> =>
          Promise.resolve({
            ok: false,
            error: 'This resume is no longer pending.',
          }),
      );
      store.serveAutomationManage(owner);
      await expect(
        manageRoute().delete(
          { id: 'gone', pendingUsageLimitResumeOnly: true },
          person,
        ),
      ).resolves.toEqual({
        ok: false,
        error: 'This resume is no longer pending.',
      });
      expect(owner).toHaveBeenCalledTimes(1);
    });

    it("refuses an answer outside the page's shapes", async () => {
      await load();
      seed(['r']);
      store.serveAutomationManage(() => Promise.resolve({ weird: true }));
      await expect(
        route.automationManageDaemon.runNow({ id: 'r' }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'internal',
          message: 'Automations answered with something unexpected.',
        },
      });
      await expect(route.automationManageDaemon.list({})).rejects.toMatchObject(
        { payload: { kind: 'internal' } },
      );
    });

    it('fails closed with no daemon, and with main not attached', async () => {
      await load();
      seed(['r']);
      const owner = jest.fn(() => Promise.resolve({ ok: true }));
      store.serveAutomationManage(owner);
      reachable = false;
      await expect(
        route.automationManageDaemon.runNow({ id: 'r' }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          message: 'Automations are unavailable. Try again shortly.',
        },
      });
      reachable = true;
      store.serveAutomationManage(null);
      expect(scopes.has('core:automation')).toBe(false);
      await expect(
        route.automationManageDaemon.runNow({ id: 'r' }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.automation.manage.ownerUnavailable',
        },
      });
      expect(owner).not.toHaveBeenCalled();
    });

    it('serves due passes and page requests on the one core:automation scope', async () => {
      await load();
      const pass = jest.fn(() =>
        Promise.resolve({ status: 'done' as const, unconfirmed: [] }),
      );
      const owner = jest.fn(() => Promise.resolve({ ok: true }));
      store.serveAutomationDuePasses(pass);
      store.serveAutomationManage(owner);
      const handler = (): ScopeHandler => {
        const value = scopes.get('core:automation');
        if (!value) throw new Error('no core:automation handler');
        return value;
      };
      const envelope = (request: unknown): WorkerPipelineHostRequest =>
        ({
          requestId: 'r',
          executionId: 'core:automation',
          jobId: '_run',
          stepId: '_run',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date().toISOString(),
          request,
        }) as WorkerPipelineHostRequest;
      const signal = new AbortController().signal;
      const due = {
        action: 'owner.automation.run.execute',
        activityIds: ['r'],
        revision: null,
      };
      const page = {
        action: 'owner.automation.manage',
        revision: null,
        request: { op: 'runNow', id: 'r' },
      };
      await expect(handler()(envelope(due), signal)).resolves.toMatchObject({
        result: { status: 'owner', value: { kind: 'automation.run.execute' } },
      });
      await expect(handler()(envelope(page), signal)).resolves.toMatchObject({
        result: {
          status: 'owner',
          value: { kind: 'automation.manage', response: { ok: true } },
        },
      });
      // Stopping the scheduler keeps the page; a due pass then fails as an
      // unserved scope does.
      store.serveAutomationDuePasses(null);
      await expect(handler()(envelope(due), signal)).resolves.toMatchObject({
        result: { status: 'failure' },
      });
      await expect(handler()(envelope(page), signal)).resolves.toMatchObject({
        result: { status: 'owner' },
      });
      store.serveAutomationManage(null);
      expect(scopes.has('core:automation')).toBe(false);
      expect(pass).toHaveBeenCalledTimes(1);
      expect(owner).toHaveBeenCalledTimes(2);
    });

    const pin = {
      pipelineContentHash: 'a'.repeat(64),
      distributionMode: 'package',
      packageDigest: 'sha256:abc',
    } as const;
    const installRequest = (
      existingAutomationId?: string,
    ): DesktopTypes.InstallSharedAutomationRequest =>
      ({
        share: { id: 'share-1', automation: { name: 'Daily' } },
        bindings: {},
        installedAt: '2026-12-19T09:00:00.000Z',
        source: 'shared',
        ...(existingAutomationId !== undefined && { existingAutomationId }),
      }) as never;

    it('sends installs and review approvals to core-daemon, with who asked behind a ticket (W622)', async () => {
      await load();
      const revision = seed(['r']);
      const seen: OwnerRequest[] = [];
      const taken: unknown[] = [];
      store.serveAutomationManage((request) => {
        seen.push(request);
        const { request: page } = request;
        if (page.op === 'installShared') {
          expect(Object.keys(page).sort()).toEqual(
            page.existingAutomationId === undefined
              ? ['callerTicket', 'op', 'request']
              : ['callerTicket', 'existingAutomationId', 'op', 'request'],
          );
          expect(
            core.takeAutomationManageCaller('create', page.callerTicket),
          ).toBeUndefined();
          return Promise.resolve({
            ok: true,
            automationId: 'new',
            outcome: 'installed',
          });
        }
        if (page.op === 'approveSharedPipelineReview') {
          expect(Object.keys(page).sort()).toEqual([
            'callerTicket',
            'id',
            'installPin',
            'op',
            'runNow',
          ]);
          taken.push(
            core.takeAutomationManageCaller(
              'approveSharedPipelineReview',
              page.callerTicket,
            ),
          );
          return Promise.resolve({
            ok: true,
            activity: { id: 'r' },
            runError: 'The run could not start.',
          });
        }
        if (page.op === 'installCapabilityPackage')
          return Promise.resolve(
            core.toAutomationCapabilityPackageAnswer(
              page.request.stage === 'pipelines'
                ? {
                    pipelines: [
                      {
                        key: 'k',
                        localPipelineId: 'p',
                        pipelineContentHash: 'h',
                        outcome: 'created',
                      },
                    ],
                  }
                : undefined,
            ),
          );
        return Promise.resolve({ ok: true });
      });
      ensured = 0;
      await expect(
        route.automationManageDaemon.installShared(installRequest(), person),
      ).resolves.toEqual({
        ok: true,
        automationId: 'new',
        outcome: 'installed',
      });
      await route.automationManageDaemon.installShared(
        installRequest('r'),
        person,
      );
      await expect(
        route.automationManageDaemon.installCapabilityPackage({
          stage: 'pipelines',
          remoteId: 'share-1',
          packageRef: { digest: 'd' },
        } as never),
      ).resolves.toEqual({
        pipelines: [
          {
            key: 'k',
            localPipelineId: 'p',
            pipelineContentHash: 'h',
            outcome: 'created',
          },
        ],
      });
      await expect(
        route.automationManageDaemon.installCapabilityPackage({
          localAutomationId: 'gone',
          remove: true,
        }),
      ).resolves.toBeUndefined();
      await expect(
        route.automationManageDaemon.approveSharedPipelineReview(
          { id: 'r', installPin: pin, runNow: true },
          person,
        ),
      ).resolves.toEqual({
        ok: true,
        activity: { id: 'r' },
        runError: 'The run could not start.',
      });
      expect(seen.map((request) => request.request.op)).toEqual([
        'installShared',
        'installShared',
        'installCapabilityPackage',
        'installCapabilityPackage',
        'approveSharedPipelineReview',
      ]);
      for (const request of seen) expect(request.revision).toBe(revision);
      expect(taken).toEqual([person]);
      expect(descriptors).toHaveLength(5);
      for (const descriptor of descriptors)
        expect(descriptor).toMatchObject({
          clientInstanceId: 'electron-main:automation-manage',
          grants: [AUTOMATION_MANAGE_GRANT],
        });
      expect(ensured).toBe(5);
    });

    it("answers an install update or a review approval for a schedule the store doesn't hold without asking main (W622)", async () => {
      await load('win32');
      seed(['kept']);
      const owner = jest.fn(() => Promise.resolve({ ok: true }));
      store.serveAutomationManage(owner);
      const refused = { ok: false, error: 'Activity not found.' };
      await expect(
        route.automationManageDaemon.installShared(
          installRequest('gone'),
          person,
        ),
      ).resolves.toEqual(refused);
      await expect(
        route.automationManageDaemon.approveSharedPipelineReview(
          { id: 'gone', installPin: pin },
          person,
        ),
      ).resolves.toEqual(refused);
      expect(owner).not.toHaveBeenCalled();
    }, 30_000);

    it("throws a failed install stage's own message, and refuses an install answer outside its shapes (W622)", async () => {
      await load();
      seed(['r']);
      store.serveAutomationManage(() =>
        Promise.resolve(
          core.automationManageOwnerFailure(
            new Error('This package changed since it was reviewed.'),
          ),
        ),
      );
      await expect(
        route.automationManageDaemon.installCapabilityPackage({
          stage: 'pipelines',
          remoteId: 'share-1',
          packageRef: { digest: 'd' },
        } as never),
      ).rejects.toMatchObject({
        payload: {
          kind: 'internal',
          message: 'This package changed since it was reviewed.',
        },
      });
      store.serveAutomationManage(() =>
        Promise.resolve({ result: { pipelines: 'no' } }),
      );
      await expect(
        route.automationManageDaemon.installCapabilityPackage({
          localAutomationId: 'r',
          remove: true,
        }),
      ).rejects.toMatchObject({
        payload: { message: 'Automations answered with something unexpected.' },
      });
      store.serveAutomationManage(() => Promise.resolve({ ok: true }));
      await expect(
        route.automationManageDaemon.installShared(installRequest(), person),
      ).rejects.toMatchObject({
        payload: { message: 'Automations answered with something unexpected.' },
      });
    });

    it('routes bots:schedules:read through core.automation.manage.list on core-daemon across platforms and fails closed (CAN-9910 W625)', async () => {
      const { IPC_CHANNELS } = jest.requireActual<typeof DesktopTypes>(
        '@canopy/desktop-shared/types',
      );
      expect(IPC_CHANNELS.botsSchedulesRead).toBe('bots:schedules:read');
      const botReadSource = readFileSync(
        path.join(
          __dirname,
          '..',
          '..',
          'ipc',
          'bot-schedules-browser-read.ts',
        ),
        'utf8',
      );
      expect(botReadSource).toContain('automationManageDaemon.list({');
      expect(botReadSource).toContain('includeWorkflowTargets: true');
      expect(botReadSource).toContain("scope: 'selected-context'");
      expect(botReadSource).not.toContain('listAutomationsForCaller');
      expect(botReadSource).not.toContain("import('./automations')");
      const indexSource = readFileSync(
        path.join(__dirname, '..', '..', 'index.ts'),
        'utf8',
      );
      expect(indexSource).toContain('listSchedules: listBotScheduleSources,');

      const BOT = 'bot_01jbz3m4q5r6s7t8v9w0x1y2z3';
      const OTHER = 'bot_01jbz3m4q5r6s7t8v9w0x1y2z4';
      const NOW = new Date('2026-12-19T08:00:00.000Z');

      for (const platform of ['darwin', 'win32'] as const) {
        descriptors = [];
        ensured = 0;
        reachable = true;
        await load(platform);
        const revision = seed(['chat-1', 'foreign-1', 'send-1']);
        const seen: OwnerRequest[] = [];
        store.serveAutomationManage((request) => {
          seen.push(request);
          const answer: Record<string, CanopyJsonValue> = {
            activities: [
              {
                id: 'chat-1',
                name: 'Morning summary',
                enabled: true,
                schedule: {
                  kind: 'cron',
                  expression: '0 9 * * 1-5',
                  timezone: 'local',
                },
                action: {
                  type: 'app_advisor_prompt',
                  prompt: 'SECRET-PROMPT summarize yesterday',
                  botId: BOT,
                },
                target: { kind: 'bot', botId: BOT },
                nextRunAt: '2026-12-19T09:00:00.000Z',
                lastResult: {
                  status: 'failure',
                  completedAt: '2026-12-18T09:00:05.000Z',
                  message: 'SECRET-MESSAGE token refused',
                },
                addedBy: { kind: 'person', label: 'SECRET-ADDED-BY' },
              },
              {
                id: 'foreign-1',
                name: 'SECRET-FOREIGN',
                enabled: true,
                schedule: {
                  kind: 'cron',
                  expression: '0 9 * * 1-5',
                  timezone: 'local',
                },
                action: { type: 'app_advisor_prompt' },
                target: { kind: 'bot', botId: OTHER },
              },
              {
                id: 'send-1',
                name: 'SECRET-SEND',
                enabled: true,
                schedule: {
                  kind: 'cron',
                  expression: '0 9 * * 1-5',
                  timezone: 'local',
                },
                action: {
                  type: 'app_advisor_prompt',
                  purpose: 'scheduled_send',
                },
                target: { kind: 'bot', botId: BOT },
              },
            ],
            recentRuns: [],
          };
          return Promise.resolve(answer);
        });
        const botSchedules =
          await import('../../ipc/bot-schedules-browser-read');
        const handler = botSchedules.createBotSchedulesBrowserRead({
          isBrowserBridge: (event) => event.sender.id === 7,
          isBotsEnabled: () => true,
          listSchedules: botSchedules.listBotScheduleSources,
          timeZone: () => 'Europe/Kyiv',
          now: () => NOW,
        });
        ensured = 0;
        const reply = await handler({ sender: { id: 7 } }, { botId: BOT });
        expect(reply).toEqual({
          status: 'ok',
          timeZone: 'Europe/Kyiv',
          rows: [
            {
              id: 'chat-1',
              name: 'Morning summary',
              kind: 'chat',
              schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
              status: { kind: 'on' },
              nextRunAt: '2026-12-19T09:00:00.000Z',
              lastResult: {
                status: 'failure',
                completedAt: '2026-12-18T09:00:05.000Z',
              },
              local: true,
              switchable: true,
            },
          ],
        });
        const serialized = JSON.stringify(reply);
        for (const secret of [
          'SECRET-PROMPT',
          'SECRET-MESSAGE',
          'SECRET-ADDED-BY',
          'SECRET-FOREIGN',
          'SECRET-SEND',
        ])
          expect(serialized).not.toContain(secret);
        expect(seen).toEqual([
          {
            action: 'owner.automation.manage',
            revision,
            request: {
              op: 'list',
              includeWorkflowTargets: true,
              scope: 'selected-context',
            },
          },
        ]);
        expect(descriptors).toHaveLength(1);
        expect(descriptors[0]).toMatchObject({
          clientInstanceId: 'electron-main:automation-manage',
          interfaceKind: 'desktop',
          grants: [AUTOMATION_MANAGE_GRANT],
        });
        expect(ensured).toBe(1);

        // Fail closed when core-daemon is unreachable (no fallback).
        reachable = false;
        await expect(
          botSchedules.listBotScheduleSources(),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            message: 'Automations are unavailable. Try again shortly.',
          },
        });
        await expect(
          handler({ sender: { id: 7 } }, { botId: BOT }),
        ).resolves.toEqual({ status: 'unreadable' });

        // Fail closed when main's owner session is not attached.
        reachable = true;
        store.serveAutomationManage(null);
        await expect(
          botSchedules.listBotScheduleSources(),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.automation.manage.ownerUnavailable',
          },
        });
        await expect(
          handler({ sender: { id: 7 } }, { botId: BOT }),
        ).resolves.toEqual({ status: 'unreadable' });
      }
    }, 15_000);
  });
}
