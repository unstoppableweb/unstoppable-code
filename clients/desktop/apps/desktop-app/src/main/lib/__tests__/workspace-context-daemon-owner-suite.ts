import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import * as electron from 'electron';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import {
  createDaemonWorkspaceContextStore,
  type DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  IPC_CHANNELS,
  type WorkspaceContext,
  type WorkspaceContextBroadcast,
} from '@canopy/desktop-shared/types';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import type {
  CoreWorkspaceContextEvent,
  CoreWorkspaceContextSetParams,
  CoreWorkspaceContextSyncAccountParams,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonWorkspaceItemsRoute,
  type DaemonWorkspaceItemsClient,
  type DaemonWorkspaceItemsSession,
} from '../../canopy-runtime/daemon-workspace-items-route';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { registerWorkspaceContextHandlers } from '../../ipc/workspace-context';
import * as accountStore from '../canopy-cloud-account-store';
import { getWorkspaceContextFilePath } from '../paths';
import * as contextService from '../workspace-context-service';

const SET = 'core.workspace.context.set';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const IN_ORG_A: WorkspaceContext = {
  kind: 'organization',
  organizationId: ORG_A,
};
const IN_ORG_B: WorkspaceContext = {
  kind: 'organization',
  organizationId: ORG_B,
};
const PERSONAL: WorkspaceContext = { kind: 'personal' };

type Outage =
  | 'latched'
  | 'unreachable'
  | 'lease lapsed'
  | 'older daemon'
  | 'lost after the send';

interface RunningDaemon {
  readonly store: DaemonWorkspaceContextStore;
  readonly session: DaemonWorkspaceItemsSession;
}

function account(
  id: string,
  organizationIds: readonly string[],
): accountStore.CanopyCloudAccountEntry {
  return {
    apiKey: `key-${id}`,
    capabilities: [],
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    account: { id },
    organizations: organizationIds.map((organizationId) => ({
      id: organizationId,
      name: organizationId,
      role: 'MEMBER',
    })),
  } as unknown as accountStore.CanopyCloudAccountEntry;
}

