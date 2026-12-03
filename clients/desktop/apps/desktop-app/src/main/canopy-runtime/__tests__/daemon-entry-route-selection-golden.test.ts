// CAN-4730 E2-4 golden: on macOS and Linux the desktop runtime sends a
// file-tree:mutate delete, copy and move (worker.filesystem.entry.delete,
// worker.filesystem.entry.copy, worker.filesystem.entry.move) that carry the
// trusted IPC sender to the daemon entry route. A caller without a sender, a
// request the route would refuse (a Remote Control bridge caller, an
// unregistered workspace), and Windows keep the in-process path, and each
// mutation counts its backend and a routed one exactly one outcome, by the
// typed error kind the entry route reports for it. A lost
// daemon outcome is refused as 'may have completed' and never sent again
// (CAN-4733 debt: no durable receipt survives a daemon restart). Before any
// dispatch a selected mutation runs in process when the connected daemon's
// handshake didn't advertise the operation for this caller (an older daemon
// still running after an in-app update) or the daemon can't be reached, and
// each mutation decides again over the current connection.
import { EventEmitter } from 'node:events';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  FileTreeMutationRequest,
  FileTreeMutationResponse,
} from '@canopy/desktop-shared/types';
import {
  resetWorkCounters,
  snapshotWorkCounters,
} from '@canopy/desktop-shared/node/work-counters';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createDaemonEntryRoute,
  type DaemonEntryRoute,
  type DaemonEntryRouteOptions,
} from '../daemon-entry-route';
import {
  DAEMON_ENTRY_PRODUCTION_SELECTION,
  isDaemonEntrySelected,
  routedEntryMutation,
  type CapableDaemonEntryRoute,
  type DaemonEntryCapability,
} from '../daemon-entry-selection';
import { createElectronDaemonCallerLifetime } from '../electron-daemon-caller-lifetime';
import { markUnreachable } from '../electron-daemon-connection';
import type { DaemonFilesRouteSender } from '../daemon-files-route';
import { createDesktopRuntime } from '../desktop-runtime';
import {
  createDaemonEntryCapability,
  isDesktopDaemonFilesRouteTarget,
  type DaemonEntryCapabilityOptions,
} from '../electron-daemon-files-routes';
import { registerWorkspaceTypes } from '../../lib/workspace-registry';
import { bridgeCaller, localCaller } from './daemon-files-route-harness';

type Runtime = ReturnType<typeof createDesktopRuntime>;

class Sender extends EventEmitter implements DaemonFilesRouteSender {
  constructor(readonly id: number) {
    super();
  }
  isDestroyed(): boolean {
    return false;
  }
}

const target = { repoId: 'repo', relativePath: 'a.txt' };
const base = { projectId: 'project', worktreeId: 'task' };

const selectedHost = isDaemonEntrySelected('delete') ? it : it.skip;

let runtime: Runtime | undefined;

beforeEach(() => {
  registerWorkspaceTypes(new Map([['project', 'single-repo']]));
});

afterEach(async () => {
  await runtime?.shutdown();
  runtime = undefined;
  registerWorkspaceTypes(new Map());
});

const MAY_HAVE_COMPLETED =
  'The change may have completed. Check your files before trying again.';

/**
 * The real daemon entry route behind `host`'s admission, over a stub
 * connection whose instruction rejects with `lose`'s error.
 */
