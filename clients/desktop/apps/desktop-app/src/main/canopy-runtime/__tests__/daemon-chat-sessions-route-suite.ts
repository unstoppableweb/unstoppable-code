/**
 * CAN-9199 B2-B migration golden suite (run by core-chat-command-adapter.test.ts): desktop routes for the B2-B operations, win32 included, with no in-process fallback under the daemon route and the Ruling 16:28 R1 frozen remote-control contract.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { REMOTE_PROTOCOL_VERSION } from '../../remote-control/remote-protocol';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  DAEMON_CHAT_LIFECYCLE_PLATFORMS,
  DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS,
  DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS,
  daemonRoutedLifecycle,
} from '../daemon-chat-lifecycle-route';

const REPO_ROOT = resolve(__dirname, '../../../../../..');
const IPC_CHAT_PATH = join(REPO_ROOT, 'apps/desktop-app/src/main/ipc/chat.ts');
const ELECTRON_DAEMON_HOST_PATH = join(
  REPO_ROOT,
  'apps/desktop-app/src/main/canopy-runtime/electron-daemon-host.ts',
);
const ELECTRON_DAEMON_LANES_PATH = join(
  REPO_ROOT,
  'apps/desktop-app/src/main/canopy-runtime/electron-daemon-definitions/electron-daemon-lanes.ts',
);
const CANOPY_RUNTIME_DIR = join(
  REPO_ROOT,
  'apps/desktop-app/src/main/canopy-runtime',
);

/**
 * Extracts the `registerIpcHandler(..., IPC_CHANNELS.<channelKey>, ...)` block
 * from `apps/desktop-app/src/main/ipc/chat.ts` so route tests can verify the
 * existing ipcMain handler body delegates to the daemon route without brittle
 * line numbers.
 */
function extractIpcHandlerBlock(channelKey: string): string {
  const source = readFileSync(IPC_CHAT_PATH, 'utf8');
  const needle = `IPC_CHANNELS.${channelKey},`;
  const idx = source.indexOf(needle);
  if (idx === -1) {
    throw new Error(`Could not locate ${needle} in ipc/chat.ts`);
  }
  const start = source.lastIndexOf('registerIpcHandler', idx);
  if (start === -1) {
    throw new Error(`Could not locate registerIpcHandler for ${channelKey}`);
  }
  // Find the matching closing `)` of registerIpcHandler(...), skipping comments and literals.
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  return end === -1 ? source.slice(start, idx + 800) : source.slice(start, end);
}

/**
 * Checks whether the Electron daemon client definitions name the operation or
 * its protocol registry constant: `electron-daemon-host.ts` composes them from
 * the groups in `electron-daemon-definitions/electron-daemon-lanes.ts`
 * (CAN-9907 host-definitions split), so both files are read.
 */
function electronDaemonHostNames(token: string): boolean {
  return [ELECTRON_DAEMON_HOST_PATH, ELECTRON_DAEMON_LANES_PATH].some((path) =>
    readFileSync(path, 'utf8').includes(token),
  );
}

/** The surviving chat tunnels keep their protocol 34 contract (CAN-8398). */
function assertR1TunnelContractFrozen(channelString: string): void {
  expect(REMOTE_PROTOCOL_VERSION).toBe(34);
  expect(getRemoteChannelDisposition(channelString)).toBe('tunnel');
}

/**
 * Dynamically loads a planned desktop route module only when it exists on disk,
 * returning `null` otherwise so RED-FIRST tests fail on an explicit missing-route
 * assertion rather than a Jest module-resolution crash.
 */
function loadOptionalDesktopRouteModule(
  fileName: string,
): Record<string, unknown> | null {
  const fullPath = join(CANOPY_RUNTIME_DIR, fileName);
  if (!existsSync(fullPath)) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(fullPath) as Record<string, unknown>;
}

