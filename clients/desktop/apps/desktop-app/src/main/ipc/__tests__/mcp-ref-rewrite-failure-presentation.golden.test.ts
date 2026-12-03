/**
 * CAN-8603: what someone sees when moving an MCP server's references fails.
 * The production `mcp-servers:rewrite-refs` registration runs the real
 * rewrite over a temporary data root. One project scope's chats move; a scope
 * a newer app version wrote refuses, so the move is left incomplete. The
 * renderer gets the move-incomplete copy and retry advice `never` with
 * effects unknown, never a generic Try again, and presenting the failure
 * never sends the call again. A refused request stays Something went wrong
 * and writes nothing.
 *
 * Runs the real IPC registration, rewrite, chat storage, outcome adapter,
 * rejection conversion, preload restore and renderer resolver. The paired
 * controller adds the real hidden-bridge preload and bridge window over
 * faked Electron IPC, the real host session over an encrypted in-memory
 * relay, and the controller's RPC peer.
 */
import type * as ElectronMock from '../../../__tests__/electronMock';

type MockListener = (event: { sender: unknown }, ...args: unknown[]) => void;
type MockHandler = (
  event: { sender: unknown },
  ...args: unknown[]
) => Promise<unknown>;

/** Faked Electron IPC: main's handlers, and the hidden bridge page. */
const mockIpc = {
  raw: false,
  main: new Map<string, MockListener>(),
  page: new Map<string, MockListener>(),
  handlers: new Map<string, MockHandler>(),
  /** Calls each registered handler received. */
  calls: new Map<string, number>(),
  bridgeContents: undefined as unknown,
  /** Electron's invoke: the handler's rejection behind its own prefix. */
  invoke: async (
    sender: unknown,
    channel: string,
    args: unknown[],
  ): Promise<unknown> => {
    const handler = mockIpc.handlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    mockIpc.calls.set(channel, (mockIpc.calls.get(channel) ?? 0) + 1);
    try {
      return await handler({ sender }, ...args);
    } catch (rejection) {
      throw new Error(
        `Error invoking remote method '${channel}': ${String(rejection)}`,
      );
    }
  },
};

jest.mock('../app-error-policy', () => ({
  ipcShowsRawErrorDetail: (): boolean => mockIpc.raw,
}));

jest.mock('electron', () => {
  const actual = jest.requireActual<typeof ElectronMock>('electron');
  class MockBridgeWindow extends actual.BrowserWindow {
    constructor() {
      super();
      const contents = Object.assign(this.webContents, {
        id: 41,
        send: (channel: string, ...args: unknown[]): void =>
          mockIpc.page.get(channel)?.({ sender: contents }, ...args),
      });
      mockIpc.bridgeContents = contents;
    }
    override loadURL(): Promise<void> {
      jest.requireActual('../../../preload/remote-bridge');
      return Promise.resolve();
    }
  }
  return {
    ...actual,
    BrowserWindow: MockBridgeWindow,
    ipcMain: {
      ...actual.ipcMain,
      on: (channel: string, listener: MockListener): void => {
        mockIpc.main.set(channel, listener);
      },
      handle: (channel: string, handler: MockHandler): void => {
        mockIpc.handlers.set(channel, handler);
      },
    },
    ipcRenderer: {
      on: (channel: string, listener: MockListener): void => {
        mockIpc.page.set(channel, listener);
      },
      send: (channel: string, ...args: unknown[]): void =>
        mockIpc.main.get(channel)?.(
          { sender: mockIpc.bridgeContents },
          ...args,
        ),
      invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
        mockIpc.invoke(mockIpc.bridgeContents, channel, args),
    },
  };
});