function lostOutcomeRoute(
  lose: (connection: AbortController) => Error,
  host: DaemonEntryRouteOptions['host'] = {
    os: 'linux',
    assertMutable: () => Promise.resolve(),
  },
  onFailure?: DaemonEntryRouteOptions['onFailure'],
): {
  route: DaemonEntryRoute;
  instruction: jest.Mock;
} {
  const connection = new AbortController();
  const instruction = jest.fn(() => Promise.reject(lose(connection)));
  const route = createDaemonEntryRoute({
    host,
    hostContext: () => Promise.resolve({ authorityId: 'daemon-authority' }),
    lifetime: createElectronDaemonCallerLifetime(),
    workspaceType: () => 'single-repo',
    resolveWorktreeTargetIds: (projectId, worktreeId) => ({
      projectId,
      worktreeId,
    }),
    connections: () => ({
      get: (): ReturnType<
        ReturnType<DaemonEntryRouteOptions['connections']>['get']
      > =>
        Promise.resolve({
          client: {
            signal: connection.signal,
            instruction,
            query: jest.fn(),
          },
        }),
    }),
    onFailure,
  });
  return { route, instruction };
}

/** Each routed outcome counted for `operation`, by counter name. */
function routedOutcomes(operation: string): Record<string, number> {
  return Object.fromEntries(
    Object.entries(snapshotWorkCounters().route).filter(([name]) =>
      name.startsWith(`files.${operation}.daemon.`),
    ),
  );
}

function entryRoute(): {
  route: DaemonEntryRoute;
  calls: Array<{ operation: string; senderId: number; caller: unknown }>;
} {
  const calls: Array<{ operation: string; senderId: number; caller: unknown }> =
    [];
  return {
    calls,
    route: {
      mutate: (request, context): Promise<FileTreeMutationResponse> => {
        calls.push({
          operation: request.operation,
          senderId: context.sender.id,
          caller: context.caller,
        });
        return Promise.resolve({ operation: request.operation, target });
      },
    },
  };
}

describe('daemon file mutation selection (CAN-4730 E2-4)', () => {
  it('selects delete, copy and move on macOS and Linux only', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect([...DAEMON_ENTRY_PRODUCTION_SELECTION[platform]].sort()).toEqual([
        'copy',
        'delete',
        'move',
      ]);
    }
    expect([...DAEMON_ENTRY_PRODUCTION_SELECTION.win32]).toEqual([]);
    expect(isDaemonEntrySelected('delete', 'win32')).toBe(false);
    expect(isDaemonEntrySelected('move', null)).toBe(false);
  });

  selectedHost(
    'sends a file-tree delete, copy and move with a sender to the daemon entry route',
    async () => {
      const entry = entryRoute();
      const hosts: unknown[] = [];
      runtime = createDesktopRuntime({
        shutdownTimeoutMs: 1_000,
        daemonEntryRoute: (host) => {
          hosts.push(host);
          return entry.route;
        },
        daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
      });
      const sender = new Sender(7);
      const caller = localCaller(sender);
      const removed = await runtime.deleteFileTreeEntryForLegacyIpc(
        { ...base, operation: 'delete', target },
        { caller },
        { sender },
      );
      const transfers: Array<
        Extract<FileTreeMutationRequest, { operation: 'copy' | 'move' }>
      > = [
        { ...base, operation: 'copy', source: target, target },
        { ...base, operation: 'move', source: target, target },
      ];
      for (const request of transfers)
        await runtime.transferFileTreeEntryForLegacyIpc(
          request,
          { caller },
          { sender },
        );

      expect(removed).toEqual({ operation: 'delete', target });
      expect(entry.calls).toEqual(
        ['delete', 'copy', 'move'].map((operation) => ({
          operation,
          senderId: 7,
          caller,
        })),
      );
      // The route checks the runtime's own mutation host before any daemon contact.
      expect(hosts).toHaveLength(3);
      expect(hosts[0]).toBe(hosts[2]);
    },
  );

  it('keeps a mutation without a trusted sender in process', async () => {
    const entry = entryRoute();
    runtime = createDesktopRuntime({
      shutdownTimeoutMs: 1_000,
      daemonEntryRoute: () => entry.route,
      daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
    });
    // The advisor actions host has no window, so it dispatches in process,
    // where this workspace, unknown on disk, is refused.
    await expect(
      runtime.deleteFileTreeEntryForLegacyIpc(
        { ...base, operation: 'delete', target },
        { caller: localCaller(new Sender(7)) },
      ),
    ).rejects.toBeDefined();
    expect(entry.calls).toEqual([]);
  });

  selectedHost(
    'waits for an in-flight daemon-routed mutation before shutdown resolves',
    async () => {
      let finish: (response: FileTreeMutationResponse) => void = () =>
        undefined;
      const pending = new Promise<FileTreeMutationResponse>((resolve) => {
        finish = resolve;
      });
      const local = createDesktopRuntime({
        shutdownTimeoutMs: 5_000,
        daemonEntryRoute: (): DaemonEntryRoute => ({ mutate: () => pending }),
        daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
      });
      const sender = new Sender(7);
      const removed = local.deleteFileTreeEntryForLegacyIpc(
        { ...base, operation: 'delete', target },
        { caller: localCaller(sender) },
        { sender },
      );
      let stopped = false;
      const shutdown = local.shutdown().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stopped).toBe(false);
      finish({ operation: 'delete', target });
      await expect(removed).resolves.toEqual({ operation: 'delete', target });
      await shutdown;
      expect(stopped).toBe(true);
    },
  );
});

