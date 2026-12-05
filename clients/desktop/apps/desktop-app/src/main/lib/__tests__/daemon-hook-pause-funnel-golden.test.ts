/**
 * Every unwired `core.worktree.hooks.setPaused` reaches main's boundary,
 * `setWorktreeHooksPaused`: the renderer's `worktree:set-paused-hooks`, the
 * portal, the hooks service and the App Advisor. With the daemon route
 * registered, only the local desktop window's own IPC change is sent to the
 * daemon, writing nothing in process (CAN-8885). A Remote Control bridge, a
 * renderer relay surface, an agent action, the portal and the App Advisor
 * stay in process, and the daemon is never asked. A read-only scope and a
 * request the wire can't carry stay in process with the boundary's own
 * refusal, and a workspace the daemon's fence reserves stays in process too.
 */
jest.mock('electron', () => ({
  app: { isPackaged: false, getPath: (): string => '/tmp' },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { decodeW5WorktreeHooksPausedOutcome } from '@canopy/core-runtime/node/w5/worktree-outcome';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  registerDaemonHookPauseRoute,
  type DaemonHookPauseRoute,
} from '../daemon-hook-pause-route';
import {
  ScriptHookSettingsRefusedError,
  setWorktreeHooksPaused,
} from '../workspace-script-hook-settings';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { projectedWorkspaceGuardedCommands } from '../../canopy-runtime/workspace-guarded-dispatch';
import {
  runWorkspaceMetadataProjection,
  takeWorkspaceMetadataProjection,
  WorkspaceMetadataProjectionAnswered,
} from '../../canopy-runtime/workspace-metadata-dispatch';
import { changeWorktreeHookPause } from '../../services/hooks-service';

const OUTCOME = decodeW5WorktreeHooksPausedOutcome({
  worktree: {
    id: 'golden-wt',
    branchName: 'topic',
    createdAt: 'now',
    displayName: 'Topic',
    pausedHookKeys: ['setup'],
  },
  pausedHookKeys: ['setup'],
  changed: true,
});

const run = jest.fn<
  ReturnType<DaemonHookPauseRoute['run']>,
  Parameters<DaemonHookPauseRoute['run']>
>(() => Promise.resolve(OUTCOME));
let release: () => void = () => undefined;

beforeEach(() => {
  run.mockClear();
  release = registerDaemonHookPauseRoute({ run });
});
afterEach(() => {
  release();
});

const caught = (pending: Promise<unknown>): Promise<unknown> =>
  pending.then(
    () => 'answered',
    (error: unknown) => error,
  );

/** The local desktop window's own IPC caller, as main derives it. */
const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.worktree.write'],
};

/** A renderer relay surface's caller, as the relay mints it. */
const relay = (surface: string): CanopyCallerDescriptor => ({
  principalId: `local-desktop-renderer:${surface}`,
  clientInstanceId: 'renderer-relay:6f1c2a9e-1d55-4b0a-9c8e-0a1b2c3d4e5f',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.worktree.write'],
});

/**
 * The renderer IPC path: the projected guarded command, with a dispatcher
 * that runs the projection the way main's guarded host does.
 */
const ipc = (
  caller: CanopyCallerDescriptor,
): ReturnType<typeof projectedWorkspaceGuardedCommands> =>
  projectedWorkspaceGuardedCommands({
    caller,
    dispatcher: {
      instruction: jest.fn(async (): Promise<never> => {
        const projection = takeWorkspaceMetadataProjection(
          'core.worktree.hooks.setPaused',
        );
        if (projection) await runWorkspaceMetadataProjection(projection);
        throw new WorkspaceMetadataProjectionAnswered();
      }),
    },
  });

const PAUSE = {
  workspaceId: 'golden-ws',
  worktreeId: 'golden-wt',
  change: { kind: 'pause', hookKeys: ['setup'] },
  source: 'desktop',
} as const;

it("sends the local window's IPC change to the daemon under a fresh key and answers the daemon's row, not the in-process one", async () => {
  const outcome = await ipc(WINDOW).setWorktreeHooksPaused(PAUSE);
  expect(outcome).toMatchObject({
    pausedHookKeys: ['setup'],
    changed: true,
    worktree: {
      uuid: 'golden-wt',
      displayName: 'Topic',
      pausedHookKeys: ['setup'],
    },
  });
  expect(run).toHaveBeenCalledTimes(1);
  const [params] = run.mock.calls[0] ?? [];
  expect(params).toMatchObject({
    workspaceId: 'golden-ws',
    worktreeId: 'golden-wt',
    change: { kind: 'pause', hookKeys: ['setup'] },
  });
  expect(params?._meta.idempotencyKey).toMatch(/\S/);
});

it("keeps a caller's own key and row revision on the wire", async () => {
  await ipc(WINDOW).setWorktreeHooksPaused({
    workspaceId: 'golden-ws',
    worktreeId: 'golden-wt',
    expectedRevision: 3,
    change: { kind: 'replace', pausedHookKeys: [] },
    source: 'desktop',
    idempotencyKey: 'window-key',
  });
  expect(run.mock.calls[0]?.[0]).toMatchObject({
    expectedRevision: 3,
    _meta: { idempotencyKey: 'window-key' },
  });
});

it('keeps every caller but the local window in process, never asking the daemon', async () => {
  const others: CanopyCallerDescriptor[] = [
    remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 3 }, [
      'core.worktree.write',
    ]),
    relay('main'),
    relay('app-advisor'),
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:golden-chat',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp',
      grants: ['core.worktree.write'],
    },
    { ...WINDOW, principalId: 'someone-else' },
    { ...WINDOW, authorityId: 'another-computer' },
  ];
  for (const caller of others)
    await caught(ipc(caller).setWorktreeHooksPaused(PAUSE));
  for (const source of ['portal', 'app_advisor'] as const)
    await caught(
      changeWorktreeHookPause({
        projectId: 'golden-ws',
        worktreeId: 'golden-wt',
        change: { kind: 'pause', hookKeys: ['setup'] },
        source,
      }),
    );
  await caught(setWorktreeHooksPaused(PAUSE));
  expect(run).not.toHaveBeenCalled();
});