function registerB2bGolden1(): void {
  const SCOPE = {
    projectId: 'project-b2b-1',
    worktreeId: '00000000-0000-4000-8000-000000009901',
  };
  const singleRepo = (): string => 'single-repo';

  describe('B2-B Op 9 desktop route: core.chat.update live-session sync (CAN-9199)', () => {
    it('registers darwin, linux, and win32 platforms for core.chat.update', () => {
      expect(DAEMON_CHAT_LIFECYCLE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('includes chat.set_model, chat.set_approval_mode, and live-synced settings in routed lifecycle policy', () => {
      // Red before B2-B: S28 intentionally omitted live-synced actions and fields.
      expect(
        DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS as readonly string[],
      ).toEqual(
        expect.arrayContaining(['chat.set_model', 'chat.set_approval_mode']),
      );
      expect(
        DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS as readonly string[],
      ).toEqual(
        expect.arrayContaining([
          'planMode',
          'thinkingLevel',
          'codexFastModeEnabled',
          'modelConfig',
          'interfaceMode',
          'proposalMode',
          'deferredToolsAllowed',
          'pluginSelections',
        ]),
      );
    });

    it('routes chat.set_model, chat.set_approval_mode, and live settings patches via daemonRoutedLifecycle', () => {
      // Red before B2-B: all three currently return undefined (kept in Electron main).
      expect(
        daemonRoutedLifecycle(
          'core.chat.update',
          {
            ...SCOPE,
            commandId: 'b2b-route-model',
            action: {
              type: 'chat.set_model',
              tabId: 'chat-1',
              model: 'claude-opus-4-6',
              providerType: 'claude',
            },
            _meta: { idempotencyKey: 'b2b-route-model' },
          },
          singleRepo,
        ),
      ).toBeDefined();

      expect(
        daemonRoutedLifecycle(
          'core.chat.update',
          {
            ...SCOPE,
            commandId: 'b2b-route-approval',
            action: {
              type: 'chat.set_approval_mode',
              tabId: 'chat-1',
              approvalMode: 'ask',
            },
            _meta: { idempotencyKey: 'b2b-route-approval' },
          },
          singleRepo,
        ),
      ).toBeDefined();

      expect(
        daemonRoutedLifecycle(
          'core.chat.update',
          {
            ...SCOPE,
            commandId: 'b2b-route-plan',
            action: {
              type: 'chat.patch_tab_settings',
              tabId: 'chat-1',
              patch: { planMode: true, thinkingLevel: 'high' },
            },
            _meta: { idempotencyKey: 'b2b-route-plan' },
          },
          singleRepo,
        ),
      ).toBeDefined();

      // Portal origin and cowork workspace must stay excluded from daemon lifecycle route.
      expect(
        daemonRoutedLifecycle(
          'core.chat.update',
          {
            ...SCOPE,
            commandId: 'b2b-route-portal',
            origin: 'portal',
            action: {
              type: 'chat.set_approval_mode',
              tabId: 'chat-1',
              approvalMode: 'ask',
            },
            _meta: { idempotencyKey: 'b2b-route-portal' },
          },
          singleRepo,
        ),
      ).toBeUndefined();
      expect(
        daemonRoutedLifecycle(
          'core.chat.update',
          {
            ...SCOPE,
            commandId: 'b2b-route-cowork',
            action: {
              type: 'chat.set_approval_mode',
              tabId: 'chat-1',
              approvalMode: 'ask',
            },
            _meta: { idempotencyKey: 'b2b-route-cowork' },
          },
          () => 'cowork',
        ),
      ).toBeUndefined();
    });

    it('preserves Ruling 16:28 R1 frozen RC contract and routes existing ipcMain handlers through core/daemon', () => {
      for (const channel of [
        IPC_CHANNELS.chatCommand,
        IPC_CHANNELS.chatModelChange,
        IPC_CHANNELS.chatUpdatePlugins,
        IPC_CHANNELS.planModeToggle,
        IPC_CHANNELS.chatCodexFastModeToggle,
        IPC_CHANNELS.thinkingLevelToggle,
      ]) {
        assertR1TunnelContractFrozen(channel);
      }

      // Existing IPC handlers preserve main guards (assertWritableScope / remoteBridgeCommitGuard).
      const modelBlock = extractIpcHandlerBlock('chatModelChange');
      expect(modelBlock).toContain('remoteBridgeCommitGuard');
      expect(modelBlock).toContain('remoteBridgeIsOneWindow');

      const pluginsBlock = extractIpcHandlerBlock('chatUpdatePlugins');
      // Red before B2-B: chat:update-plugins does not yet route canonical non-deferred-tools
      // plugin selections through a daemon route helper.
      expect(pluginsBlock).toMatch(/daemon|Daemon/);
    });
  });
}

function registerB2bGolden2(): void {
  const SCOPE = {
    projectId: 'project-b2b-1',
    worktreeId: '00000000-0000-4000-8000-000000009902',
  };
  const singleRepo = (): string => 'single-repo';

  describe('B2-B Op 10 desktop route: core.chat.create file tab & non-secret seeds (CAN-9199)', () => {
    it('registers win32: true for core.chat.create', () => {
      expect(DAEMON_CHAT_LIFECYCLE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      assertR1TunnelContractFrozen('chat:command');
    });

    it('routes chat.create_file_tab and non-secret seeded chat.create_tab via daemonRoutedLifecycle', () => {
      // Red before B2-B: chatLifecycleActionServed returns false for chat.create_file_tab
      // and for MAIN_ONLY_CREATE_FIELDS (seedTab, seedFileRef, pluginSelections).
      expect(
        daemonRoutedLifecycle(
          'core.chat.create',
          {
            ...SCOPE,
            commandId: 'b2b-create-file-1',
            action: {
              type: 'chat.create_file_tab',
              tabId: 'file-tab-1',
              fileRef: { fileRootId: 'repo-1', relativePath: 'src/index.ts' },
              viewMode: 'raw',
            },
            _meta: { idempotencyKey: 'b2b-create-file-1' },
          },
          singleRepo,
        ),
      ).toBeDefined();

      expect(
        daemonRoutedLifecycle(
          'core.chat.create',
          {
            ...SCOPE,
            commandId: 'b2b-create-seed-1',
            action: {
              type: 'chat.create_tab',
              tabId: 'seeded-tab-1',
              seedTab: { title: 'Seeded', messages: [] },
              seedFileRef: { fileRootId: 'repo-1', relativePath: 'README.md' },
              pluginSelections: { enabled: ['plugin-a'] },
            },
            _meta: { idempotencyKey: 'b2b-create-seed-1' },
          },
          singleRepo,
        ),
      ).toBeDefined();
    });

    it('keeps cloud-only fields, Bot/cowork/workflow scopes, and portal creates out of the daemon route', () => {
      expect(
        daemonRoutedLifecycle(
          'core.chat.create',
          {
            ...SCOPE,
            commandId: 'b2b-create-credits',
            action: {
              type: 'chat.create_tab',
              tabId: 'credits-tab',
              aiCreditsRouting: { enabled: true },
            },
            _meta: { idempotencyKey: 'b2b-create-credits' },
          },
          singleRepo,
        ),
      ).toBeUndefined();

      expect(
        daemonRoutedLifecycle(
          'core.chat.create',
          {
            ...SCOPE,
            commandId: 'b2b-create-cowork',
            action: {
              type: 'chat.create_file_tab',
              tabId: 'cowork-file-tab',
              fileRef: { fileRootId: 'repo-1', relativePath: 'README.md' },
            },
            _meta: { idempotencyKey: 'b2b-create-cowork' },
          },
          () => 'cowork',
        ),
      ).toBeUndefined();

      expect(
        daemonRoutedLifecycle(
          'core.chat.create',
          {
            ...SCOPE,
            commandId: 'b2b-create-portal',
            origin: 'portal',
            action: {
              type: 'chat.create_file_tab',
              tabId: 'portal-file-tab',
              fileRef: { fileRootId: 'repo-1', relativePath: 'README.md' },
            },
            _meta: { idempotencyKey: 'b2b-create-portal' },
          },
          singleRepo,
        ),
      ).toBeUndefined();
    });
  });
}

function registerB2bGolden3(): void {
  const OP = 'core.chat.sessions.active.list';

  describe(`B2-B Op 11 desktop route: ${OP} (CAN-9199)`, () => {
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 34)', () => {
      assertR1TunnelContractFrozen('chat:active-sessions');
    });

    it('registers core.chat.sessions.active.list in electron-daemon-host.ts', () => {
      // Red before B2-B: op is not yet defined on desktop client. The census
      // family is pinned by the daemon-routes census node test.
      expect(
        electronDaemonHostNames(OP) ||
          electronDaemonHostNames('CORE_CHAT_SESSION'),
      ).toBe(true);
    });

    it('routes chat:active-sessions through daemon with win32: true and zero in-process fallback', async () => {
      // Red before B2-B: daemon-chat-sessions-route.ts does not exist yet.
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule).not.toBeNull();
      if (!routeModule) return;

      const platforms = routeModule.DAEMON_CHAT_SESSIONS_PLATFORMS;
      expect(platforms).toEqual({ darwin: true, linux: true, win32: true });

      const listFn = routeModule.readDaemonChatActiveSessions as
        | ((
            scope: { projectId: string; worktreeId: string },
            options?: {
              route?: () => 'daemon' | 'in_process';
              platform?: () => 'darwin' | 'linux' | 'win32';
              session?: () => Promise<{ query: jest.Mock }>;
            },
          ) => Promise<unknown>)
        | undefined;
      expect(typeof listFn).toBe('function');
      if (typeof listFn !== 'function') return;

      const query = jest.fn(() =>
        Promise.resolve({
          activeChatIds: ['chat-1'],
          sessions: [],
        }),
      );
      const open = (): Promise<{ query: jest.Mock }> =>
        Promise.resolve({ query });

      // Under in_process, returns null without touching daemon.
      expect(
        await listFn(
          { projectId: 'p1', worktreeId: 'w1' },
          { route: () => 'in_process', platform: () => 'win32', session: open },
        ),
      ).toBeNull();
      expect(query).not.toHaveBeenCalled();

      // Under daemon on win32, queries core.chat.sessions.active.list with zero fallback.
      expect(
        await listFn(
          { projectId: 'p1', worktreeId: 'w1' },
          { route: () => 'daemon', platform: () => 'win32', session: open },
        ),
      ).toEqual({ activeChatIds: ['chat-1'], sessions: [] });
      expect(query).toHaveBeenCalledWith(OP, {
        scope: { workspaceId: 'p1', worktreeId: 'w1' },
      });
    });

    it('validates projectId/worktreeId and delegates to daemon route inside ipc/chat.ts chat:active-sessions', () => {
      const block = extractIpcHandlerBlock('chatActiveSessions');
      // Red before B2-B: develop omits validateId AND has no daemon route call.
      expect(block).toContain("validateId(req.projectId, 'projectId')");
      expect(block).toContain("validateId(req.worktreeId, 'worktreeId')");
      expect(block).toMatch(
        /DaemonChatActiveSessions|daemonChatActiveSessions/,
      );
    });
  });
}