describe('a request the daemon entry route would refuse stays in process (CAN-4730 E2-4)', () => {
  const refusedCases = [
    {
      name: 'a Remote Control bridge caller',
      projectId: 'project',
      caller: (sender: Sender): CanopyCallerDescriptor =>
        bridgeCaller(sender, 'controller-device'),
    },
    {
      name: 'an unregistered workspace',
      projectId: 'unregistered',
      caller: (sender: Sender): CanopyCallerDescriptor => localCaller(sender),
    },
  ];

  it.each(refusedCases)(
    'keeps a delete, copy and move from $name in process',
    async ({ projectId, caller }) => {
      const entry = entryRoute();
      runtime = createDesktopRuntime({
        shutdownTimeoutMs: 1_000,
        daemonEntryRoute: () => entry.route,
        daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
      });
      const sender = new Sender(5);
      const scoped = { projectId, worktreeId: 'task' };
      const settled = (call: Promise<unknown>): Promise<unknown> =>
        call.catch(() => undefined);
      await settled(
        runtime.deleteFileTreeEntryForLegacyIpc(
          { ...scoped, operation: 'delete', target },
          { caller: caller(sender) },
          { sender },
        ),
      );
      for (const operation of ['copy', 'move'] as const)
        await settled(
          runtime.transferFileTreeEntryForLegacyIpc(
            { ...scoped, operation, source: target, target },
            { caller: caller(sender) },
            { sender },
          ),
        );
      expect(entry.calls).toEqual([]);
    },
  );
});

describe('a lost daemon entry outcome (CAN-4730 E2-4, CAN-4733 debt)', () => {
  const requests: Array<
    Extract<FileTreeMutationRequest, { operation: 'delete' | 'copy' | 'move' }>
  > = [
    { ...base, operation: 'delete', target },
    { ...base, operation: 'copy', source: target, target },
    { ...base, operation: 'move', source: target, target },
  ];

  it.each(requests)(
    'refuses a $operation whose reply was abandoned and sends it once',
    async (request) => {
      const { route, instruction } = lostOutcomeRoute(
        () =>
          new CanopyClientError({
            kind: 'unavailable',
            message: 'The response was abandoned.',
            retry: { kind: 'same_idempotency_key' },
          }),
      );
      const sender = new Sender(3);
      await expect(
        route.mutate(request, { sender, caller: localCaller(sender) }),
      ).rejects.toThrow(MAY_HAVE_COMPLETED);
      expect(instruction).toHaveBeenCalledTimes(1);
    },
  );

  it.each(requests)(
    'refuses a $operation whose daemon connection ended mid-call, as on a restart, and never resends it',
    async (request) => {
      const { route, instruction } = lostOutcomeRoute((connection) => {
        connection.abort();
        return new CanopyClientError({
          kind: 'cancelled',
          message: 'The daemon connection closed.',
          retry: { kind: 'never' },
        });
      });
      const sender = new Sender(4);
      await expect(
        route.mutate(request, { sender, caller: localCaller(sender) }),
      ).rejects.toThrow(MAY_HAVE_COMPLETED);
      expect(instruction).toHaveBeenCalledTimes(1);
    },
  );
});

