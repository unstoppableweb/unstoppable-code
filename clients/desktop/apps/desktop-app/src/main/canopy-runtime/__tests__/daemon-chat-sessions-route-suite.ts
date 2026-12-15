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

/**
 * Ruling 16:28 R1 keeps chat channels tunneled. CAN-10121 raises the protocol
 * to 33 to retire shared containers; these chat routes remain unchanged.
 */
function assertR1TunnelContractFrozen(channelString: string): void {
  expect(REMOTE_PROTOCOL_VERSION).toBe(33);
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
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 33)', () => {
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
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 33)', () => {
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
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 33)', () => {
      assertR1TunnelContractFrozen('chat:destroy-session');
    });

    it('registers core.chat.session.destroy in electron-daemon-host.ts', () => {
      // Red before B2-B: op is not yet defined on desktop client. The census
      // family is pinned by the daemon-routes census node test.
      expect(
        electronDaemonHostNames(OP) ||
          electronDaemonHostNames('CORE_CHAT_SESSION'),
      ).toBe(true);
    });

    it('routes chat:destroy-session through daemon with win32: true and zero in-process fallback', async () => {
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

    it('adds validateId, keeps assertWritableScope + deferredToolsReloadCoordinator cancel, and routes to daemon inside ipc/chat.ts', () => {
      const block = extractIpcHandlerBlock('chatDestroySession');
      expect(block).toContain('assertWritableScope(req.projectId)');
      // Main keeps deferredToolsReloadCoordinator cleanup until L3 #13225 lands.
      expect(block).toContain(
        'deferredToolsReloadCoordinator.cancelActiveReload',
      );
      // Red before B2-B: develop omits validateId AND has no daemon destroy route call.
      expect(block).toContain("validateId(req.projectId, 'projectId')");
      expect(block).toContain("validateId(req.worktreeId, 'worktreeId')");
      expect(block).toContain("validateId(req.chatId, 'chatId')");
      expect(block).toMatch(/destroyDaemonChatSession|DaemonChatSession/);
    });

    it("cancels main's transient retry before any daemon destroy inside ipc/chat.ts (CQ-2b-2, win32: true)", () => {
      // Main owns every transient retry (Ruling 17:38 OQ2), so a daemon-routed
      // destroy must not return before main's retry is cancelled.
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule?.DAEMON_CHAT_SESSIONS_PLATFORMS).toMatchObject({
        win32: true,
      });
      const block = extractIpcHandlerBlock('chatDestroySession');
      const cancel = block.indexOf(
        "cancelTransientRetryForChat(req, 'destroy-session')",
      );
      expect(cancel).toBeGreaterThan(-1);
      expect(cancel).toBeLessThan(
        block.indexOf('destroyDaemonChatSession(req)'),
      );
    });
  });
}

function registerB2bGolden6(): void {
  const OP = 'core.chat.transientRetry.snapshot.get';

  describe(`B2-B Op 15 desktop route: ${OP} (CAN-9199)`, () => {
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 33)', () => {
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

    it("serves chat:transient-retry-get-snapshot from main's retry service with win32: true and never asks the daemon (CQ-2b-2)", () => {
      // transientRetry stays in Electron main until Val's
      // transient-error-retry-service work lands (Ruling 17:38 OQ2): the
      // daemon schedules no retries, so its empty answer must never hide
      // main's entries under the daemon route.
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule?.DAEMON_CHAT_SESSIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(routeModule?.readDaemonChatTransientRetrySnapshot).toBeUndefined();
      const block = extractIpcHandlerBlock('chatTransientRetryGetSnapshot');
      expect(block).toContain('getTransientRetryStateSnapshot()');
      expect(block).not.toMatch(/DaemonChat/);
    });
  });
}

function registerB2bGolden7(): void {
  const OP = 'core.chat.transientRetry.cancel';

  describe(`B2-B Op 16 desktop route: ${OP} (CAN-9199)`, () => {
    it('keeps Ruling 16:28 R1 RC tunnel contract frozen (REMOTE_PROTOCOL_VERSION = 33)', () => {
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

    it("cancels main's retry for chat:transient-retry-cancel with win32: true and never asks the daemon (CQ-2b-2)", () => {
      // A daemon {cancelled:false} must not swallow a banner dismiss while
      // main holds the real retry (Ruling 17:38 OQ2, Ruling 17:45 Q1).
      const routeModule = loadOptionalDesktopRouteModule(
        'daemon-chat-sessions-route.ts',
      );
      expect(routeModule?.DAEMON_CHAT_SESSIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(routeModule?.cancelDaemonChatTransientRetry).toBeUndefined();
      const block = extractIpcHandlerBlock('chatTransientRetryCancel');
      expect(block).toContain("validateId(req.projectId, 'projectId')");
      expect(block).toContain("validateId(req.worktreeId, 'worktreeId')");
      expect(block).toContain("validateId(req.chatId, 'chatId')");
      expect(block).toContain('assertWritableScope(req.projectId)');
      expect(block).toContain(
        "cancelTransientRetryForChat(req, 'banner-dismiss')",
      );
      expect(block).not.toMatch(/DaemonChat/);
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
