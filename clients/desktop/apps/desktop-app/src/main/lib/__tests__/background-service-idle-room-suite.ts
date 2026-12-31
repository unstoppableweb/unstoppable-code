import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import {
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  cloudAccountEndpointAuthority,
} from '@canopy/protocol/canopy-core';
import { createDaemonCloudAccountRoute } from '../../canopy-cloud/daemon-account-route';
import { daemonGitRequestExecution } from '../../canopy-runtime/daemon-git-environment';
import { ELECTRON_MAIN_CLIENT_IDS } from '../../canopy-runtime/electron-daemon-client-ids';
import {
  createElectronDaemonConnectionService,
  ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS,
  type ElectronDaemonConnectionService,
  type ElectronDaemonRefusalNote,
  type ElectronDaemonSession,
} from '../../canopy-runtime/electron-daemon-connection';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../../canopy-runtime/electron-daemon-host';

type Session = ElectronDaemonSession<ElectronDaemonClient>;

const PROJECT = 'room-project';
export const COWORK_PROJECT = 'room-cowork';
const WORKTREE = '6f0d3c1e-2a4b-4c5d-8e6f-112001120011';
const BRANCH = 'feat/agent-room';
const CLOUD = {
  baseUrl: 'http://127.0.0.1:9',
  wellKnownNamespace: 'canopy',
  apiNamespace: 'desktop-app',
};
const PINNED = Object.entries(ELECTRON_MAIN_CLIENT_IDS)
  .filter(([, { lane }]) => lane === 'pinned')
  .map(([id]) => id);

const windows = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `electron-web-contents:${index}`);