describe('daemon entry route counters (CAN-4730 E2-4)', () => {
  selectedHost(
    'counts each routed delete, copy and move as daemon and served',
    async () => {
      const entry = entryRoute();
      runtime = createDesktopRuntime({
        shutdownTimeoutMs: 1_000,
        daemonEntryRoute: () => entry.route,
        daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
      });
      const sender = new Sender(7);
      const caller = localCaller(sender);
      resetWorkCounters();
      await runtime.deleteFileTreeEntryForLegacyIpc(
        { ...base, operation: 'delete', target },
        { caller },
        { sender },
      );
      for (const operation of ['copy', 'move'] as const)
        await runtime.transferFileTreeEntryForLegacyIpc(
          { ...base, operation, source: target, target },
          { caller },
          { sender },
        );

      expect(snapshotWorkCounters().route).toMatchObject({
        'files.delete.daemon': 1,
        'files.copy.daemon': 1,
        'files.move.daemon': 1,
      });
      for (const operation of ['delete', 'copy', 'move'])
        expect(routedOutcomes(operation)).toEqual({
          [`files.${operation}.daemon.served`]: 1,
        });
    },
  );

  const typedRefusal =
    (
      kind: 'permission_denied' | 'not_found' | 'unavailable',
      message: string,
    ) =>
    (): Error =>
      new CanopyClientError({
        kind,
        message,
        retry:
          kind === 'unavailable'
            ? { kind: 'same_idempotency_key' }
            : { kind: 'never' },
      });
  const admitted: DaemonEntryRouteOptions['host'] = {
    os: 'linux',
    assertMutable: () => Promise.resolve(),
  };
  const failures: Array<{
    name: string;
    request: Extract<
      FileTreeMutationRequest,
      { operation: 'delete' | 'copy' | 'move' }
    >;
    lose: () => Error;
    host: DaemonEntryRouteOptions['host'];
    sent: number;
    thrown: string;
    counted: string;
  }> = [
    {
      // The daemon's mutation fence refuses its reserved workspaces' writes.
      name: 'a fence refusal as permission_denied',
      request: { ...base, operation: 'delete', target },
      lose: typedRefusal('permission_denied', 'This scope is read-only.'),
      host: admitted,
      sent: 1,
      thrown: 'This scope is read-only.',
      counted: 'files.delete.daemon.failed.permission_denied',
    },
    {
      name: 'a missing source as not_found',
      request: { ...base, operation: 'copy', source: target, target },
      lose: typedRefusal('not_found', 'The source does not exist.'),
      host: admitted,
      sent: 1,
      thrown: 'The source does not exist.',
      counted: 'files.copy.daemon.failed.not_found',
    },
    {
      // The entry adapter converts a lost outcome before the hook sees it.
      name: 'an abandoned reply as untyped',
      request: { ...base, operation: 'move', source: target, target },
      lose: typedRefusal('unavailable', 'The response was abandoned.'),
      host: admitted,
      sent: 1,
      thrown: MAY_HAVE_COMPLETED,
      counted: 'files.move.daemon.failed.untyped',
    },
    {
      name: 'a host refusal before any daemon contact as untyped',
      request: { ...base, operation: 'move', source: target, target },
      lose: () => new Error('Not sent.'),
      host: {
        os: 'linux',
        assertMutable: () =>
          Promise.reject(
            Object.assign(new Error('ENOENT: no such worktree'), {
              code: 'ENOENT',
            }),
          ),
      },
      sent: 0,
      thrown: 'ENOENT: no such worktree',
      counted: 'files.move.daemon.failed.untyped',
    },
  ];

  for (const { name, request, lose, host, sent, thrown, counted } of failures)
    selectedHost(
      `counts ${name} through the real entry route, once`,
      async () => {
        const instructions: jest.Mock[] = [];
        runtime = createDesktopRuntime({
          shutdownTimeoutMs: 1_000,
          daemonEntryRoute: (_runtimeHost, onFailure) => {
            const routed = lostOutcomeRoute(lose, host, onFailure);
            instructions.push(routed.instruction);
            return routed.route;
          },
          daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
        });
        const sender = new Sender(7);
        const context = { caller: localCaller(sender) };
        resetWorkCounters();
        await expect(
          request.operation === 'delete'
            ? runtime.deleteFileTreeEntryForLegacyIpc(request, context, {
                sender,
              })
            : runtime.transferFileTreeEntryForLegacyIpc(request, context, {
                sender,
              }),
        ).rejects.toThrow(thrown);

        expect(instructions).toHaveLength(1);
        expect(instructions[0]).toHaveBeenCalledTimes(sent);
        expect(routedOutcomes(request.operation)).toEqual({ [counted]: 1 });
      },
    );

  it('counts a mutation kept in process as direct', async () => {
    const entry = entryRoute();
    runtime = createDesktopRuntime({
      shutdownTimeoutMs: 1_000,
      daemonEntryRoute: () => entry.route,
      daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
    });
    resetWorkCounters();
    await runtime
      .deleteFileTreeEntryForLegacyIpc(
        { ...base, operation: 'delete', target },
        { caller: localCaller(new Sender(7)) },
      )
      .catch(() => undefined);

    const route = snapshotWorkCounters().route;
    expect(route).toMatchObject({ 'files.delete.direct': 1 });
    expect(route).not.toHaveProperty(['files.delete.daemon']);
  });
});