it("keeps a read-only scope and a request the wire can't carry in process, with the boundary's refusal", async () => {
  const readOnly = await caught(
    ipc(WINDOW).setWorktreeHooksPaused({
      workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
      worktreeId: 'golden-wt',
      change: { kind: 'pause', hookKeys: ['setup'] },
      source: 'desktop',
    }),
  );
  expect(readOnly).toBeInstanceOf(ScriptHookSettingsRefusedError);
  expect(readOnly).toMatchObject({ reason: 'read-only-scope' });
  const invalid = await caught(
    ipc(WINDOW).setWorktreeHooksPaused({
      workspaceId: 'golden-ws',
      worktreeId: 'golden-wt',
      change: { kind: 'pause', hookKeys: 'setup' as unknown as string[] },
      source: 'desktop',
    }),
  );
  expect(invalid).toBeInstanceOf(ScriptHookSettingsRefusedError);
  expect(invalid).toMatchObject({ reason: 'invalid-request' });
  expect(run).not.toHaveBeenCalled();
});

it("keeps a workspace the daemon's fence reserves in process, never sending it", async () => {
  await caught(
    ipc(WINDOW).setWorktreeHooksPaused({
      workspaceId: CODE_REVIEW_CHAT_PROJECT_ID,
      worktreeId: 'golden-wt',
      change: { kind: 'pause', hookKeys: ['setup'] },
      source: 'desktop',
    }),
  );
  expect(run).not.toHaveBeenCalled();
});

it('registers the production route once at startup, after the desktop runtime is set, and settles it before sessions close', () => {
  const mainSource = readFileSync(
    join(__dirname, '..', '..', 'index.ts'),
    'utf8',
  );
  const registration = 'registerDesktopDaemonHookPauseRoute();';
  const registered = mainSource.indexOf(registration);
  expect(mainSource.lastIndexOf(registration)).toBe(registered);
  expect(registered).toBeGreaterThan(
    mainSource.indexOf('setDesktopCanopyRuntime(desktopCanopyRuntime);'),
  );
  expect(mainSource).toContain(
    "stages.bestEffort('daemon-hook-pauses', settleDaemonHookPauses)",
  );
});