function registerB2bGolden4(): void {
  const OP = 'core.chat.session.contextUsage.get';

  describe(`B2-B Op 12 desktop route: ${OP} (CAN-9199)`, () => {
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 34)', () => {
      assertR1TunnelContractFrozen('chat:get-context-usage');
    });

    it('registers core.chat.session.contextUsage.get in electron-daemon-host.ts', () => {
      // Red before B2-B: op is not yet defined on desktop client. The census
      // family is pinned by the daemon-routes census node test.
      expect(
        electronDaemonHostNames(OP) ||
          electronDaemonHostNames('CORE_CHAT_SESSION'),
      ).toBe(true);
    });

    it('routes chat:get-context-usage through daemon with win32: true and zero in-process fallback', async () => {
      // Red before B2-B: daemon-chat-sessions-route.ts does not exist yet.
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule).not.toBeNull();
      if (!routeModule) return;
      expect(routeModule.DAEMON_CHAT_SESSIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      const getUsage = routeModule.readDaemonChatSessionContextUsage as
        | ((
            req: { projectId: string; worktreeId: string; chatId: string },
            options?: {
              route?: () => 'daemon' | 'in_process';
              platform?: () => 'darwin' | 'linux' | 'win32';
              session?: () => Promise<{ query: jest.Mock }>;
            },
          ) => Promise<{ handled: true; usage: unknown } | null>)
        | undefined;
      expect(typeof getUsage).toBe('function');
      if (typeof getUsage !== 'function') return;

      const query = jest.fn(() => Promise.resolve({ usage: null }));
      const open = (): Promise<{ query: jest.Mock }> =>
        Promise.resolve({ query });

      expect(
        await getUsage(
          { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' },
          { route: () => 'in_process', platform: () => 'win32', session: open },
        ),
      ).toBeNull();
      expect(query).not.toHaveBeenCalled();

      const routed = await getUsage(
        { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' },
        { route: () => 'daemon', platform: () => 'win32', session: open },
      );
      expect(routed).not.toBeNull();
      expect(query).toHaveBeenCalledWith(OP, {
        scope: { workspaceId: 'p1', worktreeId: 'w1' },
        chatId: 'c1',
      });
    });

    it('delegates to daemon route inside ipc/chat.ts chat:get-context-usage while keeping validateId', () => {
      const block = extractIpcHandlerBlock('chatGetContextUsage');
      expect(block).toContain("validateId(req.projectId, 'projectId')");
      expect(block).toContain("validateId(req.worktreeId, 'worktreeId')");
      expect(block).toContain("validateId(req.chatId, 'chatId')");
      // Red before B2-B: ipc/chat.ts still calls getContextUsageForSession directly without daemon route.
      expect(block).toMatch(
        /DaemonChatSessionContextUsage|daemonChatSessionContextUsage/,
      );
    });
  });
}