const ENTRY_OPERATIONS = [
  'worker.filesystem.entry.delete',
  'worker.filesystem.entry.copy',
  'worker.filesystem.entry.move',
];

/** A handshake's advertised operations: an older daemon lacks the entry ones. */
function advertised(names: readonly string[]): {
  has(kind: string, name: string): boolean;
} {
  return { has: (kind, name) => kind === 'operations' && names.includes(name) };
}

const OLDER_DAEMON = advertised(['worker.filesystem.roots.list']);
const CAPABLE_DAEMON = advertised([
  'worker.filesystem.roots.list',
  ...ENTRY_OPERATIONS,
]);

/** Sessions served in order; each entry is a handshake or a get failure. */
function sessions(
  ...served: Array<{ has(kind: string, name: string): boolean } | Error>
): {
  options: DaemonEntryCapabilityOptions;
  get: jest.Mock;
  instruction: jest.Mock;
} {
  const instruction = jest.fn(() =>
    Promise.reject(new Error('No entry instruction may reach this daemon.')),
  );
  let next = 0;
  const get = jest.fn(() => {
    const session = served[Math.min(next, served.length - 1)];
    next += 1;
    return session instanceof Error
      ? Promise.reject(session)
      : Promise.resolve({
          client: {
            manifest: session,
            signal: new AbortController().signal,
            instruction,
            query: jest.fn(),
          },
        });
  });
  return {
    get,
    instruction,
    options: {
      lifetime: createElectronDaemonCallerLifetime(),
      hostContext: () => Promise.resolve({ authorityId: 'daemon-authority' }),
      connections: () => ({ get }),
    },
  };
}

/** The production capability over `served`, with a route that records each mutation it serves. */
function capableRoute(served: ReturnType<typeof sessions>): {
  route: CapableDaemonEntryRoute;
  mutate: jest.Mock;
} {
  const mutate = jest.fn(
    (
      request: (typeof ENTRY_REQUESTS)[number],
    ): Promise<FileTreeMutationResponse> =>
      Promise.resolve({ operation: request.operation, target }),
  );
  return {
    mutate,
    route: { mutate, capability: createDaemonEntryCapability(served.options) },
  };
}