import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetResolvedCanopyDataDirForTests } from '@canopy/execution-engine/canopy-paths';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import {
  decodeIpcAppError,
  extractIpcErrorMessage,
} from '@canopy/desktop-shared/ipc/app-error-rejection';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  getAppErrorDefinition,
  type AppErrorCode,
} from '@canopy/protocol/app-errors';
import { readChatStorageDiscoveryIndex } from '../../lib/chat-storage-discovery';
import { getWorkspaceDir } from '../../lib/paths';
import { MCP_SERVER_REF_REWRITE_INCOMPLETE } from '../../mcp/server-ref-rewrite';
import type { ChatScopeKey } from '../../services/chat-state-contracts';
import {
  ChatStateService,
  resetChatStateServiceForTests,
} from '../../services/chat-state-service';
import { ChatStateV2Repository } from '../../services/chat-state-v2-repository';
import {
  createBridgeWindow,
  type HostBridge,
} from '../../remote-control/host/bridge-window';
import { RemoteHostSession } from '../../remote-control/host/host-session';
import { RemoteUploadStore } from '../../remote-control/host/uploads';
import {
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../../remote-control/remote-protocol';
import { RpcPeer } from '../../remote-control/transport/rpc-peer';
import {
  flushRelay,
  InMemoryRelayHub,
} from '../../remote-control/__tests__/in-memory-relay';
import {
  createTestDevice,
  openControlSession,
} from '../../remote-control/__tests__/session-pair';
import { registerMcpServerHandlers } from '../mcp-servers';
import { registerIpcHandler } from '../register';
import {
  resolveIpcAppError,
  resolveIpcOperationFailure as resolvePreloadOperationFailure,
  restoreIpcAppError,
} from '../../../preload/ipc-app-errors';
import { resolveIpcOperationFailure } from '../../../renderer/src/lib/ipc-operation-failure';

Object.assign(globalThis, {
  window: {
    appErrors: {
      resolve: resolveIpcAppError,
      resolveOperationFailure: resolvePreloadOperationFailure,
    },
  },
});

registerMcpServerHandlers(() => null);

const PROJECT_ID = 'can-8603-project';
const MOVED_SCOPE = 'moved-scope';
const NEWER_SCOPE = 'newer-scope';
const OLD_REF = { serverId: 'custom:old', configId: 'default' };
const NEW_REF = { serverId: 'custom:new', configId: 'default' };
const moveRequest = {
  from: [{ serverId: OLD_REF.serverId }],
  to: NEW_REF,
};
const localWindow = { id: 7 };

let dataDir = '';
const previousDataDir = process.env.CANOPY_DATA_DIR;

/** A project with one chat per scope, each selecting the old server. */
async function seedProject(): Promise<void> {
  dataDir = await mkdtemp(join(tmpdir(), 'can-8603-rewrite-'));
  process.env.CANOPY_DATA_DIR = dataDir;
  resetResolvedCanopyDataDirForTests();
  const workspaceRoot = getWorkspaceDir(PROJECT_ID);
  const repository = (): ChatStateV2Repository =>
    new ChatStateV2Repository({
      deltaJournalIdleCheckpointMs: 3_600_000,
      resolvePaths: (scope: ChatScopeKey) => ({
        tabs: join(workspaceRoot, 'chats', `${scope.worktreeId}.json`),
        archives: join(
          workspaceRoot,
          'chat-archives',
          `${scope.worktreeId}.json`,
        ),
        journal: join(
          workspaceRoot,
          'chat-journals',
          `${scope.worktreeId}.jsonl`,
        ),
      }),
    });
  const seeding = repository();
  for (const worktreeId of [MOVED_SCOPE, NEWER_SCOPE]) {
    const chatId = `${worktreeId}-chat`;
    await seeding.replaceCompatibilityTabs(
      { projectId: PROJECT_ID, worktreeId },
      {
        version: 1,
        activeTabId: chatId,
        tabs: [
          {
            id: chatId,
            title: 'Uses the old server',
            createdAt: '2026-12-01T00:00:00.000Z',
            providerType: 'claude',
            messages: [],
            pluginSelections: {
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [],
              mcpServerRefs: [OLD_REF],
            },
          },
        ],
      },
      { authoritative: true },
    );
  }
  await seeding.drainAll();
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(
    join(workspaceRoot, 'workspace.json'),
    `${JSON.stringify({ version: 1, type: 'cowork', repos: [] }, null, 2)}\n`,
  );
  // A newer app version wrote this scope, so this one refuses to load it.
  const manifest = join(
    workspaceRoot,
    'chat-storage-manifests',
    `${NEWER_SCOPE}.json`,
  );
  const seeded = await readFile(manifest, 'utf8');
  const newer = seeded.replace(/("version"\s*:\s*)[23](?=\s*[,}])/, '$15');
  expect(newer).not.toBe(seeded);
  await writeFile(manifest, newer);
  resetChatStateServiceForTests(
    new ChatStateService({ repository: repository() }),
  );
}