function git(cwd: string, ...args: string[]): string {
  const environment = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_'),
  );
  return execFileSync('git', args, {
    cwd,
    env: Object.fromEntries(environment),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function seedProjects(
  dataRoot: string,
  repoPath: string,
  coworkFolder: string,
): Promise<void> {
  await mkdir(repoPath, { recursive: true });
  git(repoPath, 'init', '--quiet', '-b', 'main');
  git(repoPath, 'config', 'user.email', 'test@example.org');
  git(repoPath, 'config', 'user.name', 'Test');
  git(repoPath, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(repoPath, 'README.md'), 'init\n');
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '--quiet', '-m', 'init');
  const workspaces = join(dataRoot, 'workspaces');
  await mkdir(join(workspaces, PROJECT), { recursive: true });
  await mkdir(join(workspaces, COWORK_PROJECT));
  const save = (path: string, value: object): Promise<void> =>
    writeFile(join(workspaces, path), JSON.stringify(value));
  await save('index.json', {
    version: 1,
    workspaces: [
      { id: PROJECT, name: PROJECT, type: 'single-repo', color: '#fff' },
      {
        id: COWORK_PROJECT,
        name: COWORK_PROJECT,
        type: 'cowork',
        color: '#fff',
      },
    ],
  });
  await save(join(PROJECT, 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath,
    repos: [],
  });
  await save(join(COWORK_PROJECT, 'workspace.json'), {
    version: 1,
    type: 'cowork',
    externalPath: coworkFolder,
    repos: [],
  });
  await save(join(PROJECT, 'worktrees.json'), {
    version: 2,
    worktrees: [
      {
        uuid: WORKTREE,
        displayName: 'amber-otter',
        branchName: BRANCH,
        createdAt: '2026-12-27T00:00:00.000Z',
        setupPhase: 'git-pending',
      },
    ],
  });
}

interface App {
  readonly repoPath: string;
  readonly coworkFolder: string;
  readonly authorityId: string;
  readonly service: ElectronDaemonConnectionService<ElectronDaemonClient>;
  readonly refusals: readonly ElectronDaemonRefusalNote[];
  readonly open: (ids: readonly string[]) => Promise<Session[]>;
  readonly connected: () => number;
  readonly createChat: () => Promise<unknown>;
  readonly addCheckout: () => Promise<unknown>;
}

export function withApp(run: (app: App) => Promise<void>): Promise<void> {
  return jest.isolateModulesAsync(() => runApp(run));
}

async function runApp(run: (app: App) => Promise<void>): Promise<void> {
  const { createFakeSecretProtection } =
    await import('@canopy/core-runtime/platform/testing');
  const { releaseDaemonChatHostPortsForTests } =
    await import('../../../../../core-daemon/src/chat-host-ports');
  const { startCanopyDaemon } =
    await import('../../../../../core-daemon/src/daemon');
  const { DAEMON_AGENT_WORKER } =
    await import('../../../../../core-daemon/src/execution-hosts');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'room-')));
  const closers: (() => Promise<unknown>)[] = [
    (): Promise<void> => rm(root, { recursive: true, force: true }),
  ];
  try {
    const dataRoot = join(root, 'data');
    const repoPath = join(root, 'repo');
    const coworkFolder = join(root, 'work-folder');
    await mkdir(dataRoot, { mode: 0o700 });
    await seedProjects(dataRoot, repoPath, coworkFolder);
    const ownerSecret = randomBytes(32);
    const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
    const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
    closers.push(() => {
      releaseDaemonChatHostPortsForTests();
      return Promise.resolve();
    });
    const daemon = await startCanopyDaemon({
      dataRoot,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      secureDataRoot: join(root, 'secure'),
      coworkManagedDirName: '.canopy',
      environment: process.env,
      ownerSecret,
      toolsNamespace: 'canopy',
      agentWorker: DAEMON_AGENT_WORKER,
      terminals: {},
      w5Host: true,
      secretProtectionFor: () => kit.port,
      cloudAccount: { cloud: CLOUD, activationSelected: true },
    });
    closers.push(() => daemon.stop('test'));
    const endpoint = {
      kind: 'socket' as const,
      path: daemon.descriptor.endpoint.path,
      auth: {
        secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
        dataRootHash,
      },
    };
    const owner = await connectCanopyClient({
      endpoint,
      ownerProof: (connectionId) =>
        createCanopyOwnerProof(ownerSecret, connectionId, dataRootHash),
      clientName: 'agent-room-owner',
      clientVersion: '0',
      definitions: {
        queries: {},
        instructions: {
          ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
          ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
        },
        streams: CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
      },
    });
    closers.push(() => owner.close());
    await owner.instruction('core.client.lease.acquire', {
      clientInstanceId: 'electron-main:owner',
      interfaceKind: 'desktop',
      label: 'Agent room test',
      interactive: false,
      foreground: false,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: randomUUID() },
    });
    await owner.openStream(
      'core.mutationFence.activity',
      {},
      { onFrame: () => undefined },
    );
    await owner.instruction('core.mutationFence.publish', {
      kind: 'snapshot',
      epoch: 1,
      fenced: [],
      revision: CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
    });

    const { authorityId } = owner.identity;
    if (authorityId === null) throw new Error('The service has no authority');
    const signIn = createDaemonCloudAccountRoute({
      selected: true,
      current: () => Promise.resolve(null),
      endpointAuthority: () => cloudAccountEndpointAuthority(CLOUD),
    });
    const refusals: ElectronDaemonRefusalNote[] = [];
    const clients: ElectronDaemonClient[] = [];
    const lifetime = new AbortController();
    const service = createElectronDaemonConnectionService<ElectronDaemonClient>(
      {
        enabled: true,
        authorityId,
        attach: async () => {
          const client = await connectCanopyClient({
            endpoint,
            clientName: 'agent-room-app',
            clientVersion: '0',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
            desktopPeerProof: (connectionId) =>
              createCanopyDesktopPeerProof(
                ownerSecret,
                connectionId,
                dataRootHash,
              ),
          });
          clients.push(client);
          return client;
        },
        onSession: (session) => signIn.observe(session),
        onRefusal: (note) => refusals.push(note),
      },
    );
    closers.push(async () => {
      lifetime.abort();
      await service.dispose();
    });
    const session = (clientInstanceId: string): Promise<Session> =>
      service.get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId,
          authorityId,
          interfaceKind: 'desktop',
          grants: [],
        },
        lifetime.signal,
      );
    await run({
      repoPath,
      coworkFolder,
      authorityId,
      service,
      refusals,
      open: async (ids) => {
        const opened: Session[] = [];
        for (const id of ids) opened.push(await session(id));
        await signIn.idle();
        return opened;
      },
      connected: () => clients.filter(({ signal }) => !signal.aborted).length,
      createChat: async () => {
        const { client } = await session('electron-main:agent-chat-creation');
        const commandId = randomUUID();
        return client.instruction('core.chat.create', {
          projectId: PROJECT,
          worktreeId: WORKTREE,
          commandId,
          action: {
            type: 'chat.create_tab',
            tabId: 'agent-chat',
            providerType: 'claude',
            executionHarness: 'claude',
            model: 'opus',
          },
          _meta: { idempotencyKey: commandId },
        });
      },
      addCheckout: async () => {
        const { client } = await session('desktop-core-git');
        return client.instruction(
          'worker.git.worktree.add',
          {
            scope: { workspaceId: PROJECT, worktreeId: WORKTREE, authorityId },
            branch: BRANCH,
            startPoint: 'main',
            revision: 5,
          },
          { execution: daemonGitRequestExecution('repository-write') },
        );
      },
    });
  } finally {
    for (const close of closers.reverse()) await close();
  }
}