function registerB2bGolden5(): void {
  const OP = 'core.chat.session.destroy';

  describe(`B2-B Op 13 desktop route: ${OP} (CAN-9199)`, () => {
    it('registers core.chat.session.destroy in electron-daemon-host.ts', () => {
      // Red before B2-B: op is not yet defined on desktop client. The census
      // family is pinned by the daemon-routes census node test.
      expect(
        electronDaemonHostNames(OP) ||
          electronDaemonHostNames('CORE_CHAT_SESSION'),
      ).toBe(true);
    });

    it('routes core.chat.session.destroy through daemon with win32: true and zero in-process fallback', async () => {
      // Red before B2-B: daemon-chat-sessions-route.ts does not exist yet.
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule).not.toBeNull();
      if (!routeModule) return;
      expect(routeModule.DAEMON_CHAT_SESSIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      const destroyFn = routeModule.destroyDaemonChatSession as
        | ((
            req: { projectId: string; worktreeId: string; chatId: string },
            options?: {
              route?: () => 'daemon' | 'in_process';
              platform?: () => 'darwin' | 'linux' | 'win32';
              session?: () => Promise<{ instruction: jest.Mock }>;
            },
          ) => Promise<boolean>)
        | undefined;
      expect(typeof destroyFn).toBe('function');
      if (typeof destroyFn !== 'function') return;

      const instruction = jest.fn(() => Promise.resolve({ destroyed: true }));
      const open = (): Promise<{ instruction: jest.Mock }> =>
        Promise.resolve({ instruction });

      expect(
        await destroyFn(
          { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' },
          { route: () => 'in_process', platform: () => 'win32', session: open },
        ),
      ).toBe(false);
      expect(instruction).not.toHaveBeenCalled();

      expect(
        await destroyFn(
          { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' },
          { route: () => 'daemon', platform: () => 'win32', session: open },
        ),
      ).toBe(true);
      expect(instruction).toHaveBeenCalledWith(OP, {
        scope: { workspaceId: 'p1', worktreeId: 'w1' },
        chatId: 'c1',
      });
    });
  });
}

function registerB2bGolden6(): void {
  const OP = 'core.chat.transientRetry.snapshot.get';

  describe(`B2-B Op 15 desktop route: ${OP} (CAN-9199)`, () => {
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 34)', () => {
      assertR1TunnelContractFrozen('chat:transient-retry-get-snapshot');
    });

    it('registers core.chat.transientRetry.snapshot.get in electron-daemon-host.ts', () => {
      // Red before B2-B: op is not yet defined on desktop client. The census
      // family is pinned by the daemon-routes census node test.
      expect(
        electronDaemonHostNames(OP) ||
          electronDaemonHostNames('CORE_CHAT_TRANSIENT_RETRY') ||
          electronDaemonHostNames('CORE_CHAT_RETRY'),
      ).toBe(true);
    });

    it('reads the daemon retry snapshot for chat:transient-retry-get-snapshot under the daemon route, win32: true, main in process (CAN-9908)', async () => {
      // CAN-9908: the daemon's scheduler owns daemon-hosted turns' retries,
      // so under the daemon route the renderer hydrates its banners there.
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule?.DAEMON_CHAT_SESSIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const readFn = routeModule?.readDaemonChatTransientRetrySnapshot as
        | ((options?: {
            route?: () => 'daemon' | 'in_process';
            platform?: () => 'darwin' | 'linux' | 'win32';
            session?: () => Promise<{ query: jest.Mock }>;
          }) => Promise<unknown[] | null>)
        | undefined;
      expect(typeof readFn).toBe('function');
      if (typeof readFn !== 'function') return;
      const state = {
        provider: 'claude',
        active: true,
        attempt: 2,
        maxAttempts: 5,
        nextRetryAt: 1_000,
        exhausted: false,
      };
      const query = jest.fn(() =>
        Promise.resolve({
          entries: [{ projectId: 'p1', worktreeId: 'w1', chatId: 'c1', state }],
        }),
      );
      const open = (): Promise<{ query: jest.Mock }> =>
        Promise.resolve({ query });
      expect(
        await readFn({
          route: () => 'in_process',
          platform: () => 'win32',
          session: open,
        }),
      ).toBeNull();
      expect(query).not.toHaveBeenCalled();
      expect(
        await readFn({
          route: () => 'daemon',
          platform: () => 'win32',
          session: open,
        }),
      ).toEqual([
        {
          projectId: 'p1',
          worktreeId: 'w1',
          chatId: 'c1',
          data: { type: 'canopy_transient_retry_state', ...state },
        },
      ]);
      expect(query).toHaveBeenCalledWith(OP, {});
      const block = extractIpcHandlerBlock('chatTransientRetryGetSnapshot');
      expect(block).toContain('readDaemonChatTransientRetrySnapshot()');
      // In process only: main's own scheduler.
      expect(block).toMatch(/\?\?\s*getTransientRetryStateSnapshot\(\)/);
    });
  });
}