async function removeProject(): Promise<void> {
  resetChatStateServiceForTests();
  await rm(dataDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
}

/** Every stored file and its bytes, to show what a call changed. */
async function storedFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        // Late diagnostics flushes are not stored state.
        if (entry.name !== 'agent-observability') await visit(path);
      } else {
        files.set(
          path,
          createHash('sha256')
            .update(await readFile(path))
            .digest('hex'),
        );
      }
    }
  };
  await visit(dataDir);
  return files;
}

/** The servers the scope's chat selects, as stored. */
async function selectedServers(scopeId: string): Promise<unknown> {
  const { tabs } = await readChatStorageDiscoveryIndex(
    getWorkspaceDir(PROJECT_ID),
    scopeId,
  );
  return tabs.map((tab): unknown =>
    Reflect.get(Object(tab.pluginSelections), 'mcpServerRefs'),
  );
}

interface Rendered {
  /** The rejection the renderer caught, after preload restored it. */
  caught: unknown;
  /** What main sent behind Electron's prefix. */
  sent: NonNullable<ReturnType<typeof decodeIpcAppError>>;
}

/** One call as this computer's renderer makes it. */
async function call(channel: string, ...args: unknown[]): Promise<Rendered> {
  let wrapper: string;
  try {
    await mockIpc.invoke(localWindow, channel, args);
    throw new Error(`${channel} did not reject`);
  } catch (error) {
    wrapper = String(Reflect.get(Object(error), 'message'));
  }
  const sent = decodeIpcAppError(wrapper);
  if (!sent) throw new Error(`Not a carrier: ${wrapper}`);
  try {
    restoreIpcAppError(new Error(wrapper));
  } catch (caught) {
    return { caught, sent };
  }
  throw new Error('Restoring did not rethrow');
}

/** The text the renderer shows for a catalog code. */
function shownCopy(code: AppErrorCode): string {
  const { copy } = getAppErrorDefinition(code);
  return `${copy.title}${copy.description ? ` ${copy.description}` : ''}`;
}

/**
 * Preload caches restored messages for 60 seconds; each case moves past it
 * so a previous case's identical text can't answer for this one. Only local
 * cases move the clock: the RPC keepalive also reads it.
 */
let clockOffset = 0;
const realNow = Date.now.bind(Date);
function useFreshPreloadCache(): void {
  beforeEach(() => {
    clockOffset += 61_000;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
  });
}

beforeEach(() => {
  mockIpc.raw = false;
  mockIpc.calls.clear();
});
afterEach(() => jest.restoreAllMocks());

describe('moving references on this computer', () => {
  jest.setTimeout(30_000);
  useFreshPreloadCache();
  beforeEach(seedProject);
  afterEach(removeProject);

  it('a partial move says what to check, offers no retry, and keeps what moved', async () => {
    const newerManifest = join(
      getWorkspaceDir(PROJECT_ID),
      'chat-storage-manifests',
      `${NEWER_SCOPE}.json`,
    );
    const refused = await readFile(newerManifest, 'utf8');
    const { caught, sent } = await call(
      MCP_SERVER_CHANNELS.REWRITE_REFS,
      moveRequest,
    );
    const failure = {
      status: 'unavailable',
      code: 'core.catalog.mcpServer.rewriteIncomplete',
      retry: { kind: 'never' },
      effects: 'unknown',
    };
    expect(sent.appError).toMatchObject({
      code: 'external.mcp_refs_move_incomplete',
    });
    expect(sent.operationFailure).toEqual(failure);
    expect(extractIpcErrorMessage(caught)).toBe(
      shownCopy('external.mcp_refs_move_incomplete'),
    );
    expect(resolveIpcOperationFailure(caught)).toEqual(failure);
    // Effects are unknown: one scope's chats moved, the newer one didn't.
    await expect(selectedServers(MOVED_SCOPE)).resolves.toEqual([[NEW_REF]]);
    await expect(readFile(newerManifest, 'utf8')).resolves.toBe(refused);
    // Presenting it again only reads; main received the call once.
    expect(resolveIpcOperationFailure(caught)).toEqual(failure);
    expect(mockIpc.calls.get(MCP_SERVER_CHANNELS.REWRITE_REFS)).toBe(1);
  });

  it("a raw build keeps the rewrite's own text beside the same presentation", async () => {
    mockIpc.raw = true;
    const { sent } = await call(MCP_SERVER_CHANNELS.REWRITE_REFS, moveRequest);
    expect(sent.legacy).toBe(`Error: ${MCP_SERVER_REF_REWRITE_INCOMPLETE}`);
    expect(sent.appError).toMatchObject({
      code: 'external.mcp_refs_move_incomplete',
    });
  });

  it.each([
    [
      'an invalid reference',
      { from: [{ serverId: '../old' }], to: NEW_REF },
      'core.catalog.mcpServer.invalidRef',
    ],
    [
      'retiring a server it does not move',
      {
        ...moveRequest,
        retire: { serverId: 'abc123', fingerprint: 'fingerprint' },
      },
      'core.catalog.mcpServer.retireNotRewritten',
    ],
  ])(
    '%s stays Something went wrong, offers no retry, and writes nothing',
    async (_name, request, code) => {
      const before = await storedFiles();
      const { caught, sent } = await call(
        MCP_SERVER_CHANNELS.REWRITE_REFS,
        request,
      );
      expect(sent.appError).toMatchObject({ code: 'app.unexpected' });
      expect(extractIpcErrorMessage(caught)).toBe(shownCopy('app.unexpected'));
      expect(resolveIpcOperationFailure(caught)).toEqual({
        status: 'invalid_argument',
        code,
        retry: { kind: 'never' },
        effects: 'none',
      });
      expect(await storedFiles()).toEqual(before);
    },
  );
});