export function registerBackgroundServiceIdleRoomSuite(): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix('room for agent work on a real background service (CAN-11200)', () => {
    const expectAgentWork = async (app: App): Promise<void> => {
      await expect(app.createChat()).resolves.toMatchObject({
        outcome: 'applied',
      });
      await expect(app.addCheckout()).resolves.toMatchObject({
        branch: BRANCH,
        created: true,
      });
      expect(git(app.repoPath, 'worktree', 'list', '--porcelain')).toContain(
        `branch refs/heads/${BRANCH}`,
      );
      expect(app.refusals).toEqual([]);
    };

    it("creates an agent's chat and checkout when every session is taken but none is working, though each follows the sign-in", () =>
      withApp(async (app) => {
        await app.open(windows(ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS));
        expect(app.connected()).toBe(ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS);
        await expectAgentWork(app);
        expect(app.connected()).toBe(ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS);
      }));

    it('keeps the session that carries sign-in changes open when idle sessions make room', () =>
      withApp(async (app) => {
        const [signIn] = await app.open([
          'desktop-cloud-account-custody',
          ...windows(ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS),
        ]);
        await expectAgentWork(app);
        expect(signIn?.signal.aborted).toBe(false);
        expect(app.connected()).toBe(
          ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS + 1,
        );
      }));

    it("creates an agent's chat and checkout beside the app's permanent sessions and 16 working windows", () =>
      withApp(async (app) => {
        for (const { lease } of await app.open([...PINNED, ...windows(16)]))
          lease.register('in-use', () => Promise.resolve());
        await expectAgentWork(app);
        expect(app.connected()).toBe(PINNED.length + 16 + 2);
      }));

    it('closes no working session for agent work, and reports the refusal once with the sessions in use', () =>
      withApp(async (app) => {
        const pinned = PINNED.slice(0, 2);
        const working = await app.open([
          ...pinned,
          ...windows(ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS),
        ]);
        for (const { lease } of working)
          lease.register('in-use', () => Promise.resolve());
        for (const refused of [app.createChat, app.addCheckout])
          await expect(refused()).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
        expect(working.every(({ signal }) => !signal.aborted)).toBe(true);
        expect(app.refusals).toEqual([
          {
            reason: 'no_free_session',
            hold: 'none',
            onDemand: ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS,
            onDemandLimit: ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS,
            pinned: pinned.length,
            shared: 0,
          },
        ]);
      }));
  });
}