interface ServedSessions {
  options: DaemonEntryCapabilityOptions;
  get: jest.Mock;
  instruction: jest.Mock;
}

/**
 * Sessions whose first get sees the requesting window navigate away, which
 * aborts its owner. With 'cancelled' that get then fails as the real
 * connection does for a closed owner; with 'capable' or 'not_capable' the
 * handshake still resolves, from a daemon that advertised the entry
 * operations or an older one, as the navigation lands. Later gets serve a
 * capable daemon, as a fresh document's would.
 */
function navigatingSessions(
  sender: Sender,
  settle: 'cancelled' | 'capable' | 'not_capable',
): ServedSessions {
  const instruction = jest.fn(() =>
    Promise.reject(new Error('No entry instruction may reach this daemon.')),
  );
  let calls = 0;
  const get = jest.fn((_caller: CanopyCallerDescriptor, owner: AbortSignal) => {
    calls += 1;
    const navigating = calls === 1;
    if (navigating) {
      sender.emit('did-navigate');
      if (settle === 'cancelled' && owner.aborted)
        return Promise.reject(
          new CanopyClientError({
            kind: 'cancelled',
            message: 'Desktop connection owner is closed.',
            retry: { kind: 'never' },
          }),
        );
    }
    return Promise.resolve({
      client: {
        manifest:
          navigating && settle === 'not_capable'
            ? OLDER_DAEMON
            : CAPABLE_DAEMON,
        signal: new AbortController().signal,
        instruction,
        query: jest.fn(),
      },
    });
  });
  return {
    get,
    instruction,
    options: {
      lifetime: createElectronDaemonCallerLifetime(),
      hostContext: () => Promise.resolve({ authorityId: 'daemon-authority' }),
      connections: () => ({ get }),
    },
  };
}

/** The production entry route and its capability check over `served`. */
function productionRoute(served: ServedSessions): CapableDaemonEntryRoute {
  const production = createDaemonEntryRoute({
    host: { os: 'linux', assertMutable: () => Promise.resolve() },
    hostContext: served.options.hostContext,
    lifetime: served.options.lifetime,
    workspaceType: () => 'single-repo',
    resolveWorktreeTargetIds: (projectId, worktreeId) => ({
      projectId,
      worktreeId,
    }),
    connections: () => ({ get: served.get }),
  });
  return {
    mutate: (entry, context): Promise<FileTreeMutationResponse> =>
      production.mutate(entry, context),
    capability: createDaemonEntryCapability(served.options),
  };
}

const ENTRY_REQUESTS: Array<
  Extract<FileTreeMutationRequest, { operation: 'delete' | 'copy' | 'move' }>
> = [
  { ...base, operation: 'delete', target },
  { ...base, operation: 'copy', source: target, target },
  { ...base, operation: 'move', source: target, target },
];

function routeOnce(
  route: CapableDaemonEntryRoute,
  request: (typeof ENTRY_REQUESTS)[number],
  direct: jest.Mock,
  sender = new Sender(9),
): Promise<FileTreeMutationResponse> | undefined {
  return routedEntryMutation(
    {
      entryRoute: () => route,
      routeTarget: () => true,
      host: { os: 'linux', assertMutable: () => Promise.resolve() },
      direct,
    },
    request,
    localCaller(sender),
    { sender },
  );
}

