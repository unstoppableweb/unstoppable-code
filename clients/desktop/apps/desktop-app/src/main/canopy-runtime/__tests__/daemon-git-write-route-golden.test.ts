/**
 * CAN-4731: a window's Git writes on the daemon route. Which IPC channel
 * reaches which daemon operation, when a write stays in process, and that a
 * routed write is sent once and never resent after its reply is lost.
 */
import type {
  CanopyCallerDescriptor,
  WorkerGitCheckoutScope,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import {
  createDaemonGitWriteRoute,
  DAEMON_GIT_WRITE_PRODUCTION_SELECTION,
  RoutedGitWriteDispatcher,
  type DaemonGitWriteClient,
  type DaemonGitWriteOperation,
  type DesktopGitWriteDispatcher,
} from '../daemon-git-write-route';
import { createElectronDaemonCallerLifetime } from '../electron-daemon-caller-lifetime';
import { markUnreachable } from '../electron-daemon-connection';
import {
  bridgeCaller,
  FakeSender,
  localCaller,
} from './daemon-files-route-harness';

jest.mock('../daemon-git-environment', () => ({
  daemonGitRequestExecution: (
    family: string,
  ): { childEnvironment: Record<string, string> } => ({
    childEnvironment: { FAMILY: family },
  }),
}));

const AUTHORITY = 'daemon-authority';
const HEAD = 'a'.repeat(40);
const scope: WorkerGitCheckoutScope = {
  workspaceId: 'project',
  worktreeId: 'task',
};

const ALL: readonly DaemonGitWriteOperation[] = [
  'worker.git.checkout',
  'worker.git.branch.rename',
  'worker.git.fetch',
  'worker.git.pull',
  'worker.git.push',
];

/** Granted on the daemon, but always sent in process (see the selection). */
const KEPT = [
  'worker.git.branch.delete',
  'worker.git.branch.create',
  'worker.git.commit',
  'worker.git.merge',
] as const;

/**
 * Each IPC channel and the daemon operations its handler's projections send.
 * worktree:rename-branch runs core.worktree.branch.rename, whose Git effect
 * is worker.git.branch.rename. github:commit-and-push keeps
 * worker.git.commit in process and sends its push (CAN-4731);
 * github:merge-local-branches keeps worker.git.merge and
 * worktree:create-branch keeps worker.git.branch.create in process.
 */
const CHANNELS: ReadonlyArray<
  readonly [channel: string, operations: readonly DaemonGitWriteOperation[]]
> = [
  [
    'github:commit-and-push',
    ['worker.git.fetch', 'worker.git.pull', 'worker.git.push'],
  ],
  [
    'github:push-only',
    ['worker.git.fetch', 'worker.git.pull', 'worker.git.push'],
  ],
  ['github:pull', ['worker.git.fetch', 'worker.git.pull']],
  ['worktree:switch-branch', ['worker.git.checkout']],
  ['worktree:rename-branch', ['worker.git.branch.rename']],
];

interface Sent {
  readonly name: string;
  readonly params: unknown;
  readonly options: unknown;
}

function fakeClient(
  offered: ReadonlySet<string> = new Set(ALL),
  reply: () => Promise<unknown> = () => Promise.resolve({ ok: true }),
): { client: DaemonGitWriteClient; sent: Sent[]; close: () => void } {
  const sent: Sent[] = [];
  const controller = new AbortController();
  const client: DaemonGitWriteClient = {
    signal: controller.signal,
    manifest: { has: (_kind, name) => offered.has(name) },
    instruction: jest
      .fn()
      .mockImplementation((name: string, params: unknown, options: unknown) => {
        sent.push({ name, params, options });
        return reply();
      }),
  };
  return { client, sent, close: () => controller.abort() };
}

function harness(
  options: {
    readonly client?: DaemonGitWriteClient;
    readonly connect?: () => Promise<{ client: DaemonGitWriteClient }>;
    readonly platform?: 'darwin' | 'linux' | 'win32';
    readonly type?: WorkspaceType;
  } = {},
): {
  dispatcher: (sender?: FakeSender) => RoutedGitWriteDispatcher;
  direct: string[];
} {
  const direct: string[] = [];
  const inProcess = jest.fn().mockImplementation((name: string) => {
    direct.push(name);
    return Promise.resolve({ inProcess: true });
  });
  // The in-process dispatcher: every Git write projection's overloads.
  const runtime: DesktopGitWriteDispatcher = { instruction: inProcess };
  const route = createDaemonGitWriteRoute({
    lifetime: createElectronDaemonCallerLifetime(),
    connections: () => ({
      get: (): Promise<{ client: DaemonGitWriteClient }> =>
        options.connect?.() ??
        Promise.resolve({ client: options.client ?? fakeClient().client }),
    }),
    hostContext: () => Promise.resolve({ authorityId: AUTHORITY }),
    workspaceType: () => options.type ?? 'single-repo',
    resolveWorktreeTargetIds: (projectId, worktreeId) => ({
      projectId,
      worktreeId,
    }),
    platform: options.platform ?? 'darwin',
  });
  return {
    dispatcher: (sender) =>
      new RoutedGitWriteDispatcher(route, runtime, sender && { sender }),
    direct,
  };
}

/** Sends one write of `operation` as `caller`. */
function send(
  dispatcher: RoutedGitWriteDispatcher,
  operation: DaemonGitWriteOperation | (typeof KEPT)[number],
  caller: CanopyCallerDescriptor,
): Promise<unknown> {
  const call = { caller, metadata: { idempotencyKey: 'key' } };
  switch (operation) {
    case 'worker.git.checkout':
      return dispatcher.instruction(operation, { scope, branch: 'main' }, call);
    case 'worker.git.branch.create':
      return dispatcher.instruction(
        operation,
        { scope, name: 'new', startPoint: { branch: 'main', remote: false } },
        call,
      );
    case 'worker.git.branch.rename':
      return dispatcher.instruction(
        operation,
        { scope, name: 'renamed' },
        call,
      );
    case 'worker.git.branch.delete':
      return dispatcher.instruction(
        operation,
        {
          scope: { workspaceId: scope.workspaceId },
          branch: 'old',
          deletion: { kind: 'force' },
        },
        call,
      );
    case 'worker.git.fetch':
      return dispatcher.instruction(operation, { scope, prune: false }, call);
    case 'worker.git.pull':
      return dispatcher.instruction(
        operation,
        { scope, branch: 'main', strategy: 'rebase' },
        call,
      );
    case 'worker.git.commit':
      return dispatcher.instruction(
        operation,
        { scope, message: 'change', expectedHeadSha: HEAD },
        call,
      );
    case 'worker.git.push':
      return dispatcher.instruction(
        operation,
        {
          scope,
          remote: 'origin',
          branch: 'main',
          expectedLocalHeadSha: HEAD,
          expectedRemoteHeadSha: null,
          setUpstream: true,
        },
        call,
      );
    case 'worker.git.merge':
      return dispatcher.instruction(
        operation,
        { scope, sourceBranch: 'task', baseBranch: 'main' },
        call,
      );
  }
}

describe('daemon Git write route (CAN-4731)', () => {
  it('selects five Git writes on macOS and Linux, none on Windows, and never the ones kept in process', () => {
    expect([...DAEMON_GIT_WRITE_PRODUCTION_SELECTION.darwin].sort()).toEqual(
      [...ALL].sort(),
    );
    expect([...DAEMON_GIT_WRITE_PRODUCTION_SELECTION.linux].sort()).toEqual(
      [...ALL].sort(),
    );
    expect([...DAEMON_GIT_WRITE_PRODUCTION_SELECTION.win32]).toEqual([]);
    for (const kept of KEPT)
      expect([...DAEMON_GIT_WRITE_PRODUCTION_SELECTION.darwin]).not.toContain(
        kept,
      );
    expect(
      [...CHANNELS.flatMap(([, operations]) => operations)].sort(),
    ).toEqual(expect.arrayContaining([...ALL].sort()));
  });

  it.each(CHANNELS)(
    "sends %s's Git writes to the daemon once each, with the mapped scope and the write environment",
    async (_channel, operations) => {
      const { client, sent } = fakeClient();
      const { dispatcher, direct } = harness({ client });
      const sender = new FakeSender(7);
      for (const operation of operations)
        await send(dispatcher(sender), operation, localCaller(sender));
      expect(direct).toEqual([]);
      expect(sent.map(({ name }) => name)).toEqual(operations);
      for (const { params, options } of sent) {
        expect(params).toMatchObject({
          scope: { ...scope, authorityId: AUTHORITY },
        });
        expect(options).toMatchObject({
          metadata: { idempotencyKey: 'key' },
          execution: { childEnvironment: { FAMILY: 'repository-write' } },
        });
      }
    },
  );

  it('keeps branch delete and create, commit and merge, a call without a window sender, a bridge caller, Windows and Cowork in process', async () => {
    const { client, sent } = fakeClient();
    const sender = new FakeSender(7);
    const mac = harness({ client });
    for (const kept of KEPT)
      await send(mac.dispatcher(sender), kept, localCaller(sender));
    await send(mac.dispatcher(), 'worker.git.fetch', localCaller(sender));
    await send(
      mac.dispatcher(sender),
      'worker.git.fetch',
      bridgeCaller(sender, 'controller'),
    );
    const windows = harness({ client, platform: 'win32' });
    await send(
      windows.dispatcher(sender),
      'worker.git.fetch',
      localCaller(sender),
    );
    const cowork = harness({ client, type: 'cowork' });
    await send(
      cowork.dispatcher(sender),
      'worker.git.fetch',
      localCaller(sender),
    );
    expect(sent).toEqual([]);
    expect([...mac.direct, ...windows.direct, ...cowork.direct]).toEqual([
      ...KEPT,
      'worker.git.fetch',
      'worker.git.fetch',
      'worker.git.fetch',
      'worker.git.fetch',
    ]);
  });

  it('keeps a write in process when the daemon does not offer it, or cannot be reached before dispatch', async () => {
    const sender = new FakeSender(7);
    const { client, sent } = fakeClient(new Set());
    const unoffered = harness({ client });
    await send(
      unoffered.dispatcher(sender),
      'worker.git.pull',
      localCaller(sender),
    );
    const unreachable = harness({
      connect: () => {
        const down = new Error('no daemon');
        markUnreachable(down, 'connection_lost');
        return Promise.reject(down);
      },
    });
    await send(
      unreachable.dispatcher(sender),
      'worker.git.pull',
      localCaller(sender),
    );
    expect(sent).toEqual([]);
    expect([...unoffered.direct, ...unreachable.direct]).toEqual([
      'worker.git.pull',
      'worker.git.pull',
    ]);
  });

  it('refuses a write whose reply is lost as "may have completed", sending it once and never in process', async () => {
    const sender = new FakeSender(7);
    let close = (): void => undefined;
    const lost = fakeClient(undefined, () => {
      close();
      return Promise.reject(new Error('connection closed'));
    });
    close = lost.close;
    const { dispatcher, direct } = harness({ client: lost.client });
    await expect(
      send(dispatcher(sender), 'worker.git.fetch', localCaller(sender)),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(lost.sent.map(({ name }) => name)).toEqual(['worker.git.fetch']);
    expect(direct).toEqual([]);
  });
});