function registerB2bGolden7(): void {
  const OP = 'core.chat.transientRetry.cancel';

  describe(`B2-B Op 16 desktop route: ${OP} (CAN-9199)`, () => {
    it('CAN-9908 R1 only an authorized unconditional desktop Stop cancels a waiting retry chat-wide', async () => {
      const { stopDaemonLaunchedTurn } =
        await import('../daemon-chat-send-launch');
      const target = { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' };
      const cancelRetry = jest.fn(() => Promise.resolve());
      const deps: Parameters<typeof stopDaemonLaunchedTurn>[1] = {
        oneWindow: false,
        caller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:7',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop' as const,
          grants: ['core.chat.write' as const],
        }),
        route: () => 'daemon' as const,
        platform: () => 'win32' as const,
        cancelRetry,
      };
      await stopDaemonLaunchedTurn(target, {
        ...deps,
        caller: () => undefined,
      });
      await stopDaemonLaunchedTurn(target, { ...deps, oneWindow: true });
      await stopDaemonLaunchedTurn(
        { ...target, expectedUserMessageId: 'stale' },
        deps,
      );
      expect(cancelRetry).not.toHaveBeenCalled();
      await stopDaemonLaunchedTurn(target, deps);
      expect(cancelRetry).toHaveBeenCalledTimes(1);
      expect(extractIpcHandlerBlock('chatCancel')).toContain('cancelRetry:');
    });

    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 34)', () => {
      assertR1TunnelContractFrozen('chat:transient-retry-cancel');
    });

    it('registers core.chat.transientRetry.cancel in electron-daemon-host.ts', () => {
      // Red before B2-B: op is not yet defined on desktop client. The census
      // family is pinned by the daemon-routes census node test.
      expect(
        electronDaemonHostNames(OP) ||
          electronDaemonHostNames('CORE_CHAT_TRANSIENT_RETRY') ||
          electronDaemonHostNames('CORE_CHAT_RETRY'),
      ).toBe(true);
    });

    it('cancels the daemon retry for chat:transient-retry-cancel under the daemon route, win32: true, main in process (CAN-9908)', async () => {
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule?.DAEMON_CHAT_SESSIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const cancelFn = routeModule?.cancelDaemonChatTransientRetry as
        | ((
            target: { projectId: string; worktreeId: string; chatId: string },
            options?: {
              route?: () => 'daemon' | 'in_process';
              platform?: () => 'darwin' | 'linux' | 'win32';
              session?: () => Promise<{ instruction: jest.Mock }>;
            },
          ) => Promise<{ cancelled: boolean } | null>)
        | undefined;
      expect(typeof cancelFn).toBe('function');
      if (typeof cancelFn !== 'function') return;
      const instruction = jest.fn(() => Promise.resolve({ cancelled: true }));
      const open = (): Promise<{ instruction: jest.Mock }> =>
        Promise.resolve({ instruction });
      const target = { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' };
      expect(
        await cancelFn(target, {
          route: () => 'in_process',
          platform: () => 'win32',
          session: open,
        }),
      ).toBeNull();
      expect(instruction).not.toHaveBeenCalled();
      expect(
        await cancelFn(target, {
          route: () => 'daemon',
          platform: () => 'win32',
          session: open,
        }),
      ).toEqual({ cancelled: true });
      expect(instruction).toHaveBeenCalledWith(OP, {
        scope: { workspaceId: 'p1', worktreeId: 'w1' },
        chatId: 'c1',
      });
      const block = extractIpcHandlerBlock('chatTransientRetryCancel');
      expect(block).toContain("validateId(req.projectId, 'projectId')");
      expect(block).toContain("validateId(req.worktreeId, 'worktreeId')");
      expect(block).toContain("validateId(req.chatId, 'chatId')");
      expect(block).toContain('assertWritableScope(req.projectId)');
      expect(block).toContain('await cancelDaemonChatTransientRetry(target)');
      // In process only: main's own scheduler.
      expect(block).toContain(
        "cancelTransientRetryForChat(req, 'banner-dismiss')",
      );
    });
  });
}