describe('daemon entry capability, decided before any dispatch (CAN-4730 E2-4)', () => {
  const inProcess = (): jest.Mock =>
    jest.fn(() => Promise.resolve({ operation: 'direct', target }));

  selectedHost.each(ENTRY_REQUESTS)(
    'keeps a $operation in process when the daemon did not advertise it (an older daemon)',
    async (request) => {
      const served = sessions(OLDER_DAEMON);
      const production = createDaemonEntryRoute({
        host: { os: 'linux', assertMutable: () => Promise.resolve() },
        hostContext: served.options.hostContext,
        lifetime: served.options.lifetime,
        workspaceType: () => 'single-repo',
        resolveWorktreeTargetIds: (projectId, worktreeId) => ({
          projectId,
          worktreeId,
        }),
        connections: () => ({ get: served.get }),
      });
      const direct = inProcess();
      resetWorkCounters();

      await expect(
        routeOnce(
          {
            mutate: (entry, context) => production.mutate(entry, context),
            capability: createDaemonEntryCapability(served.options),
          },
          request,
          direct,
        ),
      ).resolves.toEqual({ operation: 'direct', target });
      expect(direct).toHaveBeenCalledTimes(1);
      expect(served.instruction).not.toHaveBeenCalled();
      expect(routedOutcomes(request.operation)).toEqual({
        [`files.${request.operation}.daemon.not_capable`]: 1,
      });
      expect(snapshotWorkCounters().route).not.toHaveProperty([
        `files.${request.operation}.daemon`,
      ]);
    },
  );

  selectedHost(
    'routes a delete, copy and move to a daemon that advertised them',
    async () => {
      const served = sessions(CAPABLE_DAEMON);
      const { route, mutate } = capableRoute(served);
      const direct = inProcess();
      resetWorkCounters();
      for (const request of ENTRY_REQUESTS)
        await expect(routeOnce(route, request, direct)).resolves.toEqual({
          operation: request.operation,
          target,
        });

      expect(mutate).toHaveBeenCalledTimes(3);
      expect(direct).not.toHaveBeenCalled();
      for (const { operation } of ENTRY_REQUESTS) {
        expect(snapshotWorkCounters().route).toMatchObject({
          [`files.${operation}.daemon`]: 1,
        });
        expect(routedOutcomes(operation)).toEqual({
          [`files.${operation}.daemon.served`]: 1,
        });
      }
    },
  );

  selectedHost(
    'decides again for each mutation, over the current connection',
    async () => {
      const served = sessions(CAPABLE_DAEMON, OLDER_DAEMON, CAPABLE_DAEMON);
      const { route, mutate } = capableRoute(served);
      const direct = inProcess();
      const [remove] = ENTRY_REQUESTS;
      resetWorkCounters();
      for (let attempt = 0; attempt < 3; attempt += 1)
        await routeOnce(route, remove, direct);

      expect(served.get).toHaveBeenCalledTimes(3);
      expect(mutate).toHaveBeenCalledTimes(2);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(routedOutcomes('delete')).toEqual({
        'files.delete.daemon.served': 2,
        'files.delete.daemon.not_capable': 1,
      });
    },
  );

  selectedHost(
    'keeps a mutation in process when the daemon cannot be reached, and asks again for the next',
    async () => {
      const down = new Error('No daemon.');
      markUnreachable(down, 'connection_lost');
      const served = sessions(down, CAPABLE_DAEMON);
      const { route, mutate } = capableRoute(served);
      const direct = inProcess();
      const [remove] = ENTRY_REQUESTS;
      resetWorkCounters();

      await expect(routeOnce(route, remove, direct)).resolves.toEqual({
        operation: 'direct',
        target,
      });
      await expect(routeOnce(route, remove, direct)).resolves.toEqual({
        operation: 'delete',
        target,
      });
      expect(served.get).toHaveBeenCalledTimes(2);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(routedOutcomes('delete')).toEqual({
        'files.delete.daemon.fallback.connection_lost': 1,
        'files.delete.daemon.served': 1,
      });
    },
  );

  selectedHost(
    'lets the route report a failure that is not unreachable, typed, and never runs it in process',
    async () => {
      const closed = new CanopyClientError({
        kind: 'cancelled',
        message: 'The requesting window closed or reloaded.',
        retry: { kind: 'never' },
      });
      const served = sessions(closed);
      const direct = inProcess();
      const mutate = jest.fn(
        (): Promise<FileTreeMutationResponse> => Promise.reject(closed),
      );
      const [remove] = ENTRY_REQUESTS;
      const sender = new Sender(9);
      resetWorkCounters();

      await expect(
        routedEntryMutation(
          {
            entryRoute: (_host, onFailure) => ({
              mutate: (request): Promise<FileTreeMutationResponse> => {
                onFailure(new CanopyOperationError(closed.payload), request);
                return mutate();
              },
              capability: createDaemonEntryCapability(served.options),
            }),
            routeTarget: () => true,
            host: { os: 'linux', assertMutable: () => Promise.resolve() },
            direct,
          },
          remove,
          localCaller(sender),
          { sender },
        ),
      ).rejects.toBe(closed);
      expect(served.get).toHaveBeenCalledTimes(1);
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(direct).not.toHaveBeenCalled();
      expect(snapshotWorkCounters().route).toMatchObject({
        'files.delete.daemon': 1,
      });
      expect(routedOutcomes('delete')).toEqual({
        'files.delete.daemon.failed.cancelled': 1,
      });
    },
  );

  const WINDOW_GONE = 'The requesting window closed or reloaded.';

  /** A navigated-away window's mutation ran nowhere and counted only its cancellation. */
  function expectNothingRan(
    served: ServedSessions,
    direct: jest.Mock,
    operation: string,
  ): void {
    expect(served.get).toHaveBeenCalledTimes(1);
    expect(served.instruction).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
    expect(routedOutcomes(operation)).toEqual({
      [`files.${operation}.daemon.failed.cancelled`]: 1,
    });
    expect(snapshotWorkCounters().route).not.toHaveProperty([
      `files.${operation}.daemon`,
    ]);
  }

  selectedHost.each(ENTRY_REQUESTS)(
    'runs no $operation for a window that navigated while the daemon was asked',
    async (request) => {
      const sender = new Sender(9);
      const served = navigatingSessions(sender, 'cancelled');
      const direct = inProcess();
      resetWorkCounters();

      await expect(
        routeOnce(productionRoute(served), request, direct, sender),
      ).rejects.toThrow(WINDOW_GONE);
      expectNothingRan(served, direct, request.operation);
    },
  );

  selectedHost.each(['capable', 'not_capable'] as const)(
    'runs no mutation for a window that navigated as the daemon answered %s',
    async (settle) => {
      const sender = new Sender(9);
      const served = navigatingSessions(sender, settle);
      const direct = inProcess();
      const [remove] = ENTRY_REQUESTS;
      resetWorkCounters();

      await expect(
        routeOnce(productionRoute(served), remove, direct, sender),
      ).rejects.toThrow(WINDOW_GONE);
      expectNothingRan(served, direct, 'delete');
    },
  );

  selectedHost(
    'runs a mutation the daemon cannot serve in process through the runtime',
    async () => {
      const entry = entryRoute();
      runtime = createDesktopRuntime({
        shutdownTimeoutMs: 1_000,
        daemonEntryRoute: () => ({
          mutate: (request, context): Promise<FileTreeMutationResponse> =>
            entry.route.mutate(request, context),
          capability: (): Promise<DaemonEntryCapability> =>
            Promise.resolve({ kind: 'not_capable' }),
        }),
        daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
      });
      const sender = new Sender(7);
      resetWorkCounters();
      // In process this workspace is unknown on disk, so the in-process path
      // refuses it; the route never sees the request.
      await runtime
        .deleteFileTreeEntryForLegacyIpc(
          { ...base, operation: 'delete', target },
          { caller: localCaller(sender) },
          { sender },
        )
        .catch(() => undefined);

      expect(entry.calls).toEqual([]);
      const route = snapshotWorkCounters().route;
      expect(route).toMatchObject({
        'files.delete.direct': 1,
        'files.delete.daemon.not_capable': 1,
      });
      expect(route).not.toHaveProperty(['files.delete.daemon']);
    },
  );
});