describe('moving references from a paired controller', () => {
  let close: () => void;

  beforeAll(async () => {
    const hub = new InMemoryRelayHub();
    const laptop = createTestDevice(hub, 'Laptop');
    const studio = createTestDevice(hub, 'Studio');
    await flushRelay();
    const { initiator, responder } = await openControlSession(laptop, studio);
    const version = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: '1.4.0',
    };
    const session = new RemoteHostSession({
      session: responder,
      kind: 'desktop',
      attributedDeviceId: responder.peerDeviceId,
      createBridge: (): Promise<HostBridge> =>
        createBridgeWindow({
          controllerDeviceId: 'laptop',
          exactWorktreeBaseBranch: true,
          preloadPath: 'remote-bridge.js',
          isAuthorized: () => true,
          oneWindow: false,
          readsSendRefusal: true,
          holdOwner: 'remote-session:test',
        }),
      mainWindowPushes: {
        subscribe: (): (() => void) => (): void => undefined,
      },
      uploads: new RemoteUploadStore(join(tmpdir(), 'can-8603-uploads')),
      readFile: (): Promise<never> =>
        Promise.reject(new Error('no reads in this test')),
      disposition: (): 'tunnel' => 'tunnel',
      isAuthorized: (): boolean => true,
      version,
      hello: (): { name: string; platform: 'darwin' } => ({
        name: 'Studio',
        platform: 'darwin',
      }),
      onClose: (): void => undefined,
    });
    const controller = new RpcPeer(initiator, {
      onRequest: (): Promise<never> =>
        Promise.reject(new Error('unexpected request')),
      onEvent: (): void => undefined,
    });
    await controller.request(REMOTE_METHODS.hello, { version });
    await session.start();
    // The controlling desktop's own registration for a paired window's call.
    registerIpcHandler(
      IPC_CHANNELS.remoteControlInvoke,
      (_event, channel: unknown, args: unknown): Promise<unknown> =>
        controller.request(REMOTE_METHODS.invoke, { channel, args }),
    );
    close = (): void => {
      controller.close('closed');
      session.rpc.close('closed');
    };
  });
  afterAll(() => close());
  beforeEach(seedProject);
  afterEach(removeProject);

  it("a partial move keeps the host's never advice with effects unknown, and runs once", async () => {
    const { caught, sent } = await call(
      IPC_CHANNELS.remoteControlInvoke,
      MCP_SERVER_CHANNELS.REWRITE_REFS,
      [moveRequest],
    );
    const failure = {
      status: 'unavailable',
      retry: { kind: 'never' },
      effects: 'unknown',
    };
    // The host's stable text is the mapped copy; the code never crosses.
    expect(sent.legacy).toBe(
      `RpcRemoteError: ${shownCopy('external.mcp_refs_move_incomplete')}`,
    );
    expect(sent.operationFailure).toEqual(failure);
    expect(resolveIpcOperationFailure(caught)).toEqual(failure);
    await expect(selectedServers(MOVED_SCOPE)).resolves.toEqual([[NEW_REF]]);
    // Restoring and resolving again still reads only.
    expect(resolveIpcOperationFailure(caught)).toEqual(failure);
    expect(mockIpc.calls.get(MCP_SERVER_CHANNELS.REWRITE_REFS)).toBe(1);
  });
});