function registerB3eResetToPoint(): void {
  const OP = 'core.chat.resetToPoint';
  const REQUEST = {
    projectId: 'p1',
    worktreeId: 'w1',
    chatId: 'c1',
    userMessageId: 'u1',
  };

  describe(`B3-E desktop route: ${OP} (CAN-9199)`, () => {
    it('keeps the R1 tunnel contract frozen for chat:reset-to-point (Ruling 22:55 Q1)', () => {
      assertR1TunnelContractFrozen('chat:reset-to-point');
    });

    it('registers core.chat.resetToPoint in electron-daemon-host.ts', () => {
      expect(electronDaemonHostNames(`'${OP}'`)).toBe(true);
    });

    it('routes chat:reset-to-point to the daemon with win32: true and no in-process fallback', async () => {
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-lifecycle-instructions-route.ts',
      );
      expect(routeModule).not.toBeNull();
      if (!routeModule) return;
      expect(DAEMON_CHAT_LIFECYCLE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const reset = routeModule.resetDaemonChatToPoint as (
        req: typeof REQUEST,
        options?: {
          route?: () => 'daemon' | 'in_process';
          platform?: () => 'darwin' | 'linux' | 'win32';
          session?: () => Promise<{
            instruction: jest.Mock;
            signal?: AbortSignal;
          }>;
        },
      ) => Promise<{ tab: { id: string } } | null>;
      expect(typeof reset).toBe('function');

      const instruction = jest.fn(() => Promise.resolve({ tab: { id: 'c1' } }));
      const open = (): Promise<{ instruction: jest.Mock }> =>
        Promise.resolve({ instruction });
      expect(
        await reset(REQUEST, {
          route: () => 'in_process',
          platform: () => 'win32',
          session: open,
        }),
      ).toBeNull();
      expect(instruction).not.toHaveBeenCalled();

      await expect(
        reset(REQUEST, {
          route: () => 'daemon',
          platform: () => 'win32',
          session: open,
        }),
      ).resolves.toEqual({ tab: { id: 'c1' } });
      expect(instruction).toHaveBeenCalledWith(
        OP,
        {
          scope: { workspaceId: 'p1', worktreeId: 'w1' },
          chatId: 'c1',
          userMessageId: 'u1',
        },
        { signal: undefined },
      );

      // A daemon refusal stays typed: nothing runs in process.
      const refusing = jest.fn(() =>
        Promise.reject(
          Object.assign(new Error('refused'), {
            name: 'CanopyClientError',
          }),
        ),
      );
      await expect(
        reset(REQUEST, {
          route: () => 'daemon',
          platform: () => 'linux',
          session: () => Promise.resolve({ instruction: refusing }),
        }),
      ).rejects.toThrow();

      // A session torn down after dispatch is an unknown outcome.
      const closed = new AbortController();
      closed.abort();
      await expect(
        reset(REQUEST, {
          route: () => 'daemon',
          platform: () => 'darwin',
          session: () =>
            Promise.resolve({ instruction: refusing, signal: closed.signal }),
        }),
      ).rejects.toMatchObject({ outcome: 'outcome_unknown' });
    });

    it('serves the desktop owner only under the daemon route', async () => {
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-lifecycle-instructions-route.ts',
      );
      const owner = (
        routeModule?.routeChatResetToPoint as
          | ((options: {
              route: () => 'daemon' | 'in_process';
              platform: () => 'linux';
            }) => (params: unknown, context: unknown) => Promise<unknown>)
          | undefined
      )?.({ route: () => 'in_process', platform: () => 'linux' });
      expect(typeof owner).toBe('function');
      await expect(
        owner?.({}, { signal: new AbortController().signal }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { reason: 'unserved', operation: OP },
        },
      });
    });

    it('keeps the ipc/chat.ts body checks and goes to the daemon before any in-process work', () => {
      const block = extractIpcHandlerBlock('chatResetToPoint');
      expect(block).toContain('assertWritableScope(req.projectId)');
      expect(block).toContain("validateId(req.userMessageId, 'userMessageId')");
      const routed = block.indexOf('resetDaemonChatToPoint');
      expect(routed).toBeGreaterThan(-1);
      expect(routed).toBeLessThan(block.indexOf('cancelTransientRetryForChat'));
      expect(routed).toBeLessThan(block.indexOf('resetChatToPoint('));
    });
  });
}

export function registerDaemonChatSessionsRouteSuite(): void {
  registerB2bGolden1();
  registerB2bGolden2();
  registerB2bGolden3();
  registerB2bGolden4();
  registerB2bGolden5();
  registerB2bGolden6();
  registerB2bGolden7();
  registerB3eResetToPoint();
}