export function registerWorkspaceContextDaemonOwnerSuite(): void {
  describe('core-daemon is the only owner of the workspace context (CAN-9912)', () => {
    let daemon: RunningDaemon | null;
    let latched: boolean;
    let failNextSet: 'lease lapsed' | 'lost after the send' | null;
    let unserved: boolean;
    let setGate: Promise<void> | null;
    let sets: CoreWorkspaceContextSetParams[];
    let service: contextService.WorkspaceContextService;
    let broadcasts: WorkspaceContextBroadcast[];
    let signedIn: accountStore.CanopyCloudAccountEntry | null;
    let accountListener: (
      entry: accountStore.CanopyCloudAccountEntry | null,
    ) => void;
    const leaseListeners = new Set<() => void>();
    const spies: jest.SpyInstance[] = [];

    const savedText = (): string =>
      readFileSync(getWorkspaceContextFilePath(), 'utf8');
    const saved = (): unknown =>
      (JSON.parse(savedText()) as { byAccount: unknown }).byAccount;

    function saveFromAnEarlierRelease(
      byAccount: Record<string, { context: string; revision: number }>,
    ): string {
      const path = getWorkspaceContextFilePath();
      mkdirSync(dirname(path), { recursive: true });
      const text = `${JSON.stringify({ version: 1, byAccount }, null, 2)}\n`;
      writeFileSync(path, text);
      return text;
    }

    function startDaemon(): RunningDaemon {
      const lifetime = new AbortController();
      const store = createDaemonWorkspaceContextStore({
        dataRoot: dirname(getWorkspaceContextFilePath()),
      });
      const overTheWire = async <Result>(
        work: Promise<Result>,
      ): Promise<Result> => {
        try {
          return await work;
        } catch (error) {
          throw error instanceof CanopyOperationError
            ? new CanopyClientError(error.payload)
            : error;
        }
      };
      const setContext = async (
        params: CoreWorkspaceContextSetParams,
      ): Promise<unknown> => {
        sets.push(params);
        await setGate;
        const failure = failNextSet;
        failNextSet = null;
        if (unserved)
          throw new CanopyClientError({
            kind: 'capability_unavailable',
            message: `${SET} is not available on this connection.`,
            retry: { kind: 'never' },
          });
        if (failure === 'lease lapsed')
          throw new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          });
        if (failure === 'lost after the send') {
          lifetime.abort();
          throw new CanopyClientError({
            kind: 'unavailable',
            message: 'The connection closed.',
            retry: { kind: 'never' },
          });
        }
        return overTheWire(store.set(params.context, params.expectedRevision));
      };
      const client = {
        signal: lifetime.signal,
        manifest: {
          has: (_section: string, operation: string): boolean =>
            !(unserved && operation === SET),
        },
        query: () => overTheWire(store.get()),
        instruction: (name: string, params: unknown): Promise<unknown> =>
          name === SET
            ? setContext(params as CoreWorkspaceContextSetParams)
            : overTheWire(
                store.syncAccount(
                  params as CoreWorkspaceContextSyncAccountParams,
                ),
              ),
        openStream: (
          _name: string,
          _params: unknown,
          options?: { readonly signal?: AbortSignal },
        ) => {
          const pending: CoreWorkspaceContextEvent[] = [];
          let closed = false;
          let wake = (): void => undefined;
          const unsubscribe = store.subscribe((event) => {
            pending.push(event);
            wake();
          });
          const close = (): void => {
            closed = true;
            unsubscribe();
            wake();
          };
          options?.signal?.addEventListener('abort', close, { once: true });
          async function* frames(): AsyncGenerator<unknown> {
            while (!closed) {
              const item = pending.shift();
              if (item) yield { kind: 'item', item };
              else
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
            }
          }
          return Promise.resolve({ frames: frames(), close });
        },
      } as unknown as DaemonWorkspaceItemsClient;
      return {
        store,
        session: {
          signal: lifetime.signal,
          client,
          lease: {
            register: (_key, issue): (() => void) => {
              void issue({ leaseId: 'lease' }, client);
              return (): void => undefined;
            },
          },
        },
      };
    }

    async function until(done: () => boolean): Promise<void> {
      const deadline = performance.now() + 10_000;
      while (!done() && performance.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(done()).toBe(true);
      await service.whenIdle();
    }

    function changeAccount(
      next: accountStore.CanopyCloudAccountEntry | null,
    ): void {
      signedIn = next;
      accountListener(next);
    }

    async function begin(outage: Outage): Promise<void> {
      if (outage === 'latched') latched = true;
      else if (outage === 'unreachable') daemon = null;
      else if (outage === 'older daemon') unserved = true;
      else failNextSet = outage;
      await service.whenIdle();
    }

    function recover(outage: Outage): void {
      latched = false;
      unserved = false;
      if (outage === 'unreachable' || outage === 'lost after the send')
        daemon = startDaemon();
      for (const listener of leaseListeners) listener();
    }

    beforeEach(() => {
      daemon = null;
      latched = false;
      failNextSet = null;
      unserved = false;
      setGate = null;
      sets = [];
      broadcasts = [];
      signedIn = account('acct-a', [ORG_A]);
      accountListener = (): void => undefined;
      spies.push(
        jest
          .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
          .mockImplementation(() =>
            Promise.resolve({ status: 'ok', entry: signedIn }),
          ),
        jest
          .spyOn(accountStore, 'subscribeCanopyCloudAccountChanges')
          .mockImplementation((listener) => {
            accountListener = listener;
            return (): void => undefined;
          }),
      );
      const route = createDaemonWorkspaceItemsRoute({
        platform: () => 'linux',
        isLatched: () => latched,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'authority' }),
        getSession: () =>
          daemon
            ? Promise.resolve(daemon.session)
            : Promise.reject(
                markUnreachable(new Error('dial failed'), 'connect_timeout'),
              ),
        onLeaseActive: (listener) => {
          leaseListeners.add(listener);
          return (): void => {
            leaseListeners.delete(listener);
          };
        },
      });
      service = contextService.createWorkspaceContextService({
        daemonBridge: route.workspaceContextBridge,
      });
      service.subscribe((state) => broadcasts.push(state));
    });

    afterEach(() => {
      service.dispose();
      leaseListeners.clear();
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it.each([
      'latched',
      'unreachable',
      'lease lapsed',
      'older daemon',
      'lost after the send',
    ] as const)(
      'refuses a switch with a temporary error and writes nothing itself: %s',
      async (outage) => {
        const before = saveFromAnEarlierRelease({
          'acct-a': { context: `org:${ORG_A}`, revision: 4 },
        });
        daemon = startDaemon();
        await service.initialize();
        expect(service.getState()).toMatchObject({
          context: IN_ORG_A,
          revision: 4,
        });

        await begin(outage);
        const refusal: unknown = await service.setContext(PERSONAL, 4).then(
          () => null,
          (error: unknown) => error,
        );
        expect(refusal).toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(readErrorClassification(refusal)?.code).toBe(
          'external.service_unavailable',
        );
        expect(service.getState()).toMatchObject({
          context: IN_ORG_A,
          revision: 4,
        });
        expect(broadcasts).toEqual([]);
        expect(savedText()).toBe(before);

        recover(outage);
        await expect(service.setContext(PERSONAL, 4)).resolves.toMatchObject({
          context: PERSONAL,
          revision: 5,
        });
        expect(saved()).toEqual({
          'acct-a': { context: 'personal', revision: 5 },
        });
      },
    );

    it('shows the selection an earlier release saved while core-daemon is down at startup, and core-daemon then takes over the same one', async () => {
      const before = saveFromAnEarlierRelease({
        'acct-a': { context: `org:${ORG_A}`, revision: 4 },
      });
      await service.initialize();
      expect(service.getState()).toMatchObject({
        context: IN_ORG_A,
        revision: 4,
      });
      expect(savedText()).toBe(before);

      recover('unreachable');
      await until(() => daemon?.store.accountId() === 'acct-a');
      await expect(daemon?.store.get()).resolves.toMatchObject({
        context: IN_ORG_A,
        revision: 4,
      });
      expect(savedText()).toBe(before);
      await expect(service.setContext(PERSONAL, 4)).resolves.toMatchObject({
        context: PERSONAL,
        revision: 5,
      });
    });

    it('drops an organization the person left during an outage from view at once, and leaves the saved change to core-daemon', async () => {
      const before = saveFromAnEarlierRelease({
        'acct-a': { context: `org:${ORG_A}`, revision: 4 },
      });
      daemon = startDaemon();
      await service.initialize();
      latched = true;
      changeAccount(account('acct-a', []));
      await service.whenIdle();
      expect(service.getState()).toMatchObject({
        context: PERSONAL,
        organizations: [],
      });
      expect(broadcasts.map(({ reason }) => reason)).toEqual(['departed']);
      expect(savedText()).toBe(before);

      recover('latched');
      await until(() => savedText() !== before);
      expect(service.getState().context).toEqual(PERSONAL);
      expect(saved()).toEqual({
        'acct-a': {
          context: 'personal',
          revision: service.getState().revision,
        },
      });
    });

    it('follows an account change during an outage without writing, then core-daemon restores each account its own selection', async () => {
      const before = saveFromAnEarlierRelease({
        'acct-a': { context: `org:${ORG_A}`, revision: 4 },
        'acct-b': { context: `org:${ORG_B}`, revision: 2 },
      });
      daemon = startDaemon();
      await service.initialize();
      latched = true;
      changeAccount(account('acct-b', [ORG_B]));
      await service.whenIdle();
      expect(service.accountId()).toBe('acct-b');
      expect(service.getState().context).toEqual(IN_ORG_B);
      expect(savedText()).toBe(before);

      recover('latched');
      await until(() => daemon?.store.accountId() === 'acct-b');
      expect(service.getState().context).toEqual(IN_ORG_B);
      expect(saved()).toMatchObject({
        'acct-a': { context: `org:${ORG_A}`, revision: 4 },
        'acct-b': { context: `org:${ORG_B}` },
      });
    });

    it('keeps a switch with the account it was pressed for when the account changes before or during the call', async () => {
      saveFromAnEarlierRelease({
        'acct-a': { context: `org:${ORG_A}`, revision: 4 },
        'acct-b': { context: `org:${ORG_B}`, revision: 2 },
      });
      daemon = startDaemon();
      await service.initialize();

      let release = (): void => undefined;
      setGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const during = service.setContext(PERSONAL, 4);
      await new Promise((resolve) => setImmediate(resolve));
      expect(sets).toHaveLength(1);
      changeAccount(account('acct-b', [ORG_B]));
      release();
      await during;
      await service.whenIdle();
      setGate = null;
      expect(service.getState().context).toEqual(IN_ORG_B);
      expect(saved()).toMatchObject({
        'acct-a': { context: 'personal', revision: 5 },
        'acct-b': { context: `org:${ORG_B}` },
      });

      changeAccount(account('acct-a', [ORG_A]));
      await expect(service.setContext(PERSONAL)).rejects.toMatchObject({
        name: 'WorkspaceContextError',
        code: 'stale-revision',
      });
      expect(sets).toHaveLength(1);
      expect(saved()).toMatchObject({
        'acct-b': { context: `org:${ORG_B}` },
      });
    });

    it('answers a window that closes during the switch, tells the open one, and shows an outage as temporary', async () => {
      saveFromAnEarlierRelease({
        'acct-a': { context: `org:${ORG_A}`, revision: 4 },
      });
      daemon = startDaemon();
      await service.initialize();
      const window = (
        id: number,
      ): {
        closed: boolean;
        isDestroyed: () => boolean;
        webContents: { id: number; send: jest.Mock };
      } => {
        const opened = {
          closed: false,
          isDestroyed: (): boolean => opened.closed,
          webContents: { id, send: jest.fn() },
        };
        return opened;
      };
      const asking = window(1);
      const other = window(2);
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      spies.push(
        jest
          .spyOn(contextService, 'getWorkspaceContextService')
          .mockReturnValue(service),
        jest
          .spyOn(electron.BrowserWindow, 'getAllWindows')
          .mockReturnValue([asking, other] as never),
        jest.spyOn(electron.ipcMain, 'handle').mockImplementation(((
          channel: string,
          handler: (event: unknown, request: unknown) => Promise<unknown>,
        ) => {
          handlers.set(channel, handler);
        }) as never),
      );
      registerWorkspaceContextHandlers();
      const set = handlers.get(IPC_CHANNELS.workspaceContextSet);
      if (!set) throw new Error('workspace-context:set missing');
      const event = { sender: asking.webContents };

      let release = (): void => undefined;
      setGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reply = set(event, { context: PERSONAL, expectedRevision: 4 });
      await new Promise((resolve) => setImmediate(resolve));
      asking.closed = true;
      release();
      await expect(reply).resolves.toMatchObject({
        context: PERSONAL,
        revision: 5,
      });
      expect(asking.webContents.send).not.toHaveBeenCalled();
      expect(other.webContents.send).toHaveBeenCalledWith(
        IPC_CHANNELS.workspaceContextChanged,
        expect.objectContaining({ context: PERSONAL, reason: 'switch' }),
      );

      latched = true;
      const rejection: unknown = await set(
        { sender: other.webContents },
        { context: IN_ORG_A, expectedRevision: 5 },
      ).then(
        () => null,
        (error: unknown) => error,
      );
      if (!(rejection instanceof Error)) throw new Error('not refused');
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.workspaceContextSet,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      expect(decoded?.appError).toMatchObject({
        code: 'external.service_unavailable',
      });
      expect(decoded?.operationFailure).toMatchObject({
        status: 'unavailable',
        retry: { kind: 'same_request' },
      });
    });
  });
}
