/** @jest-environment jsdom */
import '../../cloud-chats/__tests__/jsdom-globals';
import {
  act,
  createElement,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyCapabilities, SessionViewModel } from '@canopy/app-core';
import { createProjectGrouper } from '@canopy/desktop-shared/lib/project-groups';
import { maskReplayAttribute } from '@canopy/desktop-instrumentation/client/posthog-replay-masking';
import { sanitizePostHogEvent } from '@canopy/desktop-instrumentation/posthog-privacy';
import { WorkspaceSectionHeader } from '@canopy/ui-shared/components';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  ActionMenuItems,
  type ActionMenuItem,
} from '@canopy/ui-shared/primitives/ActionMenuItems';
import type {
  PairedComputerHoldResult,
  PairedComputerState,
  PairedComputerUpdate,
  PairedComputersApi,
  RemoteHostUpdateStatus,
  SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import {
  SidebarSurface,
  WorkspacesSidebarSections,
  type WorktreeRowOverrides,
  type WorktreeRowSlotContext,
} from '@canopy/ui-app';
import {
  partitionWorkspaces,
  partitionWorktrees,
  worktreeRowKey,
} from '@canopy/ui-app/code/shell/workspace-sections-model';
import { isWorktreeSelectable } from '@canopy/ui-app/code/shell/sidebar/sidebar-row-selection';
import {
  SidebarScrollArea,
  WorktreeSortableStateContext,
} from '@canopy/ui-app/code/shell/sidebar';
import type { CodeSidebarItemGroupCommands } from '@canopy/ui-app/code/shell/sidebar/CodeSidebarItemGroups';
import { StandaloneChatsSidebarSection } from '@canopy/ui-app/code/shell/StandaloneChatsSidebarSection';
import { AppAdvisorNav } from '@/components/app-advisor/AppAdvisorNav';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { DESKTOP_SHARED_SIDEBAR_STORAGE_KEY } from '@/components/sidebar/desktop-shared-sidebar-flag';
import {
  applyPairedSnapshot,
  MAX_PAIRED_SNAPSHOT_TASKS,
  MAX_PAIRED_SNAPSHOT_WORKSPACES,
  pairedTaskKey,
  PairedComputersSidebarFollower,
  pairedSidebarStore,
  readPairedAvailabilityAgain,
  registerPairedAvailabilityTarget,
} from '../paired-computers-sidebar-store';
import {
  pairedTaskCatalogKey,
  clearPairedComputerModelCatalog,
  usePairedComputerModelCatalogStore,
} from '@/stores/chat/paired-computer/model-catalog';
import {
  appendPairedSidebarRows,
  createPairedSidebarRowsBuilder,
  NO_PAIRED_SIDEBAR_ROWS,
  pairedChatScopeForRow,
  pairedRowForChatScope,
  pairedRowWorkspaceKey,
  selectDeferredEmptyWorkspaceIds,
} from '../paired-sidebar-rows';
import { pairedSidebarRowCapabilities } from '../paired-sidebar-capabilities';
import {
  pairedItemGroupCommands,
  pairedListGroupCommands,
  setPairedWorktreeFlags,
  type PairedOrganizeOptions,
} from '../paired-sidebar-organize';
import { oneWindowInvocationAllowed } from '@canopy/protocol/remote-control/channels';
import {
  advancePairedAccountGeneration,
  advancePairedDeviceReadFence,
  advancePairedReadFence,
  retirePairedActions,
  setPairedAccountUnconfirmed,
} from '@/stores/chat/paired-computer/account-generation';
import { PairedActionDroppedError } from '@/stores/chat/paired-computer/fenced-paired-invoke';
import { createAppError } from '@canopy/protocol/app-errors';
import {
  collectVisiblePairedDeviceIds,
  PairedComputerStatusRows,
  setPairedProjectCollapsed,
  usePairedSidebarRows,
  usePairedWorktreeRowOverrides,
} from '../usePairedComputersSidebar';

const MAC = 'Mb8kQz3Vh2xN0pRt5LwY7a';
const LINUX = 'Lx4_Tn9-Wd2Kc7Hs1Qe6Zb';
/** Member status reads develop made in the CAN-8486 unselected-group scenario. */
const DEVELOP_UNSELECTED_READS = 4;
const ORG = '7b7e9f62-6a1c-4d0e-9a51-3f6c2d1e8a40';
const ORG_PROJECT = '5d2f1a3b-8c4e-4f6a-9b7d-1e2c3a4b5c6d';

const CONNECTED: PairedComputerState = {
  status: 'connected',
  version: { protocolVersion: 26, appVersion: '1.24.0' },
  capabilities: ['approvals', 'chats', 'composer', 'sidebar'],
};

const LOCAL_STOREFRONT: SingleRepoSidebarItem = {
  type: 'single-repo',
  id: 'storefront',
  name: 'storefront',
  repoPath: '/repos/storefront',
  color: '#3B82F6',
  collapsed: false,
  order: 0,
  worktrees: [],
  owner: {
    type: 'organization',
    organizationId: ORG,
    projectId: ORG_PROJECT,
    instanceId: '0c9a7e51-3d2b-4f18-8e6a-5b4c3d2e1f00',
    bindingGeneration: 1,
  },
};
const LOCAL_DOCS: SingleRepoSidebarItem = {
  type: 'single-repo',
  id: 'docs',
  name: 'docs',
  repoPath: '/repos/docs',
  color: '#10B981',
  collapsed: false,
  order: 1,
  worktrees: [],
};

const LOCAL_SNAPSHOT: Pick<SessionViewModel, 'workspaces' | 'worktrees'> = {
  workspaces: [
    {
      localId: 'storefront',
      name: 'storefront',
      type: 'single-repo',
      order: 0,
    },
    { localId: 'docs', name: 'docs', type: 'single-repo', order: 1 },
  ],
  worktrees: [
    {
      localId: 'csv-export',
      workspaceLocalId: 'storefront',
      branch: 'csv-export',
      order: 0,
    },
  ],
};

/** A paired computer's `desktop:session-snapshot`, as it sends one. */
function macSnapshot(
  task: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    workspaces: [
      {
        localId: 'shop',
        name: 'storefront',
        type: 'single-repo',
        owner: {
          type: 'organization',
          organizationId: ORG,
          projectId: ORG_PROJECT,
        },
      },
      // Personal, with no address sent: it can't be matched, so it lists as
      // its own project even though this computer has one named the same.
      { localId: 'docs-remote', name: 'docs', type: 'single-repo' },
      // A flat (Chats) project lists no tasks from paired computers yet.
      { localId: 'chats', name: 'Personal', type: 'cowork' },
    ],
    worktrees: [
      {
        localId: 'fix-upload',
        workspaceLocalId: 'shop',
        branch: 'fix-upload',
        label: 'Fix flaky upload test',
        order: 0,
        ...task,
      },
      {
        localId: 'search',
        workspaceLocalId: 'docs-remote',
        branch: 'search',
        order: 0,
      },
      { localId: 'chat-1', workspaceLocalId: 'chats', branch: 'cloud' },
    ],
  };
}

interface FakeApi {
  readonly api: PairedComputersApi;
  readonly invoke: jest.Mock;
  readonly release: jest.Mock;
  readonly hold: jest.Mock;
  readonly send: jest.Mock;
  readonly localProjectFacts: jest.Mock;
  /** `pairedComputers.update`: an update step on a computer (CAN-7770). */
  readonly runUpdate: jest.Mock;
  state(deviceId: string, state: PairedComputerState): void;
  update(deviceId: string, update: PairedComputerUpdate): void;
  /** Answers held calls in the order they were made. */
  readonly pendingHolds: Map<
    string,
    (result: PairedComputerHoldResult) => void
  >;
}

/**
 * A snapshot reply narrowed the way the serving computer narrows it
 * (composeDesktopSessionSnapshot over listWorkspaceRemoteControlEntities): a
 * read naming a workspace gets only that workspace and worktree, no
 * standalone chats and no notices.
 */
function servedFor(reply: unknown, args: unknown): unknown {
  const scope: unknown = Array.isArray(args) ? Reflect.get(args, 0) : undefined;
  const field = (value: unknown, key: string): unknown =>
    typeof value === 'object' && value !== null
      ? Reflect.get(value, key)
      : undefined;
  const workspaceLocalId = field(scope, 'workspaceLocalId');
  if (
    typeof reply !== 'object' ||
    reply === null ||
    typeof workspaceLocalId !== 'string'
  )
    return reply;
  const worktreeLocalId = field(scope, 'worktreeLocalId');
  const rows = (key: string): unknown[] => {
    const value = field(reply, key);
    return Array.isArray(value) ? value.map((row): unknown => row) : [];
  };
  const served: Record<string, unknown> = { ...reply };
  delete served['notices'];
  return {
    ...served,
    workspaces: rows('workspaces').filter(
      (workspace) => field(workspace, 'localId') === workspaceLocalId,
    ),
    worktrees: rows('worktrees').filter(
      (worktree) =>
        field(worktree, 'workspaceLocalId') === workspaceLocalId &&
        (typeof worktreeLocalId !== 'string' ||
          field(worktree, 'localId') === worktreeLocalId),
    ),
    standaloneChats: [],
  };
}

function fakeApi(
  replies: (deviceId: string, args: unknown) => Promise<unknown> = () =>
    Promise.resolve(macSnapshot()),
  { autoHold = true }: { autoHold?: boolean } = {},
): FakeApi {
  const states = new Map<string, Set<(state: PairedComputerState) => void>>();
  const updates = new Map<
    string,
    Set<(update: PairedComputerUpdate) => void>
  >();
  const pendingHolds = new Map<
    string,
    (result: PairedComputerHoldResult) => void
  >();
  // Approvals answer at once with none pending; snapshots as the test says.
  const invoke = jest.fn((deviceId: string, channel: string, args?: unknown) =>
    channel === 'approval:pending-requests'
      ? Promise.resolve([])
      : replies(deviceId, args).then((reply) => servedFor(reply, args)),
  );
  const release = jest.fn((): Promise<void> => Promise.resolve());
  const hold = jest.fn(
    (deviceId: string): Promise<PairedComputerHoldResult> =>
      autoHold
        ? Promise.resolve({ holdId: `hold-${deviceId}`, state: CONNECTED })
        : new Promise((resolve) => pendingHolds.set(deviceId, resolve)),
  );
  const localProjectFacts = jest.fn(() => Promise.resolve({}));
  const runUpdate = jest.fn((): Promise<void> => Promise.resolve());
  const send = jest.fn();
  const listen = <T,>(
    map: Map<string, Set<(value: T) => void>>,
    deviceId: string,
    listener: (value: T) => void,
  ): (() => void) => {
    const set = map.get(deviceId) ?? new Set();
    set.add(listener);
    map.set(deviceId, set);
    return () => set.delete(listener);
  };
  const api: PairedComputersApi = {
    hold,
    release,
    invoke,
    send,
    getState: jest.fn(() => Promise.resolve(CONNECTED)),
    onUpdate: (deviceId, listener) => listen(updates, deviceId, listener),
    onStateChanged: (deviceId, listener) => listen(states, deviceId, listener),
    localProjectFacts,
    update: runUpdate,
  };
  return {
    api,
    invoke,
    release,
    hold,
    send,
    localProjectFacts,
    runUpdate,
    pendingHolds,
    state: (deviceId, state) => {
      for (const listener of states.get(deviceId) ?? []) listener(state);
    },
    update: (deviceId, update) => {
      for (const listener of updates.get(deviceId) ?? []) listener(update);
    },
  };
}

/** A control's accessible name from `aria-labelledby`, as assistive tech reads it. */
function accessibleName(element: Element | null): string | null {
  const ids = element?.getAttribute('aria-labelledby');
  if (!ids) return element?.getAttribute('aria-label') ?? null;
  return ids
    .split(' ')
    .map((id) => element?.ownerDocument.getElementById(id)?.textContent ?? '')
    .join(' ');
}

function snapshotReads(fake: FakeApi): number {
  return fake.invoke.mock.calls.filter(
    ([, channel]) => channel === 'desktop:session-snapshot',
  ).length;
}

/** Lets every pending reply and the reads they chain run to the end. */
async function settle(): Promise<void> {
  for (let index = 0; index < 3; index += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function rowsFor(
  build: ReturnType<typeof createPairedSidebarRowsBuilder>,
): ReturnType<ReturnType<typeof createPairedSidebarRowsBuilder>> {
  return build({
    localProjects: [LOCAL_STOREFRONT, LOCAL_DOCS],
    localFacts: null,
    accountId: null,
    computers: pairedSidebarStore.getState().structures,
  });
}

function rowContext(
  workspaceLocalId: string,
  localId: string,
): WorktreeRowSlotContext {
  return {
    workspace: {
      localId: workspaceLocalId,
      name: 'storefront',
      type: 'single-repo',
    },
    worktree: { localId, workspaceLocalId, branch: localId },
  } as unknown as WorktreeRowSlotContext;
}

/** Renders the row override hook for one row; returns its latest result and the render count. */
function renderOverrides(context: WorktreeRowSlotContext): {
  current: () => WorktreeRowOverrides | undefined;
  renders: () => number;
  root: Root;
} {
  let latest: WorktreeRowOverrides | undefined;
  let count = 0;
  function Probe(): null {
    latest = usePairedWorktreeRowOverrides(context);
    count += 1;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => {
    root.render(createElement(Probe));
  });
  return { current: () => latest, renders: () => count, root };
}

const DESKTOP: CanopyCapabilities = {
  localExecution: true,
  terminalPty: true,
  fileSystemAccess: 'read-write',
  voice: true,
  settingsScope: 'full',
  pipelines: 'execute',
  routing: 'in-memory',
  overviewNotifications: true,
  workspaceReordering: true,
  worktreeReordering: true,
  itemGrouping: true,
  worktreePinning: true,
  workspaceSettings: 'full',
  workspaceRemoval: 'archive',
  worktreeRemoval: 'archive',
  worktreeRetention: 'archive-or-delete',
  workspaceMoveToOrganization: true,
  worktreeCreation: true,
  worktreeMetadata: true,
  worktreeBranching: true,
  scriptActions: true,
};

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

let follower: PairedComputersSidebarFollower | null = null;
// Paired chats a test opened, as composers register their task (CAN-8351).
const openChats: Array<() => void> = [];
function openPairedChat(
  deviceId: string,
  target: { workspaceLocalId: string; worktreeLocalId: string },
): () => void {
  const release = registerPairedAvailabilityTarget(deviceId, target);
  openChats.push(release);
  return release;
}
afterEach(() => {
  follower?.dispose();
  follower = null;
  for (const release of openChats.splice(0)) release();
  setPairedAccountUnconfirmed(false);
  clearPairedComputerModelCatalog();
});

describe("paired computers' tasks in the main window's sidebar (CAN-7766)", () => {
  it("lists a computer's tasks under the matching project after the local ones, and a project only there as its own, never by name", async () => {
    const fake = fakeApi();
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    expect(fake.hold).toHaveBeenCalledWith(MAC);
    // The snapshot is read with no qualified id and no selector.
    expect(fake.invoke).toHaveBeenCalledWith(MAC, 'desktop:session-snapshot', [
      {},
    ]);
    const build = createPairedSidebarRowsBuilder(createProjectGrouper());
    const rows = rowsFor(build);
    const merged = appendPairedSidebarRows(LOCAL_SNAPSHOT, rows);

    // The org project matches by its identity: the task joins this
    // computer's storefront, after its local task.
    const storefront = merged.worktrees.filter(
      (worktree) => worktree.workspaceLocalId === 'storefront',
    );
    expect(storefront.map((worktree) => worktree.localId)).toEqual([
      'csv-export',
      `computer-${MAC}:fix-upload`,
    ]);
    expect(storefront[1]?.order ?? 0).toBeGreaterThan(
      storefront[0]?.order ?? 0,
    );
    expect(storefront[1]).toMatchObject({ label: 'Fix flaky upload test' });
    // Live status never rides on the list's rows; each row reads its own.
    expect(storefront[1]).not.toHaveProperty('isStreaming');

    // The Personal docs copy sent no address, so it is its own project,
    // after every local one, named for its computer; nothing merged it with
    // this computer's docs.
    const remoteDocs = `computer-${MAC}:docs-remote`;
    expect(merged.workspaces.map((workspace) => workspace.localId)).toEqual([
      'storefront',
      'docs',
      remoteDocs,
    ]);
    expect(merged.workspaces[2]).toMatchObject({
      name: 'docs on MacBook Pro',
      type: 'single-repo',
      layout: 'tree',
    });
    expect(
      merged.worktrees.find(
        (worktree) => worktree.localId === `computer-${MAC}:search`,
      )?.workspaceLocalId,
    ).toBe(remoteDocs);
    expect(rows.projects.get(remoteDocs)).toMatchObject({
      onlyOnPairedComputers: true,
      deviceIds: [MAC],
    });
    expect(rows.projects.get(remoteDocs)?.notSent.get(MAC)).toEqual([
      'identity',
      'repository-address',
    ]);
    expect(rows.projects.get('storefront')).toMatchObject({
      onlyOnPairedComputers: false,
    });
    // The flat Chats project is not listed from a paired computer yet.
    expect(
      merged.worktrees.some((worktree) => worktree.localId.endsWith(':chat-1')),
    ).toBe(false);
    // Unchanged input gives the same rows object back.
    expect(rowsFor(build)).toBe(rows);
  });

  it('keeps a task status live without rebuilding any list row, and one computer never rebuilds another', async () => {
    let macTask: Record<string, unknown> = {};
    const fake = fakeApi((deviceId) =>
      Promise.resolve(deviceId === MAC ? macSnapshot(macTask) : macSnapshot()),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([
      { deviceId: MAC, name: 'MacBook Pro' },
      { deviceId: LINUX, name: 'Linux workstation' },
    ]);
    await settle();
    const build = createPairedSidebarRowsBuilder(createProjectGrouper());
    const rows = rowsFor(build);
    const linux = pairedSidebarStore.getState().computers.get(LINUX);
    const probe = renderOverrides(
      rowContext('storefront', `computer-${MAC}:fix-upload`),
    );
    const local = renderOverrides(rowContext('storefront', 'csv-export'));
    expect(probe.current()).toMatchObject({ unavailable: false });
    expect(probe.current()?.isStreaming).toBeUndefined();

    // The task starts on the MacBook Pro.
    macTask = { isStreaming: true };
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'desktop:session-snapshot-stale',
        args: [],
      });
      await settle();
    });
    expect(probe.current()).toMatchObject({
      isStreaming: true,
      uiStatus: 'working',
    });
    // The list is not rebuilt and the other computer's entry is untouched.
    expect(rowsFor(build)).toBe(rows);
    expect(pairedSidebarStore.getState().computers.get(LINUX)).toBe(linux);
    // A local row does not render for a paired computer's update.
    expect(local.current()).toBeUndefined();
    expect(local.renders()).toBe(1);

    // It finishes, waiting for review.
    macTask = { isStreaming: false, hasUnread: true };
    await act(async () => {
      fake.update(MAC, { type: 'reconnected' });
      await settle();
    });
    expect(probe.current()).toMatchObject({
      isStreaming: false,
      hasUnread: true,
      uiStatus: 'unread',
    });
    macTask = { status: 'done' };
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'desktop:session-snapshot-stale',
        args: [],
      });
      await settle();
    });
    expect(probe.current()).toMatchObject({
      uiStatus: 'done',
      runtimeState: 'done',
    });
    expect(rowsFor(build)).toBe(rows);
    act(() => {
      probe.root.unmount();
      local.root.unmount();
    });
  });

  describe('a dropped computer that is still paired (CAN-8483)', () => {
    const ENDED: PairedComputerState = {
      status: 'unavailable',
      reason: 'ended',
      message: null,
    };
    const task = { workspaceLocalId: 'shop', worktreeLocalId: 'fix-upload' };
    const availability = (): unknown =>
      usePairedComputerModelCatalogStore.getState().availabilityByDevice[MAC];
    const listed = (): boolean =>
      pairedSidebarStore.getState().computers.get(MAC)?.structure != null;

    /** Followed, with a paired chat open there, then its host ends it. */
    async function followThenEnd(options?: {
      readonly isSessionEnded?: (deviceId: string) => boolean;
    }): Promise<{ readonly fake: FakeApi; readonly listeners: () => number }> {
      const fake = fakeApi(() =>
        Promise.resolve({
          ...macSnapshot(),
          providerAvailability: { cursor: true },
        }),
      );
      // The state listeners the follower holds on that computer.
      let listeners = 0;
      const counting: PairedComputersApi = {
        ...fake.api,
        onStateChanged: (deviceId, listener) => {
          listeners += 1;
          const off = fake.api.onStateChanged(deviceId, listener);
          return () => {
            listeners -= 1;
            off();
          };
        },
      };
      follower = new PairedComputersSidebarFollower(
        counting,
        jest.fn(),
        options,
      );
      follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
      openPairedChat(MAC, task);
      await settle();
      expect(listed()).toBe(true);
      expect(availability()).toEqual({ cursor: true });
      fake.state(MAC, ENDED);
      await settle();
      expect(listed()).toBe(false);
      expect(availability()).toBeUndefined();
      return { fake, listeners: () => listeners };
    }

    it('follows it again once a hold someone else took connects it: its rows and its open chat availability come back', async () => {
      const { fake } = await followThenEnd();
      const holds = fake.hold.mock.calls.length;
      fake.state(MAC, CONNECTED);
      await settle();
      expect(fake.hold).toHaveBeenCalledTimes(holds + 1);
      // Joining that hold's connection, never opening one.
      expect(fake.hold).toHaveBeenLastCalledWith(MAC, { joinOnly: true });
      expect(listed()).toBe(true);
      expect(availability()).toEqual({ cursor: true });
    });

    it('takes no hold and reads nothing on an ended or reconnecting state', async () => {
      const { fake } = await followThenEnd();
      const holds = fake.hold.mock.calls.length;
      const reads = fake.invoke.mock.calls.length;
      fake.state(MAC, { status: 'connecting' });
      fake.state(MAC, ENDED);
      await settle();
      expect(fake.hold).toHaveBeenCalledTimes(holds);
      expect(fake.invoke).toHaveBeenCalledTimes(reads);
      expect(listed()).toBe(false);
    });

    it('lists nothing when main refuses the join because no hold keeps a connection open, and tries again on the next connected state', async () => {
      const { fake } = await followThenEnd();
      // The connected event outlived its session: nothing there is open.
      fake.hold.mockRejectedValueOnce(
        new Error('That computer is not connected.'),
      );
      fake.state(MAC, CONNECTED);
      await settle();
      expect(fake.hold).toHaveBeenLastCalledWith(MAC, { joinOnly: true });
      expect(listed()).toBe(false);
      expect(availability()).toBeUndefined();
      fake.state(MAC, CONNECTED);
      await settle();
      expect(listed()).toBe(true);
    });

    it('stops listening once it is unpaired, so a later connected state takes no hold', async () => {
      const { fake, listeners } = await followThenEnd();
      follower?.follow([]);
      expect(listeners()).toBe(0);
      const holds = fake.hold.mock.calls.length;
      fake.state(MAC, CONNECTED);
      await settle();
      expect(fake.hold).toHaveBeenCalledTimes(holds);
    });

    it("does not follow a session its host ended again on a connected state until the person's Reconnect (CAN-8757)", async () => {
      let ended = true;
      const { fake } = await followThenEnd({ isSessionEnded: () => ended });
      const holds = fake.hold.mock.calls.length;
      // Connected, but this window's session there stays ended.
      fake.state(MAC, CONNECTED);
      await settle();
      expect(fake.hold).toHaveBeenCalledTimes(holds);
      expect(listed()).toBe(false);
      // The person clicks Reconnect: the session reopens and connects.
      ended = false;
      fake.state(MAC, CONNECTED);
      await settle();
      expect(fake.hold).toHaveBeenCalledTimes(holds + 1);
      expect(listed()).toBe(true);
    });
  });

  it('reads one snapshot at a time, so a stale signal mid-read reads once more after it, and a failed read keeps the rows', async () => {
    const answers: Array<(value: unknown) => void> = [];
    const failures: Array<(error: unknown) => void> = [];
    const fake = fakeApi(
      () =>
        new Promise((resolve, reject) => {
          answers.push(resolve);
          failures.push(reject);
        }),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    expect(snapshotReads(fake)).toBe(1);
    // Two signals while the first read runs ask for one more read, not two.
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    fake.update(MAC, { type: 'reconnected' });
    expect(snapshotReads(fake)).toBe(1);
    answers[0]?.(macSnapshot({ label: 'First' }));
    await settle();
    expect(snapshotReads(fake)).toBe(2);
    answers[1]?.(macSnapshot({ label: 'Second' }));
    await settle();
    const tasks = pairedSidebarStore.getState().computers.get(MAC)
      ?.structure?.tasks;
    expect(tasks?.find((task) => task.localId === 'fix-upload')?.label).toBe(
      'Second',
    );

    // A read that fails leaves the rows last read.
    fake.update(MAC, { type: 'reconnected' });
    failures[2]?.(new Error('remote_protocol_mismatch'));
    await settle();
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.structure?.tasks,
    ).toBe(tasks);
    // A reply that is not a snapshot changes nothing either.
    fake.update(MAC, { type: 'reconnected' });
    answers[3]?.({ refused: true });
    await settle();
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.structure?.tasks,
    ).toBe(tasks);
  });

  it("reads a paired computer's provider availability for the open paired chat's task, apart from its sidebar read (CAN-8351)", async () => {
    let reported: unknown = { claude: false, cursor: true };
    const fake = fakeApi(() =>
      Promise.resolve({ ...macSnapshot(), providerAvailability: reported }),
    );
    const availability = (): unknown =>
      usePairedComputerModelCatalogStore.getState().availabilityByDevice[MAC];
    // What each snapshot read asked for, as the follower sent it.
    const snapshotArgs: unknown[] = [];
    const recording: PairedComputersApi = {
      ...fake.api,
      invoke: (deviceId, channel, args) => {
        if (channel === 'desktop:session-snapshot') snapshotArgs.push(args);
        return fake.api.invoke(deviceId, channel, args);
      },
    };
    const task = { workspaceLocalId: 'shop', worktreeLocalId: 'fix-upload' };
    const stale = (): void => {
      fake.update(MAC, {
        type: 'push',
        channel: 'desktop:session-snapshot-stale',
        args: [],
      });
    };
    follower = new PairedComputersSidebarFollower(recording, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    // No paired chat open there: only the sidebar's read.
    expect(snapshotArgs).toEqual([[{}]]);
    expect(availability()).toBeUndefined();

    // A paired chat opens: a read for its task, whose reply's managed-runtime
    // availability applies, validated. The sidebar's read stays untargeted.
    const close = openPairedChat(MAC, task);
    await settle();
    expect(snapshotArgs).toEqual([[{}], [task]]);
    expect(availability()).toEqual({ cursor: true });
    // The computer's state moves: both read again on its stale push.
    reported = { cursor: false };
    stale();
    await settle();
    expect(snapshotArgs.slice(2)).toEqual([[{}], [task]]);
    expect(availability()).toEqual({ cursor: false });

    // The chat closes: its availability goes, and only the sidebar reads.
    close();
    expect(availability()).toBeUndefined();
    stale();
    await settle();
    expect(snapshotArgs.slice(4)).toEqual([[{}]]);
    expect(availability()).toBeUndefined();
  });

  it("keeps a paired computer's other projects and tasks in the sidebar while a paired chat is open there (CAN-8351)", async () => {
    const fake = fakeApi(() =>
      Promise.resolve({
        ...macSnapshot(),
        providerAvailability: { cursor: true },
      }),
    );
    const listed = (): unknown => {
      const structure = pairedSidebarStore
        .getState()
        .computers.get(MAC)?.structure;
      return {
        projects: structure?.workspaces.map((workspace) => workspace.localId),
        tasks: structure?.tasks.map((each) => each.localId),
      };
    };
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    const before = listed();
    expect(before).toEqual({
      projects: ['shop', 'docs-remote', 'chats'],
      tasks: ['fix-upload', 'search', 'chat-1'],
    });

    // A paired chat opens on one task: the computer serves that read narrowed
    // to the task, and none of it reaches the sidebar's rows.
    openPairedChat(MAC, {
      workspaceLocalId: 'shop',
      worktreeLocalId: 'fix-upload',
    });
    await settle();
    expect(listed()).toEqual(before);
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();
    expect(listed()).toEqual(before);
    fake.update(MAC, { type: 'reconnected' });
    await settle();
    expect(listed()).toEqual(before);
    expect(
      usePairedComputerModelCatalogStore.getState().availabilityByDevice[MAC],
    ).toEqual({ cursor: true });
  });

  it("keeps a paired chat's availability when another composer on that computer closes (CAN-8351)", async () => {
    const fake = fakeApi((_deviceId, args) =>
      Promise.resolve({
        ...macSnapshot(),
        providerAvailability: {
          cursor:
            Array.isArray(args) &&
            JSON.stringify(args[0]) ===
              JSON.stringify({
                workspaceLocalId: 'shop',
                worktreeLocalId: 'fix-upload',
              }),
        },
      }),
    );
    const availability = (): unknown =>
      usePairedComputerModelCatalogStore.getState().availabilityByDevice[MAC];
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    const task = { workspaceLocalId: 'shop', worktreeLocalId: 'fix-upload' };
    openPairedChat(MAC, task);
    await settle();
    expect(availability()).toEqual({ cursor: true });

    // The same task popped out, then the pop-out closes: the main window's
    // chat keeps its availability, with no read in between.
    const closePopOut = openPairedChat(MAC, { ...task });
    await settle();
    const reads = snapshotReads(fake);
    closePopOut();
    await settle();
    expect(availability()).toEqual({ cursor: true });
    expect(snapshotReads(fake)).toBe(reads);

    // Another task popped out takes over while open; when it closes, the main
    // window's task is read again and answers for its rows.
    const closeOther = openPairedChat(MAC, {
      workspaceLocalId: 'docs-remote',
      worktreeLocalId: 'search',
    });
    await settle();
    expect(availability()).toEqual({ cursor: false });
    closeOther();
    expect(availability()).toBeUndefined();
    await settle();
    expect(availability()).toEqual({ cursor: true });
  });

  it('never lets a read from before a switch away and back to the same task answer for it (CAN-8351)', async () => {
    // The sidebar's reads answer at once; each task's reads as the test says.
    const reads: Array<{
      readonly task: unknown;
      readonly answer: (value: unknown) => void;
    }> = [];
    const fake = fakeApi((_deviceId, args) =>
      JSON.stringify(args) === '[{}]'
        ? Promise.resolve(macSnapshot())
        : new Promise((resolve) => {
            reads.push({
              task: Array.isArray(args)
                ? Reflect.get(Object(args[0]), 'worktreeLocalId')
                : undefined,
              answer: resolve,
            });
          }),
    );
    const readsOf = (task: string): Array<(value: unknown) => void> =>
      reads.filter((read) => read.task === task).map((read) => read.answer);
    const availability = (): unknown =>
      usePairedComputerModelCatalogStore.getState().availabilityByDevice[MAC];
    const ready = (cursor: boolean): Record<string, unknown> => ({
      ...macSnapshot(),
      providerAvailability: { cursor },
    });
    openPairedChat(MAC, {
      workspaceLocalId: 'shop',
      worktreeLocalId: 'fix-upload',
    });
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    expect(readsOf('fix-upload')).toHaveLength(1);

    // Another task pops out and closes while the first read is out.
    const closeOther = openPairedChat(MAC, {
      workspaceLocalId: 'docs-remote',
      worktreeLocalId: 'search',
    });
    closeOther();
    await settle();
    // The read from before the switch counts for nothing...
    readsOf('fix-upload')[0]?.(ready(true));
    await settle();
    expect(availability()).toBeUndefined();
    // ...and the task's read after it answers for the rows.
    expect(readsOf('fix-upload')).toHaveLength(2);
    readsOf('fix-upload')[1]?.(ready(false));
    await settle();
    expect(availability()).toEqual({ cursor: false });
  });

  it("applies no availability reply while the account is being checked, and reads again once it's confirmed (CAN-8351)", async () => {
    // The sidebar's reads answer at once; the task's reads as the test says.
    const answers: Array<(value: unknown) => void> = [];
    const fake = fakeApi((_deviceId, args) =>
      JSON.stringify(args) === '[{}]'
        ? Promise.resolve(macSnapshot())
        : new Promise((resolve) => {
            answers.push(resolve);
          }),
    );
    const availability = (): unknown =>
      usePairedComputerModelCatalogStore.getState().availabilityByDevice[MAC];
    const ready = (cursor: boolean): Record<string, unknown> => ({
      ...macSnapshot(),
      providerAvailability: { cursor },
    });
    openPairedChat(MAC, {
      workspaceLocalId: 'shop',
      worktreeLocalId: 'fix-upload',
    });
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    expect(answers).toHaveLength(1);

    // An account notice while the read is out: its reply applies nothing.
    advancePairedReadFence();
    setPairedAccountUnconfirmed(true);
    answers[0]?.(ready(true));
    await settle();
    expect(availability()).toBeUndefined();

    // The same account is confirmed: the task is read again and answers.
    setPairedAccountUnconfirmed(false);
    await settle();
    expect(answers).toHaveLength(2);
    answers[1]?.(ready(true));
    await settle();
    expect(availability()).toEqual({ cursor: true });
  });

  it("keeps each paired task's catalog from its own read, through a pop-out on another task, and forgets them when the link drops (CAN-8352)", async () => {
    let failing: string | null = null;
    let withCatalog = true;
    let unreadable = false;
    // While set, the main window task's reads wait, so a catalog dropped
    // meanwhile would show.
    let held: Array<() => void> | null = null;
    const worktreeOf = (args: unknown): unknown =>
      Array.isArray(args) && typeof args[0] === 'object' && args[0] !== null
        ? Reflect.get(args[0], 'worktreeLocalId')
        : undefined;
    const fake = fakeApi((_deviceId, args) => {
      const worktree = worktreeOf(args);
      if (typeof worktree === 'string' && worktree === failing)
        return Promise.reject(new Error('remote_protocol_mismatch'));
      const reply = {
        ...macSnapshot(),
        providerAvailability: { cursor: true },
        ...(withCatalog && typeof worktree === 'string'
          ? {
              availableModels: unreadable
                ? [{ id: `model-${worktree}`, kind: 'a-newer-kind' }]
                : [
                    {
                      id: `model-${worktree}`,
                      label: `Model for ${worktree}`,
                      kind: 'model',
                      provider: 'codex',
                      harness: 'codex',
                      available: true,
                    },
                  ],
            }
          : {}),
      };
      if (worktree === 'fix-upload' && held !== null) {
        const waiting = held;
        return new Promise((resolve) => {
          waiting.push(() => resolve(reply));
        });
      }
      return Promise.resolve(reply);
    });
    const catalogOf = (worktreeLocalId: string): unknown =>
      usePairedComputerModelCatalogStore.getState().catalogsByDevice[MAC]?.[
        pairedTaskCatalogKey(
          worktreeLocalId === 'search' ? 'docs-remote' : 'shop',
          worktreeLocalId,
        )
      ];
    const listed = (worktreeLocalId: string): unknown => [
      expect.objectContaining({ id: `model-${worktreeLocalId}` }),
    ];
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    expect(catalogOf('fix-upload')).toBeUndefined();

    // The main window's chat: its task's own catalog, from the same read as
    // its availability.
    openPairedChat(MAC, {
      workspaceLocalId: 'shop',
      worktreeLocalId: 'fix-upload',
    });
    await settle();
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));

    // A pop-out on another task reads that one, and the main window's
    // catalog stays as it was while its own read is still out.
    held = [];
    const pendingMain = held;
    const closePopOut = openPairedChat(MAC, {
      workspaceLocalId: 'docs-remote',
      worktreeLocalId: 'search',
    });
    await settle();
    expect(catalogOf('search')).toEqual(listed('search'));
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));
    held = null;
    for (const answer of pendingMain) answer();
    await settle();
    // It closes: the main window's task is read again and still listed.
    closePopOut();
    await settle();
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));

    // A failed read marks its own task only.
    failing = 'search';
    const closeFailing = openPairedChat(MAC, {
      workspaceLocalId: 'docs-remote',
      worktreeLocalId: 'search',
    });
    await settle();
    expect(catalogOf('search')).toBe('failed');
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));
    closeFailing();
    await settle();

    // A reply with no catalog this window can read counts as a failure too.
    failing = null;
    withCatalog = false;
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();
    expect(catalogOf('fix-upload')).toBe('failed');

    // So does a list none of whose rows this window can read.
    withCatalog = true;
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));
    unreadable = true;
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();
    expect(catalogOf('fix-upload')).toBe('failed');

    // The link drops: every task catalog of that computer goes at once.
    unreadable = false;
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));
    fake.state(MAC, { status: 'connecting' });
    expect(
      usePairedComputerModelCatalogStore.getState().catalogsByDevice[MAC],
    ).toBeUndefined();
  });

  it("dedupes and bounds a paired catalog's thinking levels before publishing it (CAN-8352)", async () => {
    const repeated = Array.from({ length: 40 }, (_, index) =>
      index % 2 === 0 ? 'low' : 'high',
    );
    const fake = fakeApi((_deviceId, args) =>
      Promise.resolve({
        ...macSnapshot(),
        ...(JSON.stringify(args) === '[{}]'
          ? {}
          : {
              availableModels: [
                {
                  id: 'gpt-remote',
                  label: 'GPT Remote',
                  kind: 'model',
                  provider: 'codex',
                  harness: 'codex',
                  available: true,
                  supportedThinkingLevels: repeated,
                  harnessChoices: [
                    {
                      harness: 'codex',
                      provider: 'codex',
                      supportedThinkingLevels: repeated,
                    },
                  ],
                },
              ],
            }),
      }),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    openPairedChat(MAC, {
      workspaceLocalId: 'shop',
      worktreeLocalId: 'fix-upload',
    });
    await settle();
    const catalog: unknown =
      usePairedComputerModelCatalogStore.getState().catalogsByDevice[MAC]?.[
        pairedTaskCatalogKey('shop', 'fix-upload')
      ];
    expect(catalog).toEqual([
      expect.objectContaining({
        supportedThinkingLevels: ['low', 'high'],
        harnessChoices: [
          expect.objectContaining({ supportedThinkingLevels: ['low', 'high'] }),
        ],
      }),
    ]);
  });

  it("reads every open paired chat's task once, so a composer behind a pop-out gets its catalog back after a drop and from its own Try again (CAN-8352)", async () => {
    let failing: string | null = null;
    const asked: unknown[] = [];
    const fake = fakeApi((_deviceId, args) => {
      const worktree: unknown = Array.isArray(args)
        ? Reflect.get(Object(args[0]), 'worktreeLocalId')
        : undefined;
      if (typeof worktree !== 'string') return Promise.resolve(macSnapshot());
      asked.push(worktree);
      if (worktree === failing)
        return Promise.reject(new Error('remote_protocol_mismatch'));
      return Promise.resolve({
        ...macSnapshot(),
        availableModels: [
          {
            id: `model-${worktree}`,
            label: `Model for ${worktree}`,
            kind: 'model',
            provider: 'codex',
            available: true,
          },
        ],
      });
    });
    const catalogOf = (worktreeLocalId: string): unknown =>
      usePairedComputerModelCatalogStore.getState().catalogsByDevice[MAC]?.[
        pairedTaskCatalogKey(
          worktreeLocalId === 'search' ? 'docs-remote' : 'shop',
          worktreeLocalId,
        )
      ];
    const listed = (worktreeLocalId: string): unknown => [
      expect.objectContaining({ id: `model-${worktreeLocalId}` }),
    ];
    const readsOf = (worktreeLocalId: string): number =>
      asked.filter((each) => each === worktreeLocalId).length;
    const main = { workspaceLocalId: 'shop', worktreeLocalId: 'fix-upload' };
    const popOut = {
      workspaceLocalId: 'docs-remote',
      worktreeLocalId: 'search',
    };
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    openPairedChat(MAC, main);
    openPairedChat(MAC, popOut);
    await settle();
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));
    expect(catalogOf('search')).toEqual(listed('search'));

    // The link drops and comes back with the pop-out still the newest: the
    // main window's task is read again too, not left waiting.
    fake.state(MAC, { status: 'connecting' });
    expect(catalogOf('fix-upload')).toBeUndefined();
    fake.state(MAC, CONNECTED);
    await settle();
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));
    expect(catalogOf('search')).toEqual(listed('search'));

    // The main window's read fails; its Try again reads its own task.
    failing = 'fix-upload';
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();
    expect(catalogOf('fix-upload')).toBe('failed');
    failing = null;
    const before = readsOf('fix-upload');
    readPairedAvailabilityAgain(MAC);
    await settle();
    expect(readsOf('fix-upload')).toBe(before + 1);
    expect(catalogOf('fix-upload')).toEqual(listed('fix-upload'));

    // Two composers on the same task: one read for it.
    openPairedChat(MAC, { ...popOut });
    await settle();
    const searchReads = readsOf('search');
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();
    expect(readsOf('search')).toBe(searchReads + 1);
    expect(readsOf('fix-upload')).toBe(before + 2);
  });

  it("keeps a paired computer's availability to the read's own entry, connection and task (CAN-8351)", async () => {
    // The sidebar's reads answer at once; the task's reads as the test says.
    const answers: Array<(value: unknown) => void> = [];
    const failures: Array<(error: unknown) => void> = [];
    const fake = fakeApi((_deviceId, args) =>
      JSON.stringify(args) === '[{}]'
        ? Promise.resolve(macSnapshot())
        : new Promise((resolve, reject) => {
            answers.push(resolve);
            failures.push(reject);
          }),
    );
    const availability = (): unknown =>
      usePairedComputerModelCatalogStore.getState().availabilityByDevice[MAC];
    const ready = (cursor: boolean): Record<string, unknown> => ({
      ...macSnapshot(),
      providerAvailability: { cursor },
    });
    const stale = (): void => {
      fake.update(MAC, {
        type: 'push',
        channel: 'desktop:session-snapshot-stale',
        args: [],
      });
    };
    const closeFirst = openPairedChat(MAC, {
      workspaceLocalId: 'shop',
      worktreeLocalId: 'fix-upload',
    });
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    answers[0]?.(ready(true));
    await settle();
    expect(availability()).toEqual({ cursor: true });

    // The link drops after a read went out: the rows close at once, and that
    // read's reply, replayed after the resume, never reopens them.
    stale();
    await settle();
    fake.state(MAC, { status: 'connecting' });
    expect(availability()).toBeUndefined();
    fake.state(MAC, CONNECTED);
    answers[1]?.(ready(true));
    await settle();
    expect(availability()).toBeUndefined();
    // The read after the reconnect answers for the rows.
    answers[2]?.(ready(false));
    await settle();
    expect(availability()).toEqual({ cursor: false });

    // Another task opens during a read: that read's reply never stands in.
    stale();
    await settle();
    closeFirst();
    openPairedChat(MAC, {
      workspaceLocalId: 'shop',
      worktreeLocalId: 'other-task',
    });
    answers[3]?.(ready(true));
    await settle();
    expect(availability()).toBeUndefined();
    answers[4]?.(ready(true));
    await settle();
    expect(availability()).toEqual({ cursor: true });

    // The current read's own failure clears.
    stale();
    await settle();
    failures[5]?.(new Error('remote_protocol_mismatch'));
    await settle();
    expect(availability()).toBeUndefined();
    stale();
    await settle();
    answers[6]?.(ready(true));
    await settle();
    expect(availability()).toEqual({ cursor: true });

    // An old entry's reply never touches the current entry's availability...
    stale();
    await settle();
    const oldReply = answers.length - 1;
    follower.follow([]);
    expect(availability()).toBeUndefined();
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    answers[answers.length - 1]?.(ready(true));
    await settle();
    expect(availability()).toEqual({ cursor: true });
    answers[oldReply]?.(ready(false));
    await settle();
    expect(availability()).toEqual({ cursor: true });

    // ...and neither does an old entry's failure: only the current read's
    // own failure clears.
    stale();
    await settle();
    const oldFailure = failures.length - 1;
    follower.follow([]);
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    answers[answers.length - 1]?.(ready(true));
    await settle();
    expect(availability()).toEqual({ cursor: true });
    failures[oldFailure]?.(new Error('late failure of an old entry'));
    await settle();
    expect(availability()).toEqual({ cursor: true });
  });

  it("marks a connecting computer's rows unavailable and says why, with one status row per computer that is connecting with no tasks yet or needs an update", async () => {
    const fake = fakeApi(() => Promise.resolve(macSnapshot()), {
      autoHold: false,
    });
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([
      { deviceId: MAC, name: 'MacBook Pro' },
      { deviceId: LINUX, name: 'Linux workstation' },
    ]);
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => {
      root.render(createElement(PairedComputerStatusRows));
    });
    // Nothing has arrived: one row per computer, saying why.
    expect(container.textContent).toContain('MacBook Pro');
    expect(container.textContent).toContain('Connecting…');
    await act(async () => {
      fake.pendingHolds.get(LINUX)?.({
        holdId: 'hold-linux',
        state: {
          status: 'needs-update',
          reason: 'computer-too-old',
          computerVersion: null,
          computerAppVersion: '1.10.0',
          thisComputerVersion: { protocolVersion: 26, appVersion: '1.24.0' },
          update: null,
        },
      });
      fake.pendingHolds.get(MAC)?.({ holdId: 'hold-mac', state: CONNECTED });
      await settle();
    });
    expect(container.textContent).toContain('Linux workstation');
    // It has no update operations, so it updates on itself (CAN-7770).
    expect(container.textContent).toContain('Update it there');
    // The MacBook Pro's tasks arrived, so it has no status row now.
    expect(container.textContent).not.toContain('MacBook Pro');

    // It drops and reconnects: its rows stay, unavailable, and say why.
    const probe = renderOverrides(
      rowContext('storefront', `computer-${MAC}:fix-upload`),
    );
    await act(async () => {
      fake.state(MAC, { status: 'connecting' });
      await settle();
    });
    expect(probe.current()).toMatchObject({ unavailable: true });
    expect(probe.current()?.isStreaming).toBeUndefined();
    const marker = document.createElement('div');
    const markerRoot = createRoot(marker);
    act(() => {
      markerRoot.render(
        createElement(
          (): JSX.Element => <>{probe.current()?.trailingIconSlot}</>,
        ),
      );
    });
    expect(
      marker.querySelector('[role="img"]')?.getAttribute('aria-label'),
    ).toBe('On MacBook Pro, connecting');
    expect(marker.querySelector('[role="img"]')?.getAttribute('tabindex')).toBe(
      '0',
    );
    act(() => {
      markerRoot.unmount();
      probe.root.unmount();
      root.unmount();
    });
  });

  it('turning the switch off releases every hold and removes the rows; a hold that answers after is released at once', async () => {
    const fake = fakeApi(() => Promise.resolve(macSnapshot()), {
      autoHold: false,
    });
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([
      { deviceId: MAC, name: 'MacBook Pro' },
      { deviceId: LINUX, name: 'Linux workstation' },
    ]);
    fake.pendingHolds.get(MAC)?.({ holdId: 'hold-mac', state: CONNECTED });
    await settle();
    expect(pairedSidebarStore.getState().computers.size).toBe(2);

    follower.dispose();
    expect(fake.release).toHaveBeenCalledWith('hold-mac');
    expect(pairedSidebarStore.getState().computers.size).toBe(0);
    expect(pairedSidebarStore.getState().structures.size).toBe(0);
    // The Linux workstation's hold answers after the switch went off.
    fake.pendingHolds.get(LINUX)?.({ holdId: 'hold-linux', state: CONNECTED });
    await settle();
    expect(fake.release).toHaveBeenCalledWith('hold-linux');
    expect(snapshotReads(fake)).toBe(1);
    expect(pairedSidebarStore.getState().computers.size).toBe(0);
    // Late events change nothing.
    fake.update(MAC, { type: 'reconnected' });
    expect(snapshotReads(fake)).toBe(1);
  });

  it('a computer unpaired while held leaves at once, and offline or ended computers are not listed or held again', async () => {
    const fake = fakeApi();
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([
      { deviceId: MAC, name: 'MacBook Pro' },
      { deviceId: LINUX, name: 'Linux workstation' },
    ]);
    await settle();
    // Main reports the MacBook Pro unpaired: its rows go, and its hold is let go.
    fake.state(MAC, {
      status: 'unavailable',
      reason: 'not-paired',
      message: null,
    });
    expect(pairedSidebarStore.getState().computers.has(MAC)).toBe(false);
    expect(fake.release).toHaveBeenCalledWith(`hold-${MAC}`);
    // The pairing list catching up holds it no more.
    follower.follow([{ deviceId: LINUX, name: 'Linux workstation' }]);
    expect(fake.hold).toHaveBeenCalledTimes(2);

    // The Linux workstation ends the session on purpose: it is not listed,
    // and is not held again while it stays in the list.
    fake.state(LINUX, {
      status: 'unavailable',
      reason: 'ended',
      message: null,
    });
    follower.follow([{ deviceId: LINUX, name: 'Linux workstation' }]);
    expect(fake.hold).toHaveBeenCalledTimes(2);
    expect(pairedSidebarStore.getState().computers.size).toBe(0);
    // Once it goes offline and comes back, it is held again.
    follower.follow([]);
    follower.follow([{ deviceId: LINUX, name: 'Linux workstation' }]);
    expect(fake.hold).toHaveBeenCalledTimes(3);
  });

  it('shows a task waiting for a tool approval on its computer, read only, and keeps pushes that land during the read', async () => {
    let pendingReply: (value: unknown) => void = () => undefined;
    const fake = fakeApi(() => Promise.resolve(macSnapshot()));
    fake.invoke.mockImplementation((_deviceId: string, channel: string) =>
      channel === 'approval:pending-requests'
        ? new Promise((resolve) => {
            pendingReply = resolve;
          })
        : Promise.resolve(macSnapshot()),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    // Read after the snapshot, with no arguments; nothing answers it from here.
    expect(fake.invoke).toHaveBeenCalledWith(
      MAC,
      'approval:pending-requests',
      [],
    );
    const probe = renderOverrides(
      rowContext('storefront', `computer-${MAC}:fix-upload`),
    );
    // A request pushed while the read is in flight survives the reply,
    // which was taken before it.
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'approval:request',
        args: [
          {
            requestId: 'r-2',
            projectId: 'docs-remote',
            worktreeId: 'search',
            chatId: 'c',
          },
        ],
      });
      pendingReply([
        {
          requestId: 'r-1',
          projectId: 'shop',
          worktreeId: 'fix-upload',
          chatId: 'c',
        },
      ]);
      await settle();
    });
    expect(probe.current()).toMatchObject({ hasPendingToolApproval: true });
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.toolApprovals,
    ).toEqual(
      new Set([
        pairedTaskKey('shop', 'fix-upload'),
        pairedTaskKey('docs-remote', 'search'),
      ]),
    );
    // An approval for the same worktreeId in a different project must not mark
    // this project's task as awaiting approval.
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'approval:request',
        args: [
          {
            requestId: 'r-other',
            projectId: 'other-project',
            worktreeId: 'fix-upload',
            chatId: 'c',
          },
        ],
      });
      await settle();
    });
    // Answered or withdrawn on that computer: the row no longer waits.
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'approval:cancelled',
        args: [{ requestId: 'r-1' }],
      });
      await settle();
    });
    expect(probe.current()).toMatchObject({ hasPendingToolApproval: false });
    expect(
      fake.invoke.mock.calls.every(
        ([, channel]) =>
          channel === 'desktop:session-snapshot' ||
          channel === 'approval:pending-requests',
      ),
    ).toBe(true);
    expect(fake.send).not.toHaveBeenCalled();
    act(() => {
      probe.root.unmount();
    });
  });

  it('never reads approvals from a computer that does not announce them', async () => {
    const fake = fakeApi();
    fake.hold.mockImplementation((deviceId: string) =>
      Promise.resolve({
        holdId: `hold-${deviceId}`,
        state: { ...CONNECTED, capabilities: ['chats', 'composer', 'sidebar'] },
      }),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    fake.update(MAC, {
      type: 'push',
      channel: 'approval:request',
      args: [{ requestId: 'r-1', projectId: 'shop', worktreeId: 'fix-upload' }],
    });
    expect(fake.invoke).not.toHaveBeenCalledWith(
      MAC,
      'approval:pending-requests',
      [],
    );
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.toolApprovals.size,
    ).toBe(0);
  });

  it("a paired row offers nothing that changes it and never reaches this computer's local paths", async () => {
    const caps = pairedSidebarRowCapabilities(DESKTOP);
    expect(caps).toMatchObject({
      worktreeRemoval: false,
      worktreeReordering: false,
      worktreePinning: false,
      worktreeMetadata: false,
      worktreeCreation: false,
      worktreeBranching: false,
      itemGrouping: false,
      workspaceSettings: false,
      workspaceRemoval: false,
      workspaceReordering: false,
      scriptActions: false,
      localExecution: false,
    });
    expect(caps).not.toHaveProperty('worktreeRetention');
    // Multi-select needs removal, so a paired row can't join a selection.
    expect(
      isWorktreeSelectable({
        subject: 'worktree',
        worktreeRemoval: caps.worktreeRemoval,
        commandsDisabled: false,
        hidden: false,
        removalInProgress: false,
      }),
    ).toBe(false);

    const { routeDesktopSidebarSelection, isSnapshotWorktreeListed } =
      await import('@/components/sidebar/DesktopSharedSidebarHost');
    // Listed in this computer's project though its store never holds it, as
    // a local row the store let go of is not.
    const storeProjects = [
      { id: 'storefront', type: 'single-repo', worktrees: [] },
    ];
    expect(
      isSnapshotWorktreeListed(storeProjects, {
        workspaceLocalId: 'storefront',
        localId: `computer-${MAC}:fix-upload`,
      }),
    ).toBe(true);
    expect(
      isSnapshotWorktreeListed(storeProjects, {
        workspaceLocalId: 'storefront',
        localId: 'csv-export',
      }),
    ).toBe(false);
    const actions = {
      navigate: jest.fn(),
      openStandaloneChat: jest.fn(),
      selectWorkspace: jest.fn(),
      selectWorktree: jest.fn(),
      openPairedComputer: jest.fn(),
      openPairedChat: null,
    };
    // Listed under this computer's copy of the project; on the paired
    // computer the task lives in its own project, `shop`.
    const pairedRows = {
      workspaces: [],
      worktrees: [
        {
          localId: `computer-${MAC}:fix-upload`,
          workspaceLocalId: 'storefront',
          branch: 'fix-upload',
        },
      ],
      projects: new Map(),
      rowRemoteWorkspaceIds: new Map([
        [
          pairedRowWorkspaceKey('storefront', `computer-${MAC}:fix-upload`),
          'shop',
        ],
      ]),
      itemGroups: new Map(),
      groupRemoteWorkspaceIds: new Map(),
    };
    const snapshot = {
      ...appendPairedSidebarRows(LOCAL_SNAPSHOT, pairedRows),
      standaloneChats: [],
    } as unknown as SessionViewModel;
    const pairedSelection = {
      kind: 'worktree',
      workspaceLocalId: 'storefront',
      worktreeLocalId: `computer-${MAC}:fix-upload`,
    } as const;
    // With the one-window switch off it opens that computer's own window
    // and selects nothing here.
    routeDesktopSidebarSelection(
      pairedSelection,
      snapshot,
      actions,
      pairedRows,
    );
    expect(actions.openPairedComputer).toHaveBeenCalledWith(MAC);
    expect(actions.selectWorktree).not.toHaveBeenCalled();
    expect(actions.navigate).not.toHaveBeenCalled();
    expect(actions.openStandaloneChat).not.toHaveBeenCalled();
    // With it on (CAN-8042) it opens in this window, addressed by the task's
    // own project on that computer, never this computer's `storefront`.
    const openPairedChat = jest.fn(() => true);
    const oneWindowActions = { ...actions, openPairedChat };
    routeDesktopSidebarSelection(
      pairedSelection,
      snapshot,
      oneWindowActions,
      pairedRows,
    );
    expect(openPairedChat).toHaveBeenCalledWith({
      projectId: `computer-${MAC}:shop`,
      worktreeId: `computer-${MAC}:fix-upload`,
    });
    expect(actions.navigate).toHaveBeenCalledWith('main');
    expect(actions.openPairedComputer).toHaveBeenCalledTimes(1);
    expect(actions.selectWorktree).not.toHaveBeenCalled();
    // The row the open chat came from is its selection.
    expect(
      pairedRowForChatScope(pairedRows, {
        projectId: `computer-${MAC}:shop`,
        worktreeId: `computer-${MAC}:fix-upload`,
      }),
    ).toMatchObject({
      workspaceLocalId: 'storefront',
      localId: `computer-${MAC}:fix-upload`,
    });
    // A row the paired rows did not emit has no project to address.
    expect(
      pairedChatScopeForRow(
        pairedRows,
        'billing',
        `computer-${MAC}:fix-upload`,
      ),
    ).toBeNull();
    // A local row still selects as before, whichever way the switch is.
    for (const each of [actions, oneWindowActions]) {
      routeDesktopSidebarSelection(
        {
          kind: 'worktree',
          workspaceLocalId: 'storefront',
          worktreeLocalId: 'csv-export',
        },
        snapshot,
        each,
        pairedRows,
      );
    }
    expect(actions.selectWorktree).toHaveBeenCalledTimes(2);
    expect(actions.selectWorktree).toHaveBeenCalledWith(
      'storefront',
      'csv-export',
    );
    expect(openPairedChat).toHaveBeenCalledTimes(1);
    expect(actions.openPairedComputer).toHaveBeenCalledTimes(1);
    // A refused open (the account is being checked) leaves the page as it
    // was.
    const refusedActions = {
      ...actions,
      navigate: jest.fn(),
      openPairedChat: jest.fn(() => false),
    };
    const leaveOrchestrator = jest.fn();
    routeDesktopSidebarSelection(
      pairedSelection,
      snapshot,
      refusedActions,
      pairedRows,
      leaveOrchestrator,
    );
    expect(refusedActions.openPairedChat).toHaveBeenCalledTimes(1);
    expect(refusedActions.navigate).not.toHaveBeenCalled();
    // ...the docked Orchestrator included, which an accepted open leaves.
    expect(leaveOrchestrator).not.toHaveBeenCalled();
    routeDesktopSidebarSelection(
      pairedSelection,
      snapshot,
      oneWindowActions,
      pairedRows,
      leaveOrchestrator,
    );
    expect(leaveOrchestrator).toHaveBeenCalledTimes(1);
  });

  it('keeps local tasks ahead of paired tasks under last-updated sorting', () => {
    const olderLocal = {
      localId: 'csv-export',
      workspaceLocalId: 'storefront',
      branch: 'csv-export',
      createdAt: '2026-11-20T00:00:00Z',
      lastActivityAt: '2026-11-20T00:00:00Z',
      order: 0,
    };
    const newerLocal = {
      localId: 'checkout-fix',
      workspaceLocalId: 'storefront',
      branch: 'checkout-fix',
      createdAt: '2026-11-21T00:00:00Z',
      lastActivityAt: '2026-11-21T00:00:00Z',
      order: 1,
    };
    const newestPaired = {
      localId: `computer-${MAC}:fix-upload`,
      workspaceLocalId: 'storefront',
      branch: 'fix-upload',
      createdAt: '2026-11-25T12:00:00Z',
      lastActivityAt: '2026-11-25T12:00:00Z',
      order: 1_000_000_000,
    };

    const { visible } = partitionWorktrees(
      [olderLocal, newerLocal, newestPaired],
      'storefront',
      'last-updated',
    );
    expect(visible.map((row) => row.localId)).toEqual([
      'checkout-fix',
      'csv-export',
      `computer-${MAC}:fix-upload`,
    ]);
  });

  it('rejects a paired snapshot with malformed nested workspace metadata and keeps the last valid snapshot', async () => {
    const fake = fakeApi(() =>
      Promise.resolve({
        workspaces: [
          {
            localId: 'mac-sf',
            name: 'storefront',
            type: 'single-repo',
            repositoryIdentity: { owner: 'acme', repo: 'storefront' },
          },
        ],
        worktrees: [
          {
            localId: 'fix-upload',
            workspaceLocalId: 'mac-sf',
            branch: 'fix-upload',
          },
        ],
      }),
    );
    const follower = new PairedComputersSidebarFollower(
      fake.api,
      () => undefined,
    );
    follower.follow([{ deviceId: MAC, name: 'Work Mac' }]);
    await settle();

    const validStructure = pairedSidebarStore
      .getState()
      .computers.get(MAC)?.structure;
    expect(validStructure?.workspaces).toHaveLength(1);
    expect(validStructure?.tasks.map((t) => t.localId)).toEqual(['fix-upload']);

    // Malformed nested repositoryIdentity (null) and malformed owner must be
    // rejected cleanly without crashing downstream row building.
    applyPairedSnapshot(MAC, {
      workspaces: [
        {
          localId: 'mac-sf',
          name: 'storefront',
          type: 'single-repo',
          repositoryIdentity: null,
        },
      ],
      worktrees: [],
    });
    applyPairedSnapshot(MAC, {
      workspaces: [
        {
          localId: 'mac-sf',
          name: 'storefront',
          type: 'single-repo',
          owner: { type: 'organization', organizationId: null, projectId: 123 },
        },
      ],
      worktrees: [],
    });

    const afterMalformed = pairedSidebarStore
      .getState()
      .computers.get(MAC)?.structure;
    expect(afterMalformed).toBe(validStructure);

    const buildRows = createPairedSidebarRowsBuilder(createProjectGrouper());
    expect(() =>
      buildRows({
        localProjects: [LOCAL_STOREFRONT],
        localFacts: null,
        accountId: 'acc-1',
        computers: pairedSidebarStore.getState().structures,
      }),
    ).not.toThrow();

    follower.dispose();
  });

  it('caps the approval journal and times out hung pending-requests reads without stacking RPCs', async () => {
    const errors: unknown[] = [];
    const fake = fakeApi(() => Promise.resolve(macSnapshot()));
    let approvalReadCalls = 0;
    let settleHungApprovalRead: (error: Error) => void = () => undefined;
    fake.api.invoke = (_deviceId, channel): Promise<unknown> => {
      if (channel === 'approval:pending-requests') {
        approvalReadCalls += 1;
        if (approvalReadCalls === 1) {
          return new Promise((_resolve, reject) => {
            settleHungApprovalRead = reject;
          });
        }
        return Promise.resolve([]);
      }
      return Promise.resolve(macSnapshot());
    };

    const follower = new PairedComputersSidebarFollower(
      fake.api,
      (err) => errors.push(err),
      { approvalJournalLimit: 3, approvalReadTimeoutMs: 40 },
    );
    follower.follow([{ deviceId: MAC, name: 'Work Mac' }]);
    await settle();

    // Flood approval pushes beyond the journal limit while the read hangs.
    for (let i = 0; i < 6; i += 1) {
      fake.update(MAC, {
        type: 'push',
        channel: 'approval:request',
        args: [
          {
            requestId: `req-${i}`,
            projectId: 'shop',
            worktreeId: 'fix-upload',
          },
        ],
      });
    }
    expect(
      pairedSidebarStore
        .getState()
        .computers.get(MAC)
        ?.toolApprovals.has(pairedTaskKey('shop', 'fix-upload')),
    ).toBe(true);

    // Past the read deadline: partial state is discarded and error reported,
    // without launching a duplicate overlapping approval RPC while the first
    // invoke is still pending in RpcPeer.
    await new Promise((resolve) => setTimeout(resolve, 90));
    await settle();

    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(approvalReadCalls).toBe(1);
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.toolApprovals.size,
    ).toBe(0);

    // Once the timed-out RPC finally settles, the single bounded resync runs.
    settleHungApprovalRead(new Error('session closed'));
    await settle();
    expect(approvalReadCalls).toBe(2);

    follower.dispose();
  });

  it('does not start the paired follower when the legacy sidebar escape hatch is active', async () => {
    const previous = window.localStorage.getItem(
      DESKTOP_SHARED_SIDEBAR_STORAGE_KEY,
    );
    window.localStorage.setItem(DESKTOP_SHARED_SIDEBAR_STORAGE_KEY, '0');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const fake = fakeApi();
    const prevApi = window.api;
    try {
      const { usePairedComputersSidebarFollower } =
        await import('../usePairedComputersSidebar');
      const { useRemoteControlStore } =
        await import('@/stores/remoteControlStore');
      const { refreshOneWindowSwitch } =
        await import('@/stores/oneWindowStore');
      const noopUnsub = (): void => undefined;
      window.api = {
        ...prevApi,
        loadPreferences: jest
          .fn()
          .mockResolvedValue({ __oneWindowEnabled: true }),
        onPreferencesSynced: jest.fn((): (() => void) => noopUnsub),
        onPreferencesChanged: jest.fn((): (() => void) => noopUnsub),
        pairedComputers: fake.api,
      };
      await refreshOneWindowSwitch();
      useRemoteControlStore.setState((state) => ({
        ...state,
        context: { mode: 'local' },
        state: {
          ...state.state,
          signedIn: true,
          hosts: [
            {
              deviceId: MAC,
              name: 'Work Mac',
              online: true,
            } as (typeof state.state.hosts)[number],
          ],
        },
      }));
      function Probe(): JSX.Element | null {
        usePairedComputersSidebarFollower();
        return null;
      }
      act(() => {
        root.render(createElement(Probe));
      });
      await settle();
      expect(fake.hold).not.toHaveBeenCalled();
    } finally {
      window.api = prevApi;
      act(() => {
        root.unmount();
      });
      container.remove();
      if (previous === null) {
        window.localStorage.removeItem(DESKTOP_SHARED_SIDEBAR_STORAGE_KEY);
      } else {
        window.localStorage.setItem(
          DESKTOP_SHARED_SIDEBAR_STORAGE_KEY,
          previous,
        );
      }
    }
  });

  it("accepts a paired snapshot containing a 'not-local' placeholder workspace", async () => {
    const fake = fakeApi(() =>
      Promise.resolve({
        workspaces: [
          {
            localId: 'cloud-only',
            name: 'Cloud project',
            type: 'single-repo',
            placeholder: { projectId: 'cloud-proj-1', state: 'not-local' },
          },
          {
            localId: 'shop',
            name: 'storefront',
            type: 'single-repo',
            owner: {
              type: 'organization',
              organizationId: ORG,
              projectId: ORG_PROJECT,
            },
          },
        ],
        worktrees: [
          {
            localId: 'fix-upload',
            workspaceLocalId: 'shop',
            branch: 'fix-upload',
          },
        ],
      }),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'Work Mac' }]);
    await settle();

    const structure = pairedSidebarStore
      .getState()
      .computers.get(MAC)?.structure;
    expect(structure?.workspaces).toHaveLength(2);
    expect(structure?.workspaces[0]?.placeholder).toEqual({
      projectId: 'cloud-proj-1',
      state: 'not-local',
    });
    expect(structure?.tasks.map((task) => task.localId)).toEqual([
      'fix-upload',
    ]);
  });

  it('refreshes snapshots immediately even while an approval pending-requests read is hung', async () => {
    let label = 'First';
    let approvalCalls = 0;
    const fake = fakeApi();
    fake.api.invoke = (_deviceId, channel): Promise<unknown> => {
      if (channel === 'approval:pending-requests') {
        approvalCalls += 1;
        return new Promise(() => undefined);
      }
      return Promise.resolve(macSnapshot({ label }));
    };

    follower = new PairedComputersSidebarFollower(fake.api, jest.fn(), {
      approvalReadTimeoutMs: 5_000,
    });
    follower.follow([{ deviceId: MAC, name: 'Work Mac' }]);
    await settle();

    expect(approvalCalls).toBe(1);
    expect(
      pairedSidebarStore
        .getState()
        .computers.get(MAC)
        ?.structure?.tasks.find((task) => task.localId === 'fix-upload')?.label,
    ).toBe('First');

    // Trigger a snapshot refresh while the first approval RPC is still hanging.
    label = 'Second';
    fake.update(MAC, {
      type: 'push',
      channel: 'desktop:session-snapshot-stale',
      args: [],
    });
    await settle();

    expect(
      pairedSidebarStore
        .getState()
        .computers.get(MAC)
        ?.structure?.tasks.find((task) => task.localId === 'fix-upload')?.label,
    ).toBe('Second');
    // Single-flight approval guard avoids starting a duplicate approval RPC.
    expect(approvalCalls).toBe(1);
  });

  it('keeps paired rows out of local branch grouping and local item-group drop targets', () => {
    const pairedId = `computer-${MAC}:remote-parent`;
    const localCaps: CanopyCapabilities = {
      ...DESKTOP,
      worktreeBranchGrouping: true,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: 'storefront',
                  name: 'storefront',
                  type: 'single-repo',
                  order: 0,
                  itemGroups: [
                    {
                      id: 'g-1',
                      name: 'Sprint',
                      color: 'categorical-1',
                      collapsed: false,
                      memberIds: ['local-child'],
                    },
                  ],
                },
              ],
              worktrees: [
                {
                  localId: 'local-parent',
                  workspaceLocalId: 'storefront',
                  branch: 'local-base',
                  order: 0,
                },
                {
                  localId: 'local-stacked',
                  workspaceLocalId: 'storefront',
                  branch: 'feature/on-local',
                  order: 1,
                },
                {
                  localId: 'local-child',
                  workspaceLocalId: 'storefront',
                  branch: 'feature/stacked',
                  order: 2,
                },
                {
                  localId: pairedId,
                  workspaceLocalId: 'storefront',
                  branch: 'shared-base',
                  order: 1_000_000_000,
                },
              ],
            }}
            capabilities={localCaps}
            capabilitiesFor={(localId): CanopyCapabilities =>
              localId === pairedId
                ? pairedSidebarRowCapabilities(localCaps)
                : localCaps
            }
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
            branchGroupingEnabled
            getBranchGrouping={(): {
              readonly groupingEnabled: boolean;
              readonly defaultBranches: ReadonlySet<string>;
              readonly baseBranchByWorktreeId: ReadonlyMap<string, string>;
            } => ({
              groupingEnabled: true,
              defaultBranches: new Set(['main']),
              baseBranchByWorktreeId: new Map([
                ['local-stacked', 'local-base'],
                ['local-child', 'shared-base'],
              ]),
            })}
          />,
        );
      });

      // Local-to-local branch grouping is active, proving the check is live.
      expect(
        container.querySelector(
          '[data-testid="worktree-branch-group-children"][data-parent-worktree-id="local-parent"]',
        ),
      ).not.toBeNull();
      // Local child must not nest under the paired row even though its base
      // branch matches the paired row's branch.
      expect(
        container.querySelector(
          `[data-testid="worktree-branch-group-children"][data-parent-worktree-id="${pairedId}"]`,
        ),
      ).toBeNull();
      // Paired row must not become a local item-group block or drop target.
      expect(
        container.querySelector(`[data-sidebar-group-block="${pairedId}"]`),
      ).toBeNull();
      const itemGroups = container.querySelector(
        '[data-testid="sidebar-code-item-groups"]',
      );
      expect(itemGroups).not.toBeNull();
      expect(
        itemGroups?.querySelector(`[data-worktree-id="${pairedId}"]`),
      ).toBeNull();
      // Paired row still renders in flow, after the local item-groups list.
      const pairedRow = container.querySelector(
        `[data-worktree-id="${pairedId}"]`,
      );
      expect(pairedRow).not.toBeNull();
      expect(
        Boolean(
          itemGroups &&
          pairedRow &&
          itemGroups.compareDocumentPosition(pairedRow) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  describe("a paired computer's unchanged rows while this computer works (CAN-8047)", () => {
    const pairedA = `computer-${MAC}:remote-a`;
    const pairedB = `computer-${MAC}:remote-b`;
    const sectionsState = (overrides: {
      readonly localLabel: string;
      readonly pairedBLabel?: string;
    }): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
      workspaces: [
        {
          localId: 'storefront',
          name: 'storefront',
          type: 'single-repo',
          order: 0,
        },
      ],
      worktrees: [
        {
          localId: 'local-task',
          workspaceLocalId: 'storefront',
          branch: 'local-task',
          label: overrides.localLabel,
          order: 0,
        },
        // Rebuilt on every render, as a snapshot refresh rebuilds them.
        {
          localId: pairedA,
          workspaceLocalId: 'storefront',
          branch: 'remote-a',
          label: 'Remote A',
          order: 1_000_000_000,
        },
        {
          localId: pairedB,
          workspaceLocalId: 'storefront',
          branch: 'remote-b',
          label: overrides.pairedBLabel ?? 'Remote B',
          order: 1_000_000_001,
        },
      ],
    });
    const renderSections = (
      root: Root,
      state: Pick<SessionViewModel, 'workspaces' | 'worktrees'>,
      onSelectWorktree: (workspaceId: string, worktreeId: string) => void,
      rendered: Map<string, number>,
    ): void => {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={state}
            capabilities={DESKTOP}
            // A new function on every render, as the desktop host passes it.
            capabilitiesFor={(localId): CanopyCapabilities =>
              localId.startsWith('computer-')
                ? pairedSidebarRowCapabilities(DESKTOP)
                : DESKTOP
            }
            selected={null}
            onSelectWorktree={onSelectWorktree}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
            useWorktreeRowOverrides={(context): undefined => {
              const id = context.worktree.localId;
              rendered.set(id, (rendered.get(id) ?? 0) + 1);
              return undefined;
            }}
          />,
        );
      });
    };

    it("re-renders this computer's changed row but not the paired rows, and a paired row that changed renders again", () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const rendered = new Map<string, number>();
      try {
        renderSections(
          root,
          sectionsState({ localLabel: 'Streaming 1' }),
          jest.fn(),
          rendered,
        );
        const first = new Map(rendered);
        expect(first.get(pairedA)).toBeGreaterThan(0);
        expect(first.get(pairedB)).toBeGreaterThan(0);

        // This computer's chat streams: its own row changes, the paired
        // computer's rows do not, and every callback is new.
        renderSections(
          root,
          sectionsState({ localLabel: 'Streaming 2' }),
          jest.fn(),
          rendered,
        );
        expect(rendered.get('local-task')).toBeGreaterThan(
          first.get('local-task') ?? 0,
        );
        expect(rendered.get(pairedA)).toBe(first.get(pairedA));
        expect(rendered.get(pairedB)).toBe(first.get(pairedB));

        // The paired computer renames one of its tasks: only that row
        // renders again, and shows the new name.
        renderSections(
          root,
          sectionsState({
            localLabel: 'Streaming 2',
            pairedBLabel: 'Remote B renamed',
          }),
          jest.fn(),
          rendered,
        );
        expect(rendered.get(pairedA)).toBe(first.get(pairedA));
        expect(rendered.get(pairedB)).toBeGreaterThan(first.get(pairedB) ?? 0);
        expect(
          container.querySelector(`[data-worktree-id="${pairedB}"]`)
            ?.textContent,
        ).toContain('Remote B renamed');
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });

    it("a reused paired row's click reaches the host's current handler", () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const rendered = new Map<string, number>();
      try {
        const firstHandler = jest.fn();
        renderSections(
          root,
          sectionsState({ localLabel: 'Streaming 1' }),
          firstHandler,
          rendered,
        );
        const pairedRenders = rendered.get(pairedA);
        const currentHandler = jest.fn();
        renderSections(
          root,
          sectionsState({ localLabel: 'Streaming 2' }),
          currentHandler,
          rendered,
        );
        // The row was reused, not rendered with the new handler.
        expect(rendered.get(pairedA)).toBe(pairedRenders);

        const row = container.querySelector(`[data-worktree-id="${pairedA}"]`);
        expect(row).toBeInstanceOf(HTMLElement);
        act(() => {
          row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(currentHandler).toHaveBeenCalledWith('storefront', pairedA);
        expect(firstHandler).not.toHaveBeenCalled();
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });
  });

  describe("a long list of a paired computer's tasks (CAN-8060)", () => {
    // A worktree row's height, which the list also estimates rows at.
    const ROW_HEIGHT = 50;
    const VIEWPORT_HEIGHT = 400;
    // A test may give its rows another height.
    let rowHeight = ROW_HEIGHT;
    const pairedId = (index: number): string =>
      `computer-${MAC}:remote-${String(index).padStart(3, '0')}`;
    const longState = (
      count: number,
      omit?: number,
    ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
      workspaces: [
        {
          localId: 'storefront',
          name: 'storefront',
          type: 'single-repo',
          order: 0,
        },
      ],
      worktrees: Array.from({ length: count }, (_, index) => ({
        localId: pairedId(index),
        workspaceLocalId: 'storefront',
        branch: `remote-${index}`,
        label: `Remote ${index + 1}`,
        order: 1_000_000_000 + index,
      })).filter((_, index) => index !== omit),
    });
    // The sidebar's scroller and its rows, sized as a layout engine would.
    let rects: jest.SpyInstance<DOMRect, []>;
    let heights: jest.SpyInstance<number, []>;
    const scrollIntoView = jest.fn<void, [ScrollIntoViewOptions?]>();
    beforeEach(() => {
      rects = jest
        .spyOn(Element.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: Element): DOMRect {
          if (this instanceof HTMLElement && this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          if (
            this instanceof HTMLElement &&
            this.dataset['index'] !== undefined
          )
            return new DOMRect(0, 0, 300, rowHeight);
          return new DOMRect(0, 0, 0, 0);
        });
      heights = jest
        .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
        .mockImplementation(function (this: HTMLElement): number {
          if (this.dataset['testScroller']) return VIEWPORT_HEIGHT;
          return this.dataset['index'] === undefined ? 0 : rowHeight;
        });
      scrollIntoView.mockClear();
      Element.prototype.scrollIntoView = scrollIntoView;
      // jsdom elements cannot scroll; a scroller keeps the offset it is given.
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        value(this: HTMLElement, options?: ScrollToOptions): void {
          if (options?.top !== undefined) this.scrollTop = options.top;
        },
      });
    });
    afterEach(() => {
      rowHeight = ROW_HEIGHT;
      rects.mockRestore();
      heights.mockRestore();
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    });
    type MountProps = Partial<
      Pick<
        Parameters<typeof WorkspacesSidebarSections>[0],
        | 'selected'
        | 'pendingRevealTarget'
        | 'renderWorktreeStatus'
        | 'renderWorktreeDragHandle'
        | 'itemGroupCommandsFor'
        | 'branchGroupingEnabled'
        | 'getBranchGrouping'
        | 'capabilities'
        | 'worktreeMultiSelect'
      >
    >;
    const mount = (
      count: number,
      props: MountProps = {},
      stateFor: (
        rowCount: number,
        omit?: number,
      ) => Pick<SessionViewModel, 'workspaces' | 'worktrees'> = longState,
    ): {
      container: HTMLDivElement;
      rerender: (nextCount: number, omit?: number) => void;
      unmount: () => void;
    } => {
      const container = document.createElement('div');
      container.dataset['testScroller'] = 'true';
      container.style.overflowY = 'auto';
      document.body.appendChild(container);
      const root = createRoot(container);
      const render = (rowCount: number, omit?: number): void => {
        root.render(
          <WorkspacesSidebarSections
            state={stateFor(rowCount, omit)}
            capabilities={props.capabilities ?? DESKTOP}
            capabilitiesFor={(localId): CanopyCapabilities =>
              localId.startsWith('computer-')
                ? pairedSidebarRowCapabilities(DESKTOP)
                : (props.capabilities ?? DESKTOP)
            }
            selected={props.selected ?? null}
            pendingRevealTarget={props.pendingRevealTarget ?? null}
            renderWorktreeStatus={props.renderWorktreeStatus}
            renderWorktreeDragHandle={props.renderWorktreeDragHandle}
            itemGroupCommandsFor={props.itemGroupCommandsFor}
            branchGroupingEnabled={props.branchGroupingEnabled}
            getBranchGrouping={props.getBranchGrouping}
            worktreeMultiSelect={props.worktreeMultiSelect}
            onSelectWorktree={jest.fn()}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      };
      act(() => {
        render(count);
      });
      return {
        container,
        rerender: (nextCount: number, omit?: number): void => {
          act(() => {
            render(nextCount, omit);
          });
        },
        unmount: (): void => {
          act(() => {
            root.unmount();
          });
          container.remove();
        },
      };
    };
    const renderedRows = (container: HTMLElement): string[] =>
      [...container.querySelectorAll('[data-worktree-id^="computer-"]')].map(
        (row) => row.getAttribute('data-worktree-id') ?? '',
      );
    const frameOf = (container: HTMLElement, id: string): Element | null =>
      container
        .querySelector(`[data-worktree-id="${id}"]`)
        ?.closest('[data-sidebar-row-frame]') ?? null;
    // Moves focus to the next tabbable element in document order, as Tab does.
    const pressTab = (container: HTMLElement): void => {
      const tabbable = [
        ...container.querySelectorAll<HTMLElement>(
          'a[href], button, input, select, textarea, [tabindex]',
        ),
      ].filter(
        (element) =>
          element.tabIndex >= 0 &&
          !element.hasAttribute('disabled') &&
          element.closest('[inert], [hidden]') === null,
      );
      const active = document.activeElement;
      const next =
        tabbable[
          active instanceof HTMLElement ? tabbable.indexOf(active) + 1 : 0
        ];
      if (next === undefined) throw new Error('nothing left to Tab to');
      act(() => {
        next.focus();
      });
    };

    it('renders every row of a list of up to 30, each with its place in the list', () => {
      const { container, unmount } = mount(30);
      try {
        expect(renderedRows(container)).toHaveLength(30);
        expect(
          frameOf(container, pairedId(0))?.getAttribute('aria-setsize'),
        ).toBe('30');
      } finally {
        unmount();
      }
    });

    it('renders only the rows near the viewport of a longer list, plus its first and last, and gives each its place in the whole list', () => {
      const { container, unmount } = mount(120);
      try {
        const rows = renderedRows(container);
        expect(rows.length).toBeGreaterThan(VIEWPORT_HEIGHT / ROW_HEIGHT);
        expect(rows.length).toBeLessThan(40);
        expect(rows).toContain(pairedId(0));
        expect(rows).toContain(pairedId(119));
        expect(rows).not.toContain(pairedId(60));
        const first = frameOf(container, pairedId(0));
        expect(first?.getAttribute('aria-setsize')).toBe('120');
        expect(first?.getAttribute('aria-posinset')).toBe('1');
        expect(
          frameOf(container, pairedId(119))?.getAttribute('aria-posinset'),
        ).toBe('120');
      } finally {
        unmount();
      }
    });

    it('Tab walks from the first paired row past the window, one row after another, without scrolling by hand', () => {
      const { container, unmount } = mount(120);
      try {
        const scroller = container;
        expect(renderedRows(container)).not.toContain(pairedId(40));
        const firstFrame = frameOf(container, pairedId(0));
        if (!(firstFrame instanceof HTMLElement))
          throw new Error('no first paired row');
        act(() => {
          firstFrame.focus();
        });
        const visited: number[] = [];
        for (let press = 0; press < 400 && visited.at(-1) !== 41; press += 1) {
          pressTab(container);
          const frame = document.activeElement?.closest(
            '[data-sidebar-row-frame]',
          );
          const position = Number(frame?.getAttribute('aria-posinset'));
          if (Number.isInteger(position) && position !== visited.at(-1))
            visited.push(position);
        }
        // Rows 2 to 41: every row in turn, well past the 31st.
        expect(visited).toEqual(
          Array.from({ length: 40 }, (_, index) => index + 2),
        );
        expect(scroller.scrollTop).toBe(0);
      } finally {
        unmount();
      }
    });

    it('keeps focus on the same row, never remounted, when the list grows past 30 rows and shrinks back', async () => {
      // Rows tall enough that 31 of them reach past the window.
      rowHeight = 60;
      const { container, rerender, unmount } = mount(30);
      try {
        const focusedId = (): string | null =>
          document.activeElement
            ?.closest('[data-sidebar-row-frame]')
            ?.querySelector('[data-worktree-id]')
            ?.getAttribute('data-worktree-id') ?? null;
        const frame = frameOf(container, pairedId(5));
        if (!(frame instanceof HTMLElement))
          throw new Error('no sixth paired row');
        act(() => {
          frame.focus();
        });
        expect(focusedId()).toBe(pairedId(5));

        rerender(31);
        // Windowing started: a row far below the viewport went.
        expect(renderedRows(container)).not.toContain(pairedId(26));
        await act(() => Promise.resolve());
        expect(
          frameOf(container, pairedId(5))?.getAttribute('aria-setsize'),
        ).toBe('31');
        expect(focusedId()).toBe(pairedId(5));
        expect(document.activeElement).toBe(frame);

        rerender(30);
        await act(() => Promise.resolve());
        expect(
          frameOf(container, pairedId(5))?.getAttribute('aria-setsize'),
        ).toBe('30');
        expect(focusedId()).toBe(pairedId(5));
        expect(document.activeElement).toBe(frame);
      } finally {
        unmount();
      }
    });

    it("windows a paired computer's grouped rows by row, as this computer's are, keeping its pin first and a collapsed group shut, and rendering only a long group's rows near the viewport (CAN-8093, CAN-8136)", () => {
      const groupId = (name: string): string => `computer-${MAC}:${name}`;
      const state: Pick<SessionViewModel, 'workspaces' | 'worktrees'> = {
        workspaces: [
          {
            localId: 'storefront',
            name: 'storefront',
            type: 'single-repo',
            order: 0,
            itemGroups: [
              {
                id: groupId('grp-shut'),
                name: 'Shut',
                color: 'categorical-3',
                collapsed: true,
                memberIds: Array.from({ length: 5 }, (_, index) =>
                  pairedId(index),
                ),
              },
              {
                id: groupId('grp-long'),
                name: 'Long',
                color: 'categorical-2',
                collapsed: false,
                // Past the 30-row threshold on its own.
                memberIds: Array.from({ length: 40 }, (_, index) =>
                  pairedId(index + 5),
                ),
              },
            ],
          },
        ],
        worktrees: Array.from({ length: 200 }, (_, index) => ({
          localId: pairedId(index),
          workspaceLocalId: 'storefront',
          branch: `remote-${index}`,
          label: `Remote ${index + 1}`,
          order: 1_000_000_000 + index,
          ...(index === 199 ? { pinned: true } : {}),
        })),
      };
      const container = document.createElement('div');
      container.dataset['testScroller'] = 'true';
      container.style.overflowY = 'auto';
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() => {
          root.render(
            <WorkspacesSidebarSections
              state={state}
              capabilities={DESKTOP}
              capabilitiesFor={(localId): CanopyCapabilities =>
                localId.startsWith('computer-')
                  ? pairedSidebarRowCapabilities(DESKTOP)
                  : DESKTOP
              }
              selected={null}
              onSelectWorktree={jest.fn()}
              onCreateWorktree={(): Promise<undefined> =>
                Promise.resolve(undefined)
              }
            />,
          );
        });
        const rendered = renderedRows(container);
        // Only the rows near the viewport render, inside a group too
        // (CAN-8136).
        expect(rendered.length).toBeGreaterThan(5);
        expect(rendered.length).toBeLessThan(40);
        // A row far below the viewport does not.
        expect(rendered).not.toContain(pairedId(150));
        // That computer's pin leads its rows.
        expect(rendered[0]).toBe(pairedId(199));
        // The collapsed group stays shut; the long group renders its rows
        // near the viewport, and not its last, far below it.
        expect(
          container.querySelector(
            `[data-testid="sidebar-item-group-${groupId('grp-shut')}"]`,
          ),
        ).not.toBeNull();
        expect(rendered).not.toContain(pairedId(0));
        for (let index = 5; index < 10; index += 1)
          expect(rendered).toContain(pairedId(index));
        expect(rendered).not.toContain(pairedId(44));
        // Opening the shut group here renders its rows.
        act(() => {
          container
            .querySelector<HTMLElement>(
              `[data-testid="sidebar-item-group-${groupId('grp-shut')}"] [data-testid="sidebar-item-group-toggle"]`,
            )
            ?.click();
        });
        expect(renderedRows(container)).toContain(pairedId(0));
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });

    it("windows a paired computer's list of 40 collapsed groups by their headers, so an off-window group's header and its members' status reads don't mount (CAN-8136)", () => {
      const groupId = (index: number): string =>
        `computer-${MAC}:grp-${String(index)}`;
      const state: Pick<SessionViewModel, 'workspaces' | 'worktrees'> = {
        workspaces: [
          {
            localId: 'storefront',
            name: 'storefront',
            type: 'single-repo',
            order: 0,
            itemGroups: Array.from({ length: 40 }, (_, group) => ({
              id: groupId(group),
              name: `Group ${String(group + 1)}`,
              color: 'categorical-2',
              collapsed: true,
              memberIds: Array.from({ length: 5 }, (_, index) =>
                pairedId(group * 5 + index),
              ),
            })),
          },
        ],
        worktrees: Array.from({ length: 200 }, (_, index) => ({
          localId: pairedId(index),
          workspaceLocalId: 'storefront',
          branch: `remote-${index}`,
          label: `Remote ${index + 1}`,
          order: 1_000_000_000 + index,
        })),
      };
      // Each collapsed group reads its members' status through the row
      // overrides, as their rows would.
      const read = new Set<string>();
      const container = document.createElement('div');
      container.dataset['testScroller'] = 'true';
      container.style.overflowY = 'auto';
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() => {
          root.render(
            <WorkspacesSidebarSections
              state={state}
              capabilities={DESKTOP}
              capabilitiesFor={(localId): CanopyCapabilities =>
                localId.startsWith('computer-')
                  ? pairedSidebarRowCapabilities(DESKTOP)
                  : DESKTOP
              }
              selected={null}
              onSelectWorktree={jest.fn()}
              onCreateWorktree={(): Promise<undefined> =>
                Promise.resolve(undefined)
              }
              useWorktreeRowOverrides={(context): undefined => {
                read.add(context.worktree.localId);
                return undefined;
              }}
            />,
          );
        });
        const headers = container.querySelectorAll(
          '[data-sidebar-item-group-header]',
        );
        // No group has a row showing, but 40 headers pass the 30-row
        // threshold: only those near the viewport mount, and the last.
        expect(headers.length).toBeGreaterThan(5);
        expect(headers.length).toBeLessThan(40);
        expect(
          container.querySelector(
            `[data-testid="sidebar-item-group-${groupId(0)}"]`,
          ),
        ).not.toBeNull();
        expect(
          container.querySelector(
            `[data-testid="sidebar-item-group-${groupId(25)}"]`,
          ),
        ).toBeNull();
        expect(renderedRows(container)).toEqual([]);
        // A group that doesn't mount reads none of its members' status.
        expect(read.has(pairedId(0))).toBe(true);
        expect(read.has(pairedId(25 * 5))).toBe(false);
        expect(read.size).toBeLessThan(200);
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });

    it('places a windowed row by its top offset, which layout measurements of the selected row read', () => {
      const { container, unmount } = mount(120, {
        selected: {
          kind: 'worktree',
          workspaceLocalId: 'storefront',
          worktreeLocalId: pairedId(80),
        },
      });
      try {
        const place = frameOf(container, pairedId(80))?.parentElement;
        expect(place?.dataset['index']).toBe('80');
        // offsetTop ignores a transform; the rail's pin measures offsetTop.
        expect(place?.style.transform).toBe('');
        expect(place?.style.top).toBe(`${80 * (ROW_HEIGHT + 1)}px`);
      } finally {
        unmount();
      }
    });

    it('keeps the selected row rendered wherever the list is scrolled, and reveals a row waiting to be revealed', async () => {
      const { container, unmount } = mount(120, {
        selected: {
          kind: 'worktree',
          workspaceLocalId: 'storefront',
          worktreeLocalId: pairedId(80),
        },
        pendingRevealTarget: {
          workspaceLocalId: 'storefront',
          worktreeLocalId: pairedId(95),
        },
      });
      try {
        expect(renderedRows(container)).toContain(pairedId(95));
        const revealed = container.querySelector(
          `[data-worktree-id="${pairedId(95)}"]`,
        );
        expect(scrollIntoView).toHaveBeenCalled();
        expect(scrollIntoView.mock.contexts).toContain(revealed);
        // While the row is revealed every row renders; once it holds still
        // the list windows again, keeping the selected row.
        for (let frame = 0; frame < 6; frame += 1)
          await act(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => {
                  resolve();
                });
              }),
          );
        const rows = renderedRows(container);
        expect(rows).toContain(pairedId(80));
        expect(rows).not.toContain(pairedId(60));
      } finally {
        unmount();
      }
    });

    it("keeps a grouped paired list's selected row rendered and reveals a row waiting to be revealed, as this computer's grouped list does (CAN-8093)", async () => {
      // That computer's tasks in groups of ten.
      const groupedState = (
        count: number,
      ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => {
        const state = longState(count);
        return {
          ...state,
          workspaces: state.workspaces.map((workspace) => ({
            ...workspace,
            itemGroups: Array.from(
              { length: Math.ceil(count / 10) },
              (_, group) => ({
                id: `computer-${MAC}:grp-${group}`,
                name: `Group ${group + 1}`,
                color: 'categorical-2',
                collapsed: false,
                memberIds: Array.from({ length: 10 }, (_, member) =>
                  pairedId(group * 10 + member),
                ).filter((_, member) => group * 10 + member < count),
              }),
            ),
          })),
        };
      };
      // A group's block is as tall as its rows.
      const heightOf = (element: HTMLElement): number => {
        if (element.dataset['testScroller']) return VIEWPORT_HEIGHT;
        if (element.dataset['index'] === undefined) return 0;
        const rows = element.querySelectorAll(
          `[data-worktree-id^="computer-${MAC}:"]`,
        ).length;
        return rowHeight * Math.max(1, rows);
      };
      rects.mockImplementation(function (this: Element): DOMRect {
        return this instanceof HTMLElement
          ? new DOMRect(0, 0, 300, heightOf(this))
          : new DOMRect(0, 0, 0, 0);
      });
      heights.mockImplementation(function (this: HTMLElement): number {
        return heightOf(this);
      });
      let reveal: MountProps['pendingRevealTarget'] = {
        workspaceLocalId: 'storefront',
        worktreeLocalId: pairedId(95),
      };
      const { container, rerender, unmount } = mount(
        120,
        {
          selected: {
            kind: 'worktree',
            workspaceLocalId: 'storefront',
            worktreeLocalId: pairedId(80),
          },
          get pendingRevealTarget(): MountProps['pendingRevealTarget'] {
            return reveal;
          },
        },
        groupedState,
      );
      try {
        // Every row renders while the row is revealed, and it is scrolled to.
        expect(renderedRows(container)).toHaveLength(120);
        const revealed = container.querySelector(
          `[data-worktree-id="${pairedId(95)}"]`,
        );
        expect(scrollIntoView).toHaveBeenCalled();
        expect(scrollIntoView.mock.contexts).toContain(revealed);
        // The host clears the request once the row mounts, as desktop does;
        // once the row holds still the list windows again, keeping the
        // selected row's block.
        reveal = null;
        rerender(120);
        for (let frame = 0; frame < 6; frame += 1)
          await act(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => {
                  resolve();
                });
              }),
          );
        const rows = renderedRows(container);
        expect(rows).toContain(pairedId(80));
        expect(rows).not.toContain(pairedId(60));
      } finally {
        unmount();
      }
    });

    describe("a long list of this computer's own tasks, through item groups (CAN-8077)", () => {
      const localId = (index: number): string =>
        `local-${String(index).padStart(3, '0')}`;
      const localState =
        (
          options: {
            readonly groupSize?: number;
            readonly groupStart?: number;
            readonly groupCollapsed?: boolean;
          } = {},
        ) =>
        (
          count: number,
          omit?: number,
        ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
          workspaces: [
            {
              localId: 'storefront',
              name: 'storefront',
              type: 'single-repo',
              order: 0,
              itemGroups: [
                {
                  id: 'g-1',
                  name: 'Sprint',
                  color: 'categorical-1',
                  collapsed: options.groupCollapsed ?? false,
                  memberIds: Array.from(
                    { length: options.groupSize ?? 1 },
                    (_, index) => localId((options.groupStart ?? 0) + index),
                  ),
                },
              ],
            },
          ],
          worktrees: Array.from({ length: count }, (_, index) => ({
            localId: localId(index),
            workspaceLocalId: 'storefront',
            branch: `local-${index}`,
            label: `Local ${index + 1}`,
            order: index,
          })).filter((_, index) => index !== omit),
        });
      const localRows = (root: ParentNode): string[] =>
        [...root.querySelectorAll('[data-worktree-id^="local-"]')].map(
          (row) => row.getAttribute('data-worktree-id') ?? '',
        );
      const commands = (): CodeSidebarItemGroupCommands => ({
        create: jest.fn(),
        update: jest.fn(),
        ungroup: jest.fn(),
        moveItem: jest.fn(),
        moveGroup: jest.fn(),
      });

      it('windows a read-only list of 40 blocks, with drag off, as it windows one that drags', () => {
        // No commands: the list cannot drag, as a paired computer's groups.
        const { container, unmount } = mount(40, {}, localState());
        try {
          expect(
            container.querySelector(
              '[data-testid="sidebar-item-group-drop-zone"]',
            ),
          ).toBeNull();
          const rows = localRows(container);
          expect(rows.length).toBeLessThan(40);
          expect(rows).toContain(localId(1));
          expect(rows).toContain(localId(39));
          expect(
            frameOf(container, localId(39))?.getAttribute('aria-setsize'),
          ).toBe('40');
        } finally {
          unmount();
        }
      });

      it('renders every row of a list of up to 30 rows and group headers, and only the rows near the viewport of a longer one', () => {
        // 28 ungrouped rows, each a block, and the group: its header counts
        // as a row toward the 30 (CAN-8136).
        const short = mount(29, {}, localState());
        try {
          expect(localRows(short.container)).toHaveLength(29);
          expect(
            frameOf(short.container, localId(5))?.getAttribute('aria-setsize'),
          ).toBe('29');
        } finally {
          short.unmount();
        }
        const long = mount(120, {}, localState());
        try {
          const rows = localRows(long.container);
          expect(rows.length).toBeLessThan(60);
          expect(rows).toContain(localId(1));
          expect(rows).toContain(localId(119));
          expect(rows).not.toContain(localId(60));
          // Each row's place counts every row, the group's as well.
          expect(
            frameOf(long.container, localId(1))?.getAttribute('aria-setsize'),
          ).toBe('120');
          expect(
            frameOf(long.container, localId(1))?.getAttribute('aria-posinset'),
          ).toBe('2');
        } finally {
          long.unmount();
        }
      });

      it('renders only the rows of an expanded 40-row group near the viewport, under its header, and a collapsed group shows only its selected row (CAN-8136)', () => {
        const open = mount(100, {}, localState({ groupSize: 40 }));
        try {
          const group = open.container.querySelector<HTMLElement>(
            '[data-sidebar-group-block="g-1"]',
          );
          if (group === null) throw new Error('no group');
          // The group's own rows are windowed too: its first rows, not
          // those far below the viewport.
          const rows = localRows(group);
          expect(rows.slice(0, 5)).toEqual(
            Array.from({ length: 5 }, (_, index) => localId(index)),
          );
          expect(rows.length).toBeLessThan(40);
          expect(rows).not.toContain(localId(39));
          expect(localRows(open.container).length).toBeLessThan(100);
          expect(
            group.querySelector('[data-sidebar-item-group-header]'),
          ).not.toBeNull();
          expect(
            frameOf(group, localId(4))?.getAttribute('aria-posinset'),
          ).toBe('5');
          expect(frameOf(group, localId(4))?.getAttribute('aria-setsize')).toBe(
            '100',
          );
        } finally {
          open.unmount();
        }
        const collapsed = mount(
          80,
          {
            selected: {
              kind: 'worktree',
              workspaceLocalId: 'storefront',
              worktreeLocalId: localId(20),
            },
          },
          localState({ groupSize: 50, groupCollapsed: true }),
        );
        try {
          const group = collapsed.container.querySelector(
            '[data-sidebar-group-block="g-1"]',
          );
          if (group === null) throw new Error('no group');
          expect(localRows(group)).toEqual([localId(20)]);
        } finally {
          collapsed.unmount();
        }
      });

      it('windows a list of 20 expanded groups of 10 rows by its rows, not its blocks', () => {
        const stateFor = (
          count: number,
        ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
          workspaces: [
            {
              localId: 'storefront',
              name: 'storefront',
              type: 'single-repo',
              order: 0,
              itemGroups: Array.from({ length: count / 10 }, (_, group) => ({
                id: `g-${String(group)}`,
                name: `Group ${String(group + 1)}`,
                color: 'categorical-1',
                collapsed: false,
                memberIds: Array.from({ length: 10 }, (_, index) =>
                  localId(group * 10 + index),
                ),
              })),
            },
          ],
          worktrees: Array.from({ length: count }, (_, index) => ({
            localId: localId(index),
            workspaceLocalId: 'storefront',
            branch: `local-${index}`,
            label: `Local ${index + 1}`,
            order: index,
          })),
        });
        // A group's block is as tall as its rows.
        const heightOf = (element: HTMLElement): number => {
          if (element.dataset['testScroller']) return 400;
          if (element.dataset['index'] === undefined) return 0;
          const rows = element.querySelectorAll(
            '[data-worktree-id^="local-"]',
          ).length;
          return rowHeight * Math.max(1, rows);
        };
        rects.mockImplementation(function (this: Element): DOMRect {
          return this instanceof HTMLElement
            ? new DOMRect(0, 0, 300, heightOf(this))
            : new DOMRect(0, 0, 0, 0);
        });
        heights.mockImplementation(function (this: HTMLElement): number {
          return heightOf(this);
        });
        // 20 blocks, 200 rows.
        const { container, unmount } = mount(200, {}, stateFor);
        try {
          expect(localRows(container).length).toBeLessThan(200);
          expect(
            container.querySelector('[data-sidebar-group-block="g-10"]'),
          ).toBeNull();
          expect(
            frameOf(container, localId(0))?.getAttribute('aria-setsize'),
          ).toBe('200');
        } finally {
          unmount();
        }
      });

      it("doesn't rebuild the sticky rail when a windowed row or group block mounts or unmounts, but does for a rail node or the selected mark (CAN-8126, CAN-8391)", async () => {
        const layouts = jest.fn();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        try {
          act(() => {
            root.render(
              <SidebarScrollArea onViewportLayout={layouts}>
                <div data-sidebar-item-group-id="g-1">
                  <div data-test-rows="" />
                </div>
                <div data-test-blocks="" />
              </SidebarScrollArea>,
            );
          });
          await frames(4);
          const rows = container.querySelector('[data-test-rows]');
          if (rows === null) throw new Error('no rows');
          const windowedRow = (index: number, inner = ''): HTMLElement => {
            const row = document.createElement('div');
            row.dataset['index'] = String(index);
            row.innerHTML = `<span>Row ${String(index)}</span>${inner}`;
            return row;
          };
          const settledLayouts = async (
            change: () => void,
          ): Promise<number> => {
            layouts.mockClear();
            act(change);
            await frames(4);
            return layouts.mock.calls.length;
          };
          // A windowed list placing rows as it scrolls: nothing else moves.
          const mounted = windowedRow(5);
          expect(await settledLayouts(() => rows.appendChild(mounted))).toBe(0);
          expect(await settledLayouts(() => mounted.remove())).toBe(0);
          // A grouped list placing a whole group as it scrolls: its header is
          // a rail node, but the rail reads only the selected row's group.
          const blocks = container.querySelector('[data-test-blocks]');
          if (blocks === null) throw new Error('no blocks');
          const groupBlock = (index: number, inner = ''): HTMLElement => {
            const block = document.createElement('div');
            block.dataset['headIndex'] = String(index);
            block.innerHTML = `<div data-sidebar-item-group-id="g-${String(index)}"><div data-sidebar-item-group-header="">Group ${String(index)}</div>${inner}</div>`;
            return block;
          };
          const placedBlock = groupBlock(20);
          expect(
            await settledLayouts(() => blocks.appendChild(placedBlock)),
          ).toBe(0);
          expect(await settledLayouts(() => placedBlock.remove())).toBe(0);
          // A block holding the selected row arriving re-anchors its copy.
          const selectedGroupBlock = (): HTMLElement => {
            const block = groupBlock(
              30,
              '<div data-index="31"><span data-sidebar-selected-item=""></span></div>',
            );
            block.style.top = '300px';
            return block;
          };
          const selectedBlock = selectedGroupBlock();
          expect(
            await settledLayouts(() => blocks.appendChild(selectedBlock)),
          ).toBeGreaterThan(0);
          // So does a new block replacing it at the same place: the selected
          // row hasn't moved, but the rail's copy is anchored to the old one.
          const replacedBlock = selectedGroupBlock();
          expect(
            await settledLayouts(() =>
              selectedBlock.replaceWith(replacedBlock),
            ),
          ).toBeGreaterThan(0);
          expect(
            await settledLayouts(() => replacedBlock.remove()),
          ).toBeGreaterThan(0);
          // The selected row arriving re-anchors its pinned copy.
          expect(
            await settledLayouts(() =>
              rows.appendChild(
                windowedRow(6, '<span data-sidebar-selected-item=""></span>'),
              ),
            ),
          ).toBeGreaterThan(0);
          // A row moving in front of the selected one moves it: its place
          // changes with no rail node arriving.
          const selectedRow =
            rows.querySelector<HTMLElement>('[data-index="6"]');
          if (selectedRow === null) throw new Error('no selected row');
          selectedRow.style.top = '50px';
          expect(
            await settledLayouts(() => {
              selectedRow.style.top = '100px';
              rows.insertBefore(windowedRow(8), selectedRow);
            }),
          ).toBeGreaterThan(0);
          // Another row mounting that leaves the selected row in place doesn't.
          expect(
            await settledLayouts(() => rows.appendChild(windowedRow(9))),
          ).toBe(0);
          // The selection moving to a row elsewhere rebuilds it, and a row
          // moving the newly selected row back to where the old one was
          // rebuilds it again.
          const ninth = rows.querySelector<HTMLElement>('[data-index="9"]');
          const oldMark = selectedRow.querySelector(
            '[data-sidebar-selected-item]',
          );
          if (ninth === null || oldMark === null) throw new Error('no rows');
          ninth.style.top = '200px';
          const newMark = document.createElement('span');
          ninth.appendChild(newMark);
          await frames(4);
          expect(
            await settledLayouts(() => {
              oldMark.removeAttribute('data-sidebar-selected-item');
              newMark.setAttribute('data-sidebar-selected-item', '');
            }),
          ).toBeGreaterThan(0);
          expect(
            await settledLayouts(() => {
              ninth.style.top = '100px';
              rows.insertBefore(windowedRow(10), ninth);
            }),
          ).toBeGreaterThan(0);
          // A rail node arriving inside the group, and a row that isn't a
          // windowed one, still rebuild the rail.
          expect(
            await settledLayouts(() =>
              rows.appendChild(
                windowedRow(7, '<div data-sidebar-item-group-header=""></div>'),
              ),
            ),
          ).toBeGreaterThan(0);
          expect(
            await settledLayouts(() =>
              rows.appendChild(document.createElement('div')),
            ),
          ).toBeGreaterThan(0);
        } finally {
          act(() => {
            root.unmount();
          });
          container.remove();
        }
      });

      it('keeps a group collapsing from its stuck header rendered for the commit that scrolls the header back to where it was clicked (CAN-8136)', async () => {
        const scrolled = (): number =>
          document.querySelector<HTMLElement>('[data-test-scroller]')
            ?.scrollTop ?? 0;
        // The header sticks to the viewport's top while its group's rows
        // show, and sits at its group's place in the list once the group
        // collapses: its block's offset, less the scroll.
        rects.mockImplementation(function (this: Element): DOMRect {
          if (!(this instanceof HTMLElement)) return new DOMRect(0, 0, 0, 0);
          if (this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          const group = this.closest('[data-sidebar-item-group-id]');
          const stuck =
            this.hasAttribute('data-sidebar-item-group-header') &&
            group?.querySelector('[data-worktree-id]') != null;
          const blockTop =
            Number.parseFloat(
              this.closest<HTMLElement>('[data-head-index]')?.style.top ?? '',
            ) || 0;
          return new DOMRect(
            0,
            stuck ? 0 : blockTop - scrolled(),
            300,
            this.dataset['index'] === undefined ? 0 : rowHeight,
          );
        });
        const { container, unmount } = mount(
          80,
          {},
          // Twenty rows of their own, then the group, so its header isn't the
          // list's first.
          localState({ groupSize: 40, groupStart: 20 }),
        );
        try {
          await act(async () => {
            container.scrollTop = 45 * (ROW_HEIGHT + 1);
            container.dispatchEvent(new Event('scroll'));
            await new Promise((resolve) => setTimeout(resolve, 250));
          });
          const toggle = container.querySelector<HTMLElement>(
            '[data-sidebar-group-block="g-1"] [data-testid="sidebar-item-group-toggle"]',
          );
          if (toggle === null) throw new Error('no stuck header');
          const before = container.scrollTop;
          act(() => {
            toggle.click();
          });
          // The collapsed group's header was scrolled back to the viewport's
          // top, where it was clicked: the group rendered through the commit
          // that collapsed it. Not the list's top, twenty rows above.
          const groupTop = Number.parseFloat(
            container
              .querySelector('[data-sidebar-group-block="g-1"]')
              ?.closest<HTMLElement>('[data-head-index]')?.style.top ?? '',
          );
          expect(groupTop).toBeGreaterThan(20 * ROW_HEIGHT);
          expect(container.scrollTop).toBeLessThan(before);
          expect(container.scrollTop).toBe(groupTop);
        } finally {
          unmount();
        }
      });

      it('renders the rows near the viewport inside a tall group, under its header, wherever the viewport is in it (CAN-8136)', async () => {
        // What the scroller holds moves up as it scrolls.
        rects.mockImplementation(function (this: Element): DOMRect {
          if (!(this instanceof HTMLElement)) return new DOMRect(0, 0, 0, 0);
          if (this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          return new DOMRect(
            0,
            -(
              document.querySelector<HTMLElement>('[data-test-scroller]')
                ?.scrollTop ?? 0
            ),
            300,
            this.dataset['index'] === undefined ? 0 : rowHeight,
          );
        });
        // A 40-row group first, then 40 rows on their own.
        const { container, unmount } = mount(
          80,
          {},
          localState({ groupSize: 40 }),
        );
        try {
          // Twenty rows into the group.
          await act(async () => {
            container.scrollTop = 20 * (ROW_HEIGHT + 1);
            container.dispatchEvent(new Event('scroll'));
            await new Promise((resolve) => setTimeout(resolve, 250));
          });
          const rows = localRows(container);
          expect(rows).toContain(localId(20));
          expect(rows).toContain(localId(27));
          // Not the group's first rows, far above the viewport, nor the rows
          // after the group.
          expect(rows).not.toContain(localId(3));
          expect(rows).not.toContain(localId(40));
          // The group's header renders with its rows.
          expect(
            container.querySelector(
              '[data-sidebar-group-block="g-1"] [data-sidebar-item-group-header]',
            ),
          ).not.toBeNull();
        } finally {
          unmount();
        }
      });

      it('keeps the row at the top of the viewport in place when a shorter row above it is measured', async () => {
        // Every row is one row's height but row 60, half that, above the
        // viewport once it is scrolled; the rows above it are never
        // measured.
        const short = localId(60);
        const heightOf = (element: HTMLElement): number => {
          if (element.dataset['testScroller']) return VIEWPORT_HEIGHT;
          if (element.dataset['index'] === undefined) return 0;
          return element.querySelector(`[data-worktree-id="${short}"]`) === null
            ? rowHeight
            : rowHeight / 2;
        };
        // What the scroller holds moves up as it scrolls.
        const scrolled = (): number =>
          document.querySelector<HTMLElement>('[data-test-scroller]')
            ?.scrollTop ?? 0;
        rects.mockImplementation(function (this: Element): DOMRect {
          if (!(this instanceof HTMLElement)) return new DOMRect(0, 0, 0, 0);
          return this.dataset['testScroller']
            ? new DOMRect(0, 0, 300, VIEWPORT_HEIGHT)
            : new DOMRect(0, -scrolled(), 300, heightOf(this));
        });
        heights.mockImplementation(function (this: HTMLElement): number {
          return heightOf(this);
        });
        // A browser reports each observed row's size a frame later, which
        // is how a row mounted while scrolling is measured.
        const original = window.ResizeObserver;
        window.ResizeObserver = class {
          readonly #callback: ResizeObserverCallback;
          constructor(callback: ResizeObserverCallback) {
            this.#callback = callback;
          }
          observe(target: Element): void {
            requestAnimationFrame(() => {
              if (!(target instanceof HTMLElement) || !target.isConnected)
                return;
              const size = { blockSize: heightOf(target), inlineSize: 300 };
              const entry: ResizeObserverEntry = {
                target,
                contentRect: new DOMRect(0, 0, 300, size.blockSize),
                borderBoxSize: [size],
                contentBoxSize: [size],
                devicePixelContentBoxSize: [size],
              };
              this.#callback([entry], this);
            });
          }
          unobserve(): void {}
          disconnect(): void {}
        };
        const { container, unmount } = mount(120, {}, localState());
        // As a browser does, a scroll by script is followed by its event.
        Object.defineProperty(container, 'scrollTo', {
          configurable: true,
          value(options?: ScrollToOptions): void {
            if (options?.top !== undefined) container.scrollTop = options.top;
            setTimeout(() => {
              container.dispatchEvent(new Event('scroll'));
            }, 0);
          },
        });
        // A row's place in the list: its block's, plus its own in the block.
        const topOf = (id: string): number => {
          const row = container.querySelector(`[data-worktree-id="${id}"]`);
          const place = (selector: string): number =>
            Number.parseFloat(
              row?.closest<HTMLElement>(selector)?.style.top ?? 'NaN',
            );
          return place('[data-head-index]') + place('[data-index]');
        };
        const scrollTo = async (top: number): Promise<void> => {
          await act(async () => {
            container.scrollTop = top;
            container.dispatchEvent(new Event('scroll'));
            await new Promise((resolve) => setTimeout(resolve, 250));
          });
        };
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        const rowSixtyOneOnTop = (): void => {
          expect(localRows(container)).toContain(localId(61));
          expect(topOf(localId(61))).toBeLessThan(estimatedTop(61));
          expect(container.scrollTop).toBeGreaterThanOrEqual(
            topOf(localId(61)),
          );
          expect(container.scrollTop).toBeLessThan(
            topOf(localId(61)) + ROW_HEIGHT,
          );
        };
        // Where the estimate places a row: rows 1 on, each a block of one
        // row, follow the group's block, header and all (CAN-8136).
        const groupBlock = topOf(localId(1)) - (ROW_HEIGHT + 1);
        const estimatedTop = (index: number): number =>
          index * (ROW_HEIGHT + 1) + groupBlock;
        try {
          // The rows below row 61 are measured first, but not row 60, so
          // nothing the viewport could move to needs measuring, which would
          // render it anyway.
          await scrollTo(75 * (ROW_HEIGHT + 1));
          await scrollTo(95 * (ROW_HEIGHT + 1));
          expect(localRows(container)).not.toContain(short);
          // Five pixels into row 61, where the estimate places it.
          act(() => {
            container.scrollTop = estimatedTop(61) + 5;
            container.dispatchEvent(new Event('scroll'));
          });
          // Row 60 is measured a frame later, and row 61 moves up with it.
          // The viewport goes with it, and the rows there are mounted at
          // once, long before the virtualizer's 150 ms idle reset would
          // mount them.
          await frames(4);
          rowSixtyOneOnTop();
          // And so they stay once the scroll is idle.
          await scrollTo(container.scrollTop);
          rowSixtyOneOnTop();
        } finally {
          // jsdom has no ResizeObserver: delete the stub rather than leave an
          // undefined property that `'ResizeObserver' in window` still finds.
          if (original === undefined)
            Reflect.deleteProperty(window, 'ResizeObserver');
          else window.ResizeObserver = original;
          unmount();
        }
      });

      it('keeps a row mounted while focus sits in its portaled menu, though the row itself never had focus', () => {
        // The selected row keeps itself rendered, then the selection moves.
        let selected = localId(50);
        const { container, rerender, unmount } = mount(
          120,
          {
            get selected(): MountProps['selected'] {
              return {
                kind: 'worktree',
                workspaceLocalId: 'storefront',
                worktreeLocalId: selected,
              };
            },
            // Its menu, opened by a right-click, portals out of the list.
            renderWorktreeStatus: (context): JSX.Element | null =>
              context.worktree.localId === localId(50)
                ? createPortal(
                    <div role="menu">
                      <button type="button" role="menuitem">
                        Rename
                      </button>
                    </div>,
                    document.body,
                  )
                : null,
          },
          localState(),
        );
        try {
          const item = document.querySelector<HTMLElement>('[role="menuitem"]');
          if (item === null) throw new Error('no menu');
          // Straight into the menu: the row never had focus.
          act(() => {
            item.focus();
          });
          selected = localId(10);
          rerender(120);
          expect(localRows(container)).toContain(localId(50));
          expect(item.isConnected).toBe(true);
          expect(document.activeElement).toBe(item);
        } finally {
          unmount();
        }
      });

      it('renders every row while a row is revealed, then windows the list again, keeping their heights and focus', async () => {
        // Rows taller than the estimate: from it, the list places the row
        // being revealed short of where it is.
        rowHeight = 70;
        let targetTop = 1000;
        // The row sits targetTop down the scroller's content, and a reveal
        // scrolls just far enough to show it, as a browser's does.
        const scrollerEl = (): HTMLElement | null =>
          document.querySelector<HTMLElement>('[data-test-scroller]');
        const scrolled = (): number => scrollerEl()?.scrollTop ?? 0;
        scrollIntoView.mockImplementation(() => {
          const scroller = scrollerEl();
          if (scroller !== null)
            scroller.scrollTop = Math.max(
              0,
              targetTop - VIEWPORT_HEIGHT + rowHeight,
            );
        });
        rects.mockImplementation(function (this: Element): DOMRect {
          if (this instanceof HTMLElement && this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          if (
            this instanceof HTMLElement &&
            (this.matches(`[data-worktree-id="${localId(110)}"]`) ||
              this.querySelector(`[data-worktree-id="${localId(110)}"]`) !==
                null)
          )
            return new DOMRect(0, targetTop - scrolled(), 300, rowHeight);
          return this instanceof HTMLElement &&
            this.dataset['index'] !== undefined
            ? new DOMRect(0, 0, 300, rowHeight)
            : new DOMRect(0, 0, 0, 0);
        });
        let reveal: MountProps['pendingRevealTarget'] = null;
        const { container, rerender, unmount } = mount(
          120,
          {
            get pendingRevealTarget(): MountProps['pendingRevealTarget'] {
              return reveal;
            },
            renderWorktreeStatus: (): JSX.Element => (
              <button type="button">Status</button>
            ),
          },
          localState(),
        );
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        const listHeight = (): number =>
          Number.parseFloat(
            container.querySelector<HTMLElement>(
              '[data-testid="sidebar-code-item-groups"] > [role="presentation"]',
            )?.style.height ?? 'NaN',
          );
        try {
          const control = frameOf(container, localId(2))?.querySelector(
            'button',
          );
          if (!(control instanceof HTMLElement))
            throw new Error('no control in the row');
          act(() => {
            control.focus();
          });
          expect(localRows(container)).not.toContain(localId(60));
          reveal = {
            workspaceLocalId: 'storefront',
            worktreeLocalId: localId(110),
          };
          rerender(120);
          // Every row renders, as a plain list's does, and is measured; the
          // row is scrolled to at once.
          expect(localRows(container)).toHaveLength(120);
          expect(scrollIntoView).toHaveBeenCalledTimes(1);
          expect(scrollIntoView.mock.calls[0]?.[0]).toEqual({
            behavior: 'instant',
            block: 'nearest',
          });
          // The host clears the request once the row mounts, as desktop does.
          reveal = null;
          rerender(120);
          // The rows measured around it move it: it is scrolled to again.
          targetTop = 1300;
          await frames(1);
          expect(scrollIntoView).toHaveBeenCalledTimes(2);
          // A frame later nothing has moved yet, but sizes are observed after
          // a frame's animation callbacks, so more rows can still be measured
          // and move it: it is scrolled to again then too.
          await frames(1);
          expect(localRows(container)).toHaveLength(120);
          targetTop = 1600;
          await frames(1);
          expect(scrollIntoView).toHaveBeenCalledTimes(3);
          // Held still three frames, the list windows again. Nothing remounted,
          // so focus stays, and the heights measured stay: the list is as
          // tall as its 70 px rows, not as tall as the estimate makes it.
          await frames(5);
          expect(scrollIntoView).toHaveBeenCalledTimes(3);
          expect(localRows(container)).not.toContain(localId(60));
          expect(document.activeElement).toBe(control);
          expect(listHeight()).toBeGreaterThanOrEqual(120 * 70);
        } finally {
          scrollIntoView.mockReset();
          unmount();
        }
      });

      it('ends a reveal once another target takes its place, though that row is not rendered yet', async () => {
        let targetTop = 1000;
        // The row sits targetTop down the scroller's content, and a reveal
        // scrolls just far enough to show it, as a browser's does.
        const scrollerEl = (): HTMLElement | null =>
          document.querySelector<HTMLElement>('[data-test-scroller]');
        const scrolled = (): number => scrollerEl()?.scrollTop ?? 0;
        scrollIntoView.mockImplementation(() => {
          const scroller = scrollerEl();
          if (scroller !== null)
            scroller.scrollTop = Math.max(
              0,
              targetTop - VIEWPORT_HEIGHT + rowHeight,
            );
        });
        rects.mockImplementation(function (this: Element): DOMRect {
          if (this instanceof HTMLElement && this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          if (
            this instanceof HTMLElement &&
            (this.matches(`[data-worktree-id="${localId(110)}"]`) ||
              this.querySelector(`[data-worktree-id="${localId(110)}"]`) !==
                null)
          )
            return new DOMRect(0, targetTop - scrolled(), 300, rowHeight);
          return this instanceof HTMLElement &&
            this.dataset['index'] !== undefined
            ? new DOMRect(0, 0, 300, rowHeight)
            : new DOMRect(0, 0, 0, 0);
        });
        let reveal: MountProps['pendingRevealTarget'] = {
          workspaceLocalId: 'storefront',
          worktreeLocalId: localId(110),
        };
        const { rerender, unmount } = mount(
          120,
          {
            get pendingRevealTarget(): MountProps['pendingRevealTarget'] {
              return reveal;
            },
          },
          localState(),
        );
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        try {
          expect(scrollIntoView).toHaveBeenCalledTimes(1);
          // The host clears the request once the row mounts, as desktop does.
          reveal = null;
          rerender(120);
          await frames(1);
          // The user goes to a task whose row isn't rendered yet; the old
          // row then moves. Nothing scrolls back to it.
          reveal = {
            workspaceLocalId: 'storefront',
            worktreeLocalId: 'local-not-yet',
          };
          rerender(120);
          targetTop = 1300;
          await frames(4);
          expect(scrollIntoView).toHaveBeenCalledTimes(1);
        } finally {
          scrollIntoView.mockReset();
          unmount();
        }
      });

      it('scrolls to a revealed row again when a correction leaves it out of view, before the list windows again', async () => {
        const targetTop = 1000;
        const scrollerEl = (): HTMLElement | null =>
          document.querySelector<HTMLElement>('[data-test-scroller]');
        const scrolled = (): number => scrollerEl()?.scrollTop ?? 0;
        rects.mockImplementation(function (this: Element): DOMRect {
          if (this instanceof HTMLElement && this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          if (
            this instanceof HTMLElement &&
            (this.matches(`[data-worktree-id="${localId(110)}"]`) ||
              this.querySelector(`[data-worktree-id="${localId(110)}"]`) !==
                null)
          )
            return new DOMRect(0, targetTop - scrolled(), 300, rowHeight);
          return this instanceof HTMLElement &&
            this.dataset['index'] !== undefined
            ? new DOMRect(0, 0, 300, rowHeight)
            : new DOMRect(0, 0, 0, 0);
        });
        // A reveal scrolls just far enough to show the row.
        const shown = targetTop - VIEWPORT_HEIGHT + rowHeight;
        scrollIntoView.mockImplementation(() => {
          const scroller = scrollerEl();
          if (scroller !== null) scroller.scrollTop = shown;
        });
        const { container, unmount } = mount(
          120,
          {
            pendingRevealTarget: {
              workspaceLocalId: 'storefront',
              worktreeLocalId: localId(110),
            },
          },
          localState(),
        );
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        try {
          expect(scrollIntoView).toHaveBeenCalledTimes(1);
          expect(container.scrollTop).toBe(shown);
          // A block above is measured taller and the virtualizer moves the
          // sidebar by its growth: the row's place in the list is the same,
          // but it is out of view. It is scrolled to again.
          act(() => {
            container.scrollTop = shown + 950;
          });
          await frames(1);
          expect(scrollIntoView).toHaveBeenCalledTimes(2);
          expect(container.scrollTop).toBe(shown);
          // In view and still, the list windows again with the row shown.
          await frames(5);
          expect(scrollIntoView).toHaveBeenCalledTimes(2);
          expect(container.scrollTop).toBe(shown);
          expect(localRows(container)).not.toContain(localId(60));
        } finally {
          scrollIntoView.mockReset();
          unmount();
        }
      });

      it('keeps a reveal settling whose row mounts in the commit that ends an older one', async () => {
        // Two projects of 120 tasks, each through item groups, so each list
        // windows. While a task in the first is revealed its list renders
        // every row; the second's stays windowed.
        const otherId = (index: number): string =>
          `other-${String(index).padStart(3, '0')}`;
        const stateFor = (
          count: number,
        ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
          workspaces: [
            {
              localId: 'storefront',
              name: 'storefront',
              type: 'single-repo',
              order: 0,
              itemGroups: [
                {
                  id: 'g-1',
                  name: 'Sprint',
                  color: 'categorical-1',
                  collapsed: false,
                  memberIds: [localId(0)],
                },
              ],
            },
            {
              localId: 'workshop',
              name: 'workshop',
              type: 'single-repo',
              order: 1,
              itemGroups: [
                {
                  id: 'g-2',
                  name: 'Backlog',
                  color: 'categorical-2',
                  collapsed: false,
                  memberIds: [otherId(0)],
                },
              ],
            },
          ],
          worktrees: [
            ...Array.from({ length: count }, (_, index) => ({
              localId: localId(index),
              workspaceLocalId: 'storefront',
              branch: `local-${index}`,
              label: `Local ${index + 1}`,
              order: index,
            })),
            ...Array.from({ length: count }, (_, index) => ({
              localId: otherId(index),
              workspaceLocalId: 'workshop',
              branch: `other-${index}`,
              label: `Other ${index + 1}`,
              order: index,
            })),
          ],
        });
        const tops = new Map<string, number>([
          [localId(110), 1000],
          [otherId(80), 9000],
        ]);
        const scrollerEl = (): HTMLElement | null =>
          document.querySelector<HTMLElement>('[data-test-scroller]');
        const scrolled = (): number => scrollerEl()?.scrollTop ?? 0;
        const topOf = (element: Element): number | undefined => {
          for (const [id, top] of tops)
            if (
              element.matches(`[data-worktree-id="${id}"]`) ||
              element.querySelector(`[data-worktree-id="${id}"]`) !== null
            )
              return top;
          return undefined;
        };
        rects.mockImplementation(function (this: Element): DOMRect {
          if (this instanceof HTMLElement && this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          const top = topOf(this);
          if (top !== undefined)
            return new DOMRect(0, top - scrolled(), 300, rowHeight);
          return this instanceof HTMLElement &&
            this.dataset['index'] !== undefined
            ? new DOMRect(0, 0, 300, rowHeight)
            : new DOMRect(0, 0, 0, 0);
        });
        // A reveal scrolls just far enough to show its row.
        scrollIntoView.mockImplementation(function (this: Element) {
          const top = topOf(this);
          const scroller = scrollerEl();
          if (top !== undefined && scroller !== null)
            scroller.scrollTop = Math.max(0, top - VIEWPORT_HEIGHT + rowHeight);
        });
        let reveal: MountProps['pendingRevealTarget'] = {
          workspaceLocalId: 'storefront',
          worktreeLocalId: localId(110),
        };
        const { container, rerender, unmount } = mount(
          120,
          {
            get pendingRevealTarget(): MountProps['pendingRevealTarget'] {
              return reveal;
            },
          },
          stateFor,
        );
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        const otherRow = (): Element | null =>
          container.querySelector(`[data-worktree-id="${otherId(80)}"]`);
        try {
          expect(scrollIntoView).toHaveBeenCalledTimes(1);
          // The host clears the request once the row mounts, as desktop does.
          reveal = null;
          rerender(120);
          await frames(1);
          expect(otherRow()).toBeNull();
          // While the first settles, the user goes to a task off the other
          // project's window: its row mounts, and its reveal starts, in the
          // same commit that ends the first.
          reveal = {
            workspaceLocalId: 'workshop',
            worktreeLocalId: otherId(80),
          };
          rerender(120);
          expect(scrollIntoView).toHaveBeenCalledTimes(2);
          reveal = null;
          rerender(120);
          await frames(1);
          // The rows above it are measured and move it: it is still settling,
          // so it is scrolled to again.
          tops.set(otherId(80), 9300);
          await frames(1);
          expect(scrollIntoView).toHaveBeenCalledTimes(3);
          expect(scrollIntoView.mock.contexts[2]).toBe(otherRow());
        } finally {
          scrollIntoView.mockReset();
          unmount();
        }
      });

      it('keeps a grouped list as tall as a fresh one when a row joins before its groups, its measured group heads and tails kept by group (CAN-8136)', async () => {
        // Each row one row's height, plus the gap below it, which a row
        // holds as padding when another row of its group follows (CAN-8136).
        // A group's head (its header) and tail measure other than their
        // estimates, so a size kept for the wrong item shows in the layout.
        const HEAD = 40;
        const TAIL = 6;
        const heightOf = (element: HTMLElement): number => {
          if (element.dataset['testScroller']) return 400;
          if (element.hasAttribute('data-sidebar-block-rows'))
            return Number.parseFloat(element.style.height) || 0;
          if (element.dataset['headIndex'] !== undefined) {
            const rows = element.querySelector<HTMLElement>(
              '[data-sidebar-block-rows]',
            );
            const grouped =
              element.querySelector('[data-sidebar-item-group-header]') !==
              null;
            return (
              (grouped ? HEAD + TAIL : 0) + (rows === null ? 0 : heightOf(rows))
            );
          }
          if (element.dataset['index'] === undefined) return 0;
          return (
            rowHeight + (Number.parseFloat(element.style.paddingBottom) || 0)
          );
        };
        rects.mockImplementation(function (this: Element): DOMRect {
          if (!(this instanceof HTMLElement)) return new DOMRect(0, 0, 0, 0);
          // A block's rows sit below its header.
          const top =
            this.hasAttribute('data-sidebar-block-rows') &&
            this.closest('[data-head-index]')?.querySelector(
              '[data-sidebar-item-group-header]',
            ) != null
              ? HEAD
              : 0;
          return new DOMRect(0, top, 300, heightOf(this));
        });
        heights.mockImplementation(function (this: HTMLElement): number {
          return heightOf(this);
        });
        // A browser reports each observed element's size a frame later.
        const original = window.ResizeObserver;
        window.ResizeObserver = class {
          readonly #callback: ResizeObserverCallback;
          constructor(callback: ResizeObserverCallback) {
            this.#callback = callback;
          }
          observe(target: Element): void {
            requestAnimationFrame(() => {
              if (!(target instanceof HTMLElement) || !target.isConnected)
                return;
              const size = { blockSize: heightOf(target), inlineSize: 300 };
              this.#callback(
                [
                  {
                    target,
                    contentRect: new DOMRect(0, 0, 300, size.blockSize),
                    borderBoxSize: [size],
                    contentBoxSize: [size],
                    devicePixelContentBoxSize: [size],
                  },
                ],
                this,
              );
            });
          }
          unobserve(): void {}
          disconnect(): void {}
        };
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        // Groups of 10 first; a row ordered before them joins later, so
        // every block moves one index down.
        let early = false;
        const stateFor = (
          count: number,
        ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
          workspaces: [
            {
              localId: 'storefront',
              name: 'storefront',
              type: 'single-repo',
              order: 0,
              itemGroups: Array.from({ length: 6 }, (_, group) => ({
                id: `g-${String(group)}`,
                name: `Group ${String(group + 1)}`,
                color: 'categorical-1',
                collapsed: false,
                memberIds: Array.from({ length: 10 }, (_, index) =>
                  localId(group * 10 + index),
                ),
              })),
            },
          ],
          worktrees: [
            ...(early
              ? [
                  {
                    localId: 'local-early',
                    workspaceLocalId: 'storefront',
                    branch: 'local-early',
                    label: 'Early',
                    order: -1,
                  },
                ]
              : []),
            ...Array.from({ length: count }, (_, index) => ({
              localId: localId(index),
              workspaceLocalId: 'storefront',
              branch: `local-${index}`,
              label: `Local ${index + 1}`,
              order: index,
            })),
          ],
        });
        const listHeight = (root: HTMLElement): number =>
          Number.parseFloat(
            root.querySelector<HTMLElement>(
              '[data-testid="sidebar-code-item-groups"] > [role="presentation"]',
            )?.style.height ?? 'NaN',
          );
        // Where each rendered group's block starts.
        const groupTops = (root: HTMLElement): string[] =>
          [...root.querySelectorAll<HTMLElement>('[data-head-index]')]
            .filter(
              (block) =>
                block.querySelector('[data-sidebar-item-group-header]') !==
                null,
            )
            .map((block) => block.style.top);
        const live = mount(70, {}, stateFor);
        try {
          // The groups on screen are measured before the row joins.
          await frames(4);
          early = true;
          live.rerender(70);
          await frames(4);
          const fresh = mount(70, {}, stateFor);
          try {
            await frames(4);
            const height = listHeight(live.container);
            expect(Number.isFinite(height) && height > 0).toBe(true);
            expect(height).toBe(listHeight(fresh.container));
            expect(groupTops(live.container).length).toBeGreaterThan(1);
            expect(groupTops(live.container)).toEqual(
              groupTops(fresh.container),
            );
          } finally {
            fresh.unmount();
          }
        } finally {
          live.unmount();
          if (original === undefined)
            Reflect.deleteProperty(window, 'ResizeObserver');
          else window.ResizeObserver = original;
        }
      });

      it("keeps an empty group's measured tail when it moves from last to before a row, so the row after it starts below the group (CAN-8136)", async () => {
        // A group's header and its end measure other than their estimates;
        // an empty group's end holds its "Nothing in this group" line.
        const HEAD = 40;
        const EMPTY_TAIL = 28;
        const heightOf = (element: HTMLElement): number => {
          if (element.dataset['testScroller']) return VIEWPORT_HEIGHT;
          if (element.hasAttribute('data-sidebar-block-rows'))
            return Number.parseFloat(element.style.height) || 0;
          if (element.dataset['headIndex'] !== undefined) {
            const rows = element.querySelector<HTMLElement>(
              '[data-sidebar-block-rows]',
            );
            const grouped =
              element.querySelector('[data-sidebar-item-group-header]') !==
              null;
            const empty =
              element.querySelector(
                '[data-testid="sidebar-item-group-empty"]',
              ) !== null;
            return (
              (grouped ? HEAD + (empty ? EMPTY_TAIL : 4) : 0) +
              (rows === null ? 0 : heightOf(rows))
            );
          }
          if (element.dataset['index'] === undefined) return 0;
          return (
            rowHeight + (Number.parseFloat(element.style.paddingBottom) || 0)
          );
        };
        rects.mockImplementation(function (this: Element): DOMRect {
          if (!(this instanceof HTMLElement)) return new DOMRect(0, 0, 0, 0);
          if (this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          const top =
            this.hasAttribute('data-sidebar-block-rows') &&
            this.closest('[data-head-index]')?.querySelector(
              '[data-sidebar-item-group-header]',
            ) != null
              ? HEAD
              : 0;
          return new DOMRect(0, top, 300, heightOf(this));
        });
        heights.mockImplementation(function (this: HTMLElement): number {
          return this.dataset['testScroller']
            ? VIEWPORT_HEIGHT
            : heightOf(this);
        });
        const original = window.ResizeObserver;
        window.ResizeObserver = class {
          readonly #callback: ResizeObserverCallback;
          constructor(callback: ResizeObserverCallback) {
            this.#callback = callback;
          }
          observe(target: Element): void {
            requestAnimationFrame(() => {
              if (!(target instanceof HTMLElement) || !target.isConnected)
                return;
              const size = { blockSize: heightOf(target), inlineSize: 300 };
              this.#callback(
                [
                  {
                    target,
                    contentRect: new DOMRect(0, 0, 300, size.blockSize),
                    borderBoxSize: [size],
                    contentBoxSize: [size],
                    devicePixelContentBoxSize: [size],
                  },
                ],
                this,
              );
            });
          }
          unobserve(): void {}
          disconnect(): void {}
        };
        const frames = async (count: number): Promise<void> => {
          for (let frame = 0; frame < count; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        // An empty kept group sits last until it has a row to sit above.
        let anchor: string | undefined;
        const stateFor = (
          count: number,
        ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
          workspaces: [
            {
              localId: 'storefront',
              name: 'storefront',
              type: 'single-repo',
              order: 0,
              itemGroups: [
                {
                  id: 'g-empty',
                  name: 'Later',
                  color: 'categorical-1',
                  collapsed: false,
                  memberIds: [],
                  keepWhenEmpty: true,
                  ...(anchor === undefined ? {} : { emptyAnchorId: anchor }),
                },
              ],
            },
          ],
          worktrees: Array.from({ length: count }, (_, index) => ({
            localId: localId(index),
            workspaceLocalId: 'storefront',
            branch: `local-${index}`,
            label: `Local ${index + 1}`,
            order: index,
          })),
        });
        const topOf = (element: Element | null | undefined): number =>
          Number.parseFloat(
            element?.closest<HTMLElement>('[data-head-index]')?.style.top ??
              'NaN',
          );
        const list = mount(40, {}, stateFor);
        try {
          await frames(4);
          process.stdout.write(
            `SCRATCH rows=${list.container.querySelectorAll('[data-worktree-id]').length} groups=${list.container.querySelectorAll('[data-sidebar-item-group-id]').length}\n`,
          );
          anchor = localId(2);
          list.rerender(40);
          await frames(4);
          const group = list.container.querySelector(
            '[data-sidebar-group-block="g-empty"]',
          );
          const next = list.container.querySelector(
            `[data-worktree-id="${localId(2)}"]`,
          );
          expect(group).not.toBeNull();
          // The row after the group starts below the group's measured end.
          expect(topOf(next) - topOf(group)).toBeGreaterThanOrEqual(
            HEAD + EMPTY_TAIL,
          );
        } finally {
          list.unmount();
          if (original === undefined)
            Reflect.deleteProperty(window, 'ResizeObserver');
          else window.ResizeObserver = original;
        }
      });

      it('keeps a branch stack whole and its selected child rendered off the window', () => {
        const caps: CanopyCapabilities = {
          ...DESKTOP,
          worktreeBranchGrouping: true,
        };
        const { container, unmount } = mount(
          120,
          {
            capabilities: caps,
            selected: {
              kind: 'worktree',
              workspaceLocalId: 'storefront',
              worktreeLocalId: localId(82),
            },
            branchGroupingEnabled: true,
            getBranchGrouping: (): {
              readonly groupingEnabled: boolean;
              readonly defaultBranches: ReadonlySet<string>;
              readonly baseBranchByWorktreeId: ReadonlyMap<string, string>;
            } => ({
              groupingEnabled: true,
              defaultBranches: new Set(['main']),
              baseBranchByWorktreeId: new Map([
                [localId(81), 'local-80'],
                [localId(82), 'local-80'],
              ]),
            }),
          },
          localState(),
        );
        try {
          const rows = localRows(container);
          expect(rows).not.toContain(localId(60));
          const stack = container.querySelector(
            `[data-testid="worktree-branch-group-children"][data-parent-worktree-id="${localId(80)}"]`,
          );
          expect(stack).not.toBeNull();
          expect(rows).toContain(localId(80));
          expect(stack && localRows(stack)).toEqual([localId(81), localId(82)]);
        } finally {
          unmount();
        }
      });

      it('keeps the window while a row is being moved, with the moving row rendered', () => {
        const { container, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: commands,
            renderWorktreeDragHandle: (context): JSX.Element => (
              <span
                aria-roledescription="sortable"
                tabIndex={0}
                data-test-handle={context.worktree.localId}
              />
            ),
          },
          localState(),
        );
        try {
          const handle = container.querySelector<HTMLElement>(
            `[data-test-handle="${localId(3)}"]`,
          );
          if (handle === null) throw new Error('no drag handle');
          act(() => {
            handle.dispatchEvent(
              new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
            );
          });
          // Rendering every row would mount them all at once as the drag
          // starts, the longest frame of the move.
          expect(localRows(container).length).toBeLessThan(60);
          expect(localRows(container)).toContain(localId(3));
          act(() => {
            handle.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
          });
          expect(localRows(container).length).toBeLessThan(60);
        } finally {
          unmount();
        }
      });

      // A handle that starts pointer drags, as a host's does.
      function PointerHandle({ id }: { id: string }): JSX.Element {
        const sortable = useContext(WorktreeSortableStateContext);
        return (
          <span
            {...sortable?.attributes}
            {...sortable?.listeners}
            aria-roledescription="sortable"
            tabIndex={0}
            data-test-handle={id}
          />
        );
      }

      it('keeps the window during a pointer drag over 201 rows, with the dragged row rendered', () => {
        const { container, unmount } = mount(
          201,
          {
            itemGroupCommandsFor: commands,
            renderWorktreeDragHandle: (context): JSX.Element => (
              <PointerHandle id={context.worktree.localId} />
            ),
          },
          localState(),
        );
        const pointer = (
          type: string,
          target: EventTarget,
          clientY: number,
        ): void => {
          const event = new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 10,
            clientY,
          });
          Object.defineProperty(event, 'isPrimary', { value: true });
          act(() => {
            target.dispatchEvent(event);
          });
        };
        try {
          expect(localRows(container).length).toBeLessThan(60);
          const handle = container.querySelector<HTMLElement>(
            `[data-test-handle="${localId(2)}"]`,
          );
          if (handle === null) throw new Error('no drag handle');
          pointer('pointerdown', handle, 10);
          pointer('pointermove', document, 40);
          expect(container.querySelector('[data-dragging]')).not.toBeNull();
          // Rendering every row for a drag stalls the window for a second or
          // more as the pointer moves: drags keep the window (CAN-8136).
          expect(localRows(container).length).toBeLessThan(60);
          expect(localRows(container)).toContain(localId(2));
          pointer('pointerup', document, 40);
          expect(container.querySelector('[data-dragging]')).toBeNull();
          expect(localRows(container).length).toBeLessThan(60);
        } finally {
          // Release the pointer whatever happened, so no drag outlives this.
          pointer('pointerup', document, 40);
          unmount();
        }
      });

      it("moves a row by keyboard across a group's edge to a slot among the group's rows", () => {
        const moveItem = jest.fn<
          void,
          Parameters<CodeSidebarItemGroupCommands['moveItem']>
        >();
        const { container, unmount } = mount(
          60,
          {
            itemGroupCommandsFor: () => ({ ...commands(), moveItem }),
            renderWorktreeDragHandle: (context): JSX.Element => (
              <span
                aria-roledescription="sortable"
                tabIndex={0}
                data-test-handle={context.worktree.localId}
              />
            ),
          },
          localState({ groupSize: 40 }),
        );
        try {
          // The slots 25 steps up from the last row: the group's rows from
          // its 24th to its 39th.
          const slots = Array.from({ length: 16 }, (_, index) =>
            localId(23 + index),
          );
          const press = (key: string): void => {
            const handle = container.querySelector<HTMLElement>(
              `[data-test-handle="${localId(59)}"]`,
            );
            if (handle === null) throw new Error('no drag handle');
            act(() => {
              handle.dispatchEvent(
                new KeyboardEvent('keydown', { key, bubbles: true }),
              );
            });
          };
          press(' ');
          for (let step = 0; step < 25; step += 1) press('ArrowUp');
          expect(
            container.querySelector(
              '[data-testid="sidebar-item-group-drop-indicator"]',
            ),
          ).not.toBeNull();
          press(' ');
          expect(moveItem).toHaveBeenCalledTimes(1);
          expect(moveItem.mock.calls[0]?.[0]).toBe(localId(59));
          const drop = moveItem.mock.calls[0]?.[1];
          expect(drop?.groupId).toBe('g-1');
          expect(slots).toContain(drop?.before ?? drop?.after);
        } finally {
          unmount();
        }
      });

      it("drops a keyboard move's line once a pointer drag takes over", () => {
        const { container, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: commands,
            renderWorktreeDragHandle: (context): JSX.Element => (
              <PointerHandle id={context.worktree.localId} />
            ),
          },
          localState(),
        );
        const handle = (id: string): HTMLElement => {
          const found = container.querySelector<HTMLElement>(
            `[data-test-handle="${id}"]`,
          );
          if (found === null) throw new Error(`no drag handle for ${id}`);
          return found;
        };
        const press = (key: string): void => {
          act(() => {
            handle(localId(5)).dispatchEvent(
              new KeyboardEvent('keydown', { key, bubbles: true }),
            );
          });
        };
        const pointer = (
          type: string,
          target: EventTarget,
          clientY: number,
        ): void => {
          const event = new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 10,
            clientY,
          });
          Object.defineProperty(event, 'isPrimary', { value: true });
          act(() => {
            target.dispatchEvent(event);
          });
        };
        const keyboardLine = (): Element | null =>
          [
            ...container.querySelectorAll(
              '[data-testid="sidebar-item-group-drop-indicator"]',
            ),
          ].find(
            (line) =>
              line
                .closest('[data-sidebar-group-drag-source]')
                ?.getAttribute('data-sidebar-group-drag-source') ===
              `item:${localId(8)}`,
          ) ?? null;
        try {
          // A keyboard move three slots down shows its line after row 8.
          press(' ');
          press('ArrowDown');
          press('ArrowDown');
          press('ArrowDown');
          expect(keyboardLine()).not.toBeNull();
          // A pointer drag of another row takes over: the keyboard move's
          // line goes, so nothing shows a slot the pointer won't drop at.
          pointer('pointerdown', handle(localId(2)), 10);
          pointer('pointermove', document, 40);
          expect(
            container
              .querySelector('[data-dragging]')
              ?.getAttribute('data-sidebar-group-drag-source'),
          ).toBe(`item:${localId(2)}`);
          expect(keyboardLine()).toBeNull();
        } finally {
          // Release the pointer whatever happened, so no drag outlives this.
          pointer('pointerup', document, 40);
          unmount();
        }
      });

      it('shows a keyboard move of 50 slots on the right row at each step, then drops there', () => {
        const moveItem = jest.fn<
          void,
          Parameters<CodeSidebarItemGroupCommands['moveItem']>
        >();
        const { container, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: () => ({ ...commands(), moveItem }),
            renderWorktreeDragHandle: (context): JSX.Element => (
              <span
                aria-roledescription="sortable"
                tabIndex={0}
                data-test-handle={context.worktree.localId}
              />
            ),
          },
          localState(),
        );
        const press = (key: string): void => {
          const handle = container.querySelector<HTMLElement>(
            `[data-test-handle="${localId(5)}"]`,
          );
          if (handle === null) throw new Error('no drag handle');
          act(() => {
            handle.dispatchEvent(
              new KeyboardEvent('keydown', { key, bubbles: true }),
            );
          });
        };
        // The row whose drop line shows, and which side of it.
        const indicated = (): string | null => {
          const lines = container.querySelectorAll(
            '[data-testid="sidebar-item-group-drop-indicator"]',
          );
          if (lines.length !== 1) return `${lines.length} lines`;
          const zone = lines[0]?.closest('[data-drop-zone]');
          const row = zone?.closest('[data-sidebar-group-drag-source]');
          const half = /"half":"(before|after)"/.exec(
            zone?.getAttribute('data-drop-zone') ?? '',
          )?.[1];
          return `${row?.getAttribute('data-sidebar-group-drag-source') ?? 'block'} ${half ?? ''}`;
        };
        try {
          press(' ');
          const steps: (string | null)[] = [];
          for (let step = 0; step < 50; step += 1) {
            press('ArrowDown');
            steps.push(indicated());
          }
          // One slot further each step, past rows that start off the window.
          expect(steps).toEqual(
            Array.from(
              { length: 50 },
              (_, step) => `item:${localId(6 + step)} after`,
            ),
          );
          expect(localRows(container).length).toBeLessThan(60);
          press(' ');
          expect(moveItem.mock.calls).toEqual([
            [
              localId(5),
              { groupId: null, after: localId(55), membershipOnly: false },
            ],
          ]);
        } finally {
          unmount();
        }
      });

      it('shows one drop line at every step of a keyboard move into and out of a group that starts off the window', async () => {
        const { container, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: commands,
            // Keeps the moving row rendered where the move starts.
            selected: {
              kind: 'worktree',
              workspaceLocalId: 'storefront',
              worktreeLocalId: localId(50),
            },
            renderWorktreeDragHandle: (context): JSX.Element => (
              <span
                aria-roledescription="sortable"
                tabIndex={0}
                data-test-handle={context.worktree.localId}
              />
            ),
          },
          localState({ groupSize: 5, groupStart: 60 }),
        );
        const press = async (key: string): Promise<void> => {
          const handle = container.querySelector<HTMLElement>(
            `[data-test-handle="${localId(50)}"]`,
          );
          if (handle === null) throw new Error('no drag handle');
          act(() => {
            handle.dispatchEvent(
              new KeyboardEvent('keydown', { key, bubbles: true }),
            );
          });
          // A group's rows mount through their own list, a frame or so later.
          for (let frame = 0; frame < 2; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        try {
          expect(
            container.querySelector('[data-sidebar-group-block="g-1"]'),
          ).toBeNull();
          await press(' ');
          const lines: number[] = [];
          for (let step = 0; step < 20; step += 1) {
            await press('ArrowDown');
            lines.push(
              container.querySelectorAll(
                '[data-testid="sidebar-item-group-drop-indicator"]',
              ).length,
            );
          }
          expect(lines).toEqual(Array.from({ length: 20 }, () => 1));
        } finally {
          unmount();
        }
      }, 20_000);

      it('keeps a group editor open when the list crosses 30 rows under it', async () => {
        // Rows tall enough that 31 of them reach past the window.
        rowHeight = 60;
        const original = window.ResizeObserver;
        window.ResizeObserver = class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        };
        const { container, rerender, unmount } = mount(
          30,
          { itemGroupCommandsFor: commands },
          localState({ groupSize: 5 }),
        );
        const editor = (): Element | null =>
          document.querySelector('[data-testid="sidebar-item-group-editor"]');
        try {
          const trigger = container.querySelector<HTMLElement>(
            '[data-sidebar-group-block="g-1"] [data-testid="sidebar-item-group-menu-trigger"]',
          );
          if (!trigger) throw new Error('no group menu');
          act(() => {
            trigger.click();
          });
          const edit = [
            ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ].find((item) => item.textContent?.includes('Edit group'));
          if (!edit) throw new Error('no edit item');
          act(() => {
            edit.click();
          });
          await act(() => Promise.resolve());
          const opened = editor();
          expect(opened).not.toBeNull();

          rerender(31);
          // Windowing started: a block far below the viewport went.
          expect(localRows(container)).not.toContain(localId(26));
          await act(() => Promise.resolve());
          expect(editor()).toBe(opened);
          rerender(30);
          await act(() => Promise.resolve());
          expect(editor()).toBe(opened);
        } finally {
          unmount();
          // jsdom has no ResizeObserver: delete the stub rather than leave an
          // undefined property that `'ResizeObserver' in window` still finds.
          if (original === undefined)
            Reflect.deleteProperty(window, 'ResizeObserver');
          else window.ResizeObserver = original;
        }
      });

      it('shows one drop indicator at every step of a keyboard move past a collapsed group that starts off the window', async () => {
        const { container, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: commands,
            selected: {
              kind: 'worktree',
              workspaceLocalId: 'storefront',
              worktreeLocalId: localId(50),
            },
            renderWorktreeDragHandle: (context): JSX.Element => (
              <span
                aria-roledescription="sortable"
                tabIndex={0}
                data-test-handle={context.worktree.localId}
              />
            ),
          },
          localState({ groupSize: 5, groupStart: 60, groupCollapsed: true }),
        );
        const press = async (key: string): Promise<void> => {
          const handle = container.querySelector<HTMLElement>(
            `[data-test-handle="${localId(50)}"]`,
          );
          if (handle === null) throw new Error('no drag handle');
          act(() => {
            handle.dispatchEvent(
              new KeyboardEvent('keydown', { key, bubbles: true }),
            );
          });
          for (let frame = 0; frame < 2; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        try {
          expect(
            container.querySelector('[data-sidebar-group-block="g-1"]'),
          ).toBeNull();
          await press(' ');
          const lines: number[] = [];
          for (let step = 0; step < 15; step += 1) {
            await press('ArrowDown');
            // A slot beside a row shows a line; joining the collapsed group
            // highlights the group instead.
            lines.push(
              container.querySelectorAll(
                '[data-testid="sidebar-item-group-drop-indicator"], [data-sidebar-group-block][data-drop-target]',
              ).length,
            );
          }
          expect(lines).toEqual(Array.from({ length: 15 }, () => 1));
        } finally {
          unmount();
        }
      }, 20_000);

      it("keeps a row's own dialog, which portals out of the list, mounted while the list crosses 30 rows", () => {
        // Rows tall enough that 31 of them reach past the window.
        rowHeight = 60;
        // A row's dialog (Set label) keeps its draft in its own state.
        function PortalDialog(): JSX.Element {
          const [mount] = useState(() => Math.random().toString(36));
          return createPortal(
            <div role="dialog" data-test-dialog={mount}>
              <button type="button">Save</button>
            </div>,
            document.body,
          );
        }
        const { container, rerender, unmount } = mount(
          30,
          {
            renderWorktreeStatus: (context): JSX.Element | null =>
              context.worktree.localId === localId(5) ? <PortalDialog /> : null,
          },
          localState({ groupSize: 5 }),
        );
        const dialog = (): string | null =>
          document
            .querySelector('[data-test-dialog]')
            ?.getAttribute('data-test-dialog') ?? null;
        try {
          const save = document.querySelector<HTMLElement>(
            '[data-test-dialog] button',
          );
          if (save === null) throw new Error('no dialog');
          act(() => {
            save.focus();
          });
          const opened = dialog();
          expect(opened).not.toBeNull();
          rerender(31);
          // Windowing started: a block far below the viewport went.
          expect(localRows(container)).not.toContain(localId(26));
          expect(dialog()).toBe(opened);
        } finally {
          unmount();
        }
      });

      it("keeps a grouped row's own dialog, which portals out of the list, mounted while the list scrolls away from it (CAN-8136)", async () => {
        function PortalDialog(): JSX.Element {
          const [mount] = useState(() => Math.random().toString(36));
          return createPortal(
            <div role="dialog" data-test-dialog={mount}>
              <button type="button">Save</button>
            </div>,
            document.body,
          );
        }
        // What the scroller holds moves up as it scrolls.
        rects.mockImplementation(function (this: Element): DOMRect {
          if (!(this instanceof HTMLElement)) return new DOMRect(0, 0, 0, 0);
          if (this.dataset['testScroller'])
            return new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
          return new DOMRect(
            0,
            -(
              document.querySelector<HTMLElement>('[data-test-scroller]')
                ?.scrollTop ?? 0
            ),
            300,
            this.dataset['index'] === undefined ? 0 : rowHeight,
          );
        });
        // Row 5 of a 40-row group, not its first.
        const { container, unmount } = mount(
          80,
          {
            renderWorktreeStatus: (context): JSX.Element | null =>
              context.worktree.localId === localId(5) ? <PortalDialog /> : null,
          },
          localState({ groupSize: 40 }),
        );
        const dialog = (): string | null =>
          document
            .querySelector('[data-test-dialog]')
            ?.getAttribute('data-test-dialog') ?? null;
        try {
          const save = document.querySelector<HTMLElement>(
            '[data-test-dialog] button',
          );
          if (save === null) throw new Error('no dialog');
          act(() => {
            save.focus();
          });
          const opened = dialog();
          expect(opened).not.toBeNull();
          await act(async () => {
            container.scrollTop = 30 * (ROW_HEIGHT + 1);
            container.dispatchEvent(new Event('scroll'));
            await new Promise((resolve) => setTimeout(resolve, 250));
          });
          // The window moved on: rows near row 5 went, row 5 stayed.
          expect(localRows(container)).not.toContain(localId(8));
          expect(localRows(container)).toContain(localId(5));
          expect(dialog()).toBe(opened);
        } finally {
          unmount();
        }
      });

      it('gives a row in select mode, a checkbox, no place in the list', () => {
        const hadCss = 'CSS' in globalThis;
        if (!hadCss)
          Object.defineProperty(globalThis, 'CSS', {
            configurable: true,
            value: {
              escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
            },
          });
        const { container, unmount } = mount(
          40,
          {
            worktreeMultiSelect: {
              selectMode: true,
              onRowsChange: jest.fn(),
              escapeClears: true,
              isRemoving: () => false,
              rowMenuFor: () => undefined,
              menuItemsFor: () => ({ items: [], replacesMenu: false }),
              selection: {
                keys: new Set(),
                kind: undefined,
                active: true,
                count: 0,
                isSelected: () => false,
                toggle: jest.fn(),
                selectRange: jest.fn(),
                anchor: jest.fn(),
                extend: jest.fn(() => undefined),
                selectAllInList: jest.fn(),
                clear: jest.fn(),
                replace: jest.fn(),
              },
              selectModeFor: () => true,
              isSelectable: () => true,
            },
          },
          localState(),
        );
        try {
          const frame = frameOf(container, localId(1));
          expect(frame?.getAttribute('role')).toBe('checkbox');
          expect(frame?.hasAttribute('aria-setsize')).toBe(false);
          expect(frame?.hasAttribute('aria-posinset')).toBe(false);
        } finally {
          unmount();
          if (!hadCss) Reflect.deleteProperty(globalThis, 'CSS');
        }
      });

      it('gives focus to a Shift+Down target off the window once it renders', () => {
        // jsdom has no CSS.escape; the selection helpers use it.
        const hadCss = 'CSS' in globalThis;
        if (!hadCss)
          Object.defineProperty(globalThis, 'CSS', {
            configurable: true,
            value: {
              escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
            },
          });
        // The range's far end sits off the window, as after a Shift-click.
        const far = worktreeRowKey('storefront', localId(90));
        const { container, unmount } = mount(
          120,
          {
            worktreeMultiSelect: {
              selectMode: false,
              onRowsChange: jest.fn(),
              escapeClears: true,
              isRemoving: () => false,
              rowMenuFor: () => undefined,
              menuItemsFor: () => ({ items: [], replacesMenu: false }),
              selection: {
                keys: new Set(),
                kind: undefined,
                active: false,
                count: 0,
                isSelected: () => false,
                toggle: jest.fn(),
                selectRange: jest.fn(),
                anchor: jest.fn(),
                extend: jest.fn(() => far),
                selectAllInList: jest.fn(),
                clear: jest.fn(),
                replace: jest.fn(),
              },
              selectModeFor: () => false,
              isSelectable: () => true,
            },
          },
          localState(),
        );
        try {
          expect(localRows(container)).not.toContain(localId(90));
          const first = frameOf(container, localId(1));
          if (!(first instanceof HTMLElement)) throw new Error('no first row');
          act(() => {
            first.focus();
          });
          act(() => {
            first.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                shiftKey: true,
                bubbles: true,
              }),
            );
          });
          expect(
            document.activeElement
              ?.closest('[data-sidebar-row-frame]')
              ?.querySelector('[data-worktree-id]')
              ?.getAttribute('data-worktree-id'),
          ).toBe(localId(90));
        } finally {
          unmount();
          if (!hadCss) Reflect.deleteProperty(globalThis, 'CSS');
        }
      });

      it('gives focus to a Shift+Down target off the window when the press starts on the pinned copy of a row', () => {
        // jsdom has no CSS.escape; the selection helpers use it.
        const hadCss = 'CSS' in globalThis;
        if (!hadCss)
          Object.defineProperty(globalThis, 'CSS', {
            configurable: true,
            value: {
              escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
            },
          });
        // The app sidebar's pin bands, where the selected row's pinned copies
        // render, outside the workspace's section.
        const sidebar = document.createElement('div');
        sidebar.setAttribute('data-testid', 'app-sidebar');
        for (const edge of ['top', 'bottom']) {
          const band = document.createElement('div');
          band.setAttribute(`data-sidebar-selected-pin-${edge}`, '');
          for (const part of ['header', 'row']) {
            const host = document.createElement('div');
            host.setAttribute('data-sidebar-selected-pin-part', part);
            band.appendChild(host);
          }
          sidebar.appendChild(band);
        }
        document.body.appendChild(sidebar);
        const far = worktreeRowKey('storefront', localId(90));
        let selected: MountProps['selected'] = null;
        const { container, rerender, unmount } = mount(
          120,
          {
            get selected(): MountProps['selected'] {
              return selected;
            },
            worktreeMultiSelect: {
              selectMode: false,
              onRowsChange: jest.fn(),
              escapeClears: true,
              isRemoving: () => false,
              rowMenuFor: () => undefined,
              menuItemsFor: () => ({ items: [], replacesMenu: false }),
              selection: {
                keys: new Set(),
                kind: undefined,
                active: false,
                count: 0,
                isSelected: () => false,
                toggle: jest.fn(),
                selectRange: jest.fn(),
                anchor: jest.fn(),
                extend: jest.fn(() => far),
                selectAllInList: jest.fn(),
                clear: jest.fn(),
                replace: jest.fn(),
              },
              selectModeFor: () => false,
              isSelectable: () => true,
            },
          },
          localState(),
        );
        try {
          sidebar.appendChild(container);
          selected = {
            kind: 'worktree',
            workspaceLocalId: 'storefront',
            worktreeLocalId: localId(60),
          };
          rerender(120);
          expect(localRows(container)).not.toContain(localId(90));
          const pinned = sidebar.querySelector<HTMLElement>(
            '[data-sidebar-selected-pin-top] [data-sidebar-row-frame]',
          );
          if (!(pinned instanceof HTMLElement))
            throw new Error('no pinned copy of the selected row');
          expect(pinned.closest('[data-sidebar-workspace-id]')).toBeNull();
          act(() => {
            pinned.focus();
          });
          act(() => {
            pinned.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                shiftKey: true,
                bubbles: true,
              }),
            );
          });
          expect(
            document.activeElement
              ?.closest('[data-sidebar-row-frame]')
              ?.querySelector('[data-worktree-id]')
              ?.getAttribute('data-worktree-id'),
          ).toBe(localId(90));
        } finally {
          unmount();
          sidebar.remove();
          if (!hadCss) Reflect.deleteProperty(globalThis, 'CSS');
        }
      });

      it('gives focus to a Shift+Down target inside a group that starts off the window', async () => {
        // jsdom has no CSS.escape; the selection helpers use it.
        const hadCss = 'CSS' in globalThis;
        if (!hadCss)
          Object.defineProperty(globalThis, 'CSS', {
            configurable: true,
            value: {
              escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
            },
          });
        // The range's far end sits off the window, as after a Shift-click.
        const far = worktreeRowKey('storefront', localId(85));
        const { container, unmount } = mount(
          120,
          {
            worktreeMultiSelect: {
              selectMode: false,
              onRowsChange: jest.fn(),
              escapeClears: true,
              isRemoving: () => false,
              rowMenuFor: () => undefined,
              menuItemsFor: () => ({ items: [], replacesMenu: false }),
              selection: {
                keys: new Set(),
                kind: undefined,
                active: false,
                count: 0,
                isSelected: () => false,
                toggle: jest.fn(),
                selectRange: jest.fn(),
                anchor: jest.fn(),
                extend: jest.fn(() => far),
                selectAllInList: jest.fn(),
                clear: jest.fn(),
                replace: jest.fn(),
              },
              selectModeFor: () => false,
              isSelectable: () => true,
            },
          },
          localState({ groupSize: 10, groupStart: 80 }),
        );
        try {
          expect(
            container.querySelector('[data-sidebar-group-block="g-1"]'),
          ).toBeNull();
          const first = frameOf(container, localId(1));
          if (!(first instanceof HTMLElement)) throw new Error('no first row');
          act(() => {
            first.focus();
          });
          act(() => {
            first.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                shiftKey: true,
                bubbles: true,
              }),
            );
          });
          // The group mounts with the target row.
          for (let frame = 0; frame < 3; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
          expect(
            document.activeElement
              ?.closest('[data-sidebar-row-frame]')
              ?.querySelector('[data-worktree-id]')
              ?.getAttribute('data-worktree-id'),
          ).toBe(localId(85));
        } finally {
          unmount();
          if (!hadCss) Reflect.deleteProperty(globalThis, 'CSS');
        }
      });

      it('keeps a moving row rendered once nothing else keeps it, and lets it go after the move', () => {
        let selected = localId(90);
        const { container, rerender, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: commands,
            get selected(): MountProps['selected'] {
              return {
                kind: 'worktree',
                workspaceLocalId: 'storefront',
                worktreeLocalId: selected,
              };
            },
            renderWorktreeDragHandle: (context): JSX.Element => (
              <span
                aria-roledescription="sortable"
                tabIndex={0}
                data-test-handle={context.worktree.localId}
              />
            ),
          },
          localState(),
        );
        const press = (key: string): void => {
          const handle = container.querySelector<HTMLElement>(
            `[data-test-handle="${localId(90)}"]`,
          );
          if (handle === null) throw new Error('no drag handle');
          act(() => {
            handle.dispatchEvent(
              new KeyboardEvent('keydown', { key, bubbles: true }),
            );
          });
        };
        try {
          press(' ');
          expect(
            container.querySelector('[role="status"]')?.textContent,
          ).toMatch(/^Moving/);
          // The selection moves away; only the move keeps the row now.
          selected = localId(1);
          rerender(120);
          expect(localRows(container)).toContain(localId(90));
          press('Escape');
          rerender(120);
          expect(container.querySelector('[role="status"]')?.textContent).toBe(
            '',
          );
          expect(localRows(container)).not.toContain(localId(90));
        } finally {
          unmount();
        }
      });

      it('renders every row of a Chats list of more than 30, which only the worktree sidebar windows', () => {
        const chats = Array.from({ length: 40 }, (_, index) => ({
          localId: `chat-${String(index).padStart(3, '0')}`,
          projectLocalId: 'chats',
          title: `Chat ${index + 1}`,
        }));
        const container = document.createElement('div');
        container.dataset['testScroller'] = 'true';
        container.style.overflowY = 'auto';
        document.body.appendChild(container);
        const root = createRoot(container);
        const render = (count: number): void => {
          act(() => {
            root.render(
              <StandaloneChatsSidebarSection
                snapshot={{
                  workspaces: [],
                  standaloneChats: chats.slice(0, count),
                }}
                workspace={{
                  localId: 'chats',
                  name: 'Chats',
                  type: 'cowork',
                  itemGroups: [
                    {
                      id: 'g-1',
                      name: 'Sprint',
                      color: 'categorical-1',
                      collapsed: false,
                      memberIds: ['chat-000', 'chat-001'],
                    },
                  ],
                }}
                headerPresentation="section"
                selectedStandaloneChatId={null}
                onSelectChat={jest.fn()}
              />,
            );
          });
        };
        try {
          // Its rows keep per-row state, so it renders all of them.
          render(40);
          expect(
            container.querySelectorAll('[data-standalone-chat-id]'),
          ).toHaveLength(40);
        } finally {
          act(() => {
            root.unmount();
          });
          container.remove();
        }
      });

      it('renders every App Advisor entry of a list of more than 30, the open one current', () => {
        const entries = Array.from({ length: 40 }, (_, index) => ({
          id: `entry-${String(index).padStart(3, '0')}`,
          title: `Entry ${index + 1}`,
          createdAt: new Date(2026, 0, 1, 0, index).toISOString(),
          chatCount: 1,
        }));
        const store = useStandaloneChatStore.getState();
        act(() => {
          useStandaloneChatStore.setState({
            workEntries: entries,
            activeWorkEntryId: 'entry-035',
          });
        });
        const api: unknown = Reflect.get(window, 'api');
        Reflect.set(window, 'api', {
          workEntryAutoDelete: {
            onChanged: (): (() => void) => (): void => {},
            list: (): Promise<{ ok: true; data: [] }> =>
              Promise.resolve({ ok: true, data: [] }),
          },
        });
        const container = document.createElement('div');
        container.dataset['testScroller'] = 'true';
        container.style.overflowY = 'auto';
        document.body.appendChild(container);
        const root = createRoot(container);
        act(() => {
          root.render(<AppAdvisorNav collapsed={false} />);
        });
        try {
          expect(
            container.querySelectorAll('[data-standalone-chat-id]'),
          ).toHaveLength(40);
          const active = container.querySelector(
            '[data-standalone-chat-id="entry-035"]',
          );
          expect(active?.getAttribute('aria-current')).toBe('page');
        } finally {
          act(() => {
            root.unmount();
          });
          container.remove();
          Reflect.set(window, 'api', api);
          act(() => {
            useStandaloneChatStore.setState({
              workEntries: store.workEntries,
              activeWorkEntryId: store.activeWorkEntryId,
            });
          });
        }
      });

      it('keeps the selected row rendered off the window, placed by its top offset for the selected-row pin', () => {
        const { container, unmount } = mount(
          120,
          {
            selected: {
              kind: 'worktree',
              workspaceLocalId: 'storefront',
              worktreeLocalId: localId(90),
            },
          },
          localState(),
        );
        try {
          expect(localRows(container)).toContain(localId(90));
          expect(localRows(container)).not.toContain(localId(60));
          const place = frameOf(container, localId(90))?.closest<HTMLElement>(
            '[data-index]',
          );
          expect(place?.style.transform).toBe('');
          expect(place?.style.top).toMatch(/^\d+px$/);
        } finally {
          unmount();
        }
      });

      it('Tab walks from the first row of a long block past the window, one row after another', () => {
        const { container, unmount } = mount(120, {}, localState());
        try {
          expect(localRows(container)).not.toContain(localId(40));
          const first = frameOf(container, localId(1));
          if (!(first instanceof HTMLElement)) throw new Error('no first row');
          act(() => {
            first.focus();
          });
          const visited = [Number(first.getAttribute('aria-posinset'))];
          for (
            let press = 0;
            press < 400 && visited.at(-1) !== 41;
            press += 1
          ) {
            pressTab(container);
            const position = Number(
              document.activeElement
                ?.closest('[data-sidebar-row-frame]')
                ?.getAttribute('aria-posinset'),
            );
            if (Number.isInteger(position) && position !== visited.at(-1))
              visited.push(position);
          }
          expect(visited).toEqual(
            Array.from({ length: 40 }, (_, index) => index + 2),
          );
        } finally {
          unmount();
        }
      });

      it('reveals a row waiting to be revealed off the window', () => {
        const { container, unmount } = mount(
          120,
          {
            pendingRevealTarget: {
              workspaceLocalId: 'storefront',
              worktreeLocalId: localId(95),
            },
          },
          localState(),
        );
        try {
          expect(localRows(container)).toContain(localId(95));
          expect(scrollIntoView.mock.contexts).toContain(
            container.querySelector(`[data-worktree-id="${localId(95)}"]`),
          );
        } finally {
          unmount();
        }
      });

      it('keeps focus on a control in a grouped row, never remounted, when the list grows past 30 rows and shrinks back', async () => {
        // Rows tall enough that 31 of them reach past the window.
        rowHeight = 60;
        const { container, rerender, unmount } = mount(
          30,
          {
            renderWorktreeStatus: (): JSX.Element => (
              <button type="button">Status</button>
            ),
          },
          localState({ groupSize: 12 }),
        );
        // A group's rows render through their own list, a frame or so later.
        const frames = async (): Promise<void> => {
          for (let frame = 0; frame < 4; frame += 1)
            await act(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
            );
        };
        const focusedId = (): string | null =>
          document.activeElement instanceof HTMLButtonElement
            ? (document.activeElement
                .closest('[data-sidebar-row-frame]')
                ?.querySelector('[data-worktree-id]')
                ?.getAttribute('data-worktree-id') ?? null)
            : null;
        try {
          const control = frameOf(container, localId(8))?.querySelector(
            'button',
          );
          if (!(control instanceof HTMLElement))
            throw new Error('no control in the grouped row');
          act(() => {
            control.focus();
          });
          expect(focusedId()).toBe(localId(8));

          rerender(31);
          // Windowing started: a block far below the viewport went.
          expect(localRows(container)).not.toContain(localId(26));
          await frames();
          expect(
            frameOf(container, localId(8))?.getAttribute('aria-setsize'),
          ).toBe('31');
          expect(focusedId()).toBe(localId(8));
          expect(document.activeElement).toBe(control);

          rerender(30);
          await frames();
          expect(
            frameOf(container, localId(8))?.getAttribute('aria-setsize'),
          ).toBe('30');
          expect(focusedId()).toBe(localId(8));
          expect(document.activeElement).toBe(control);
        } finally {
          unmount();
        }
      });

      it('lets a group go off the window once the editor a row opened for it has closed', async () => {
        // The editor's scroll area observes its size; jsdom has no observer.
        const original = window.ResizeObserver;
        window.ResizeObserver = class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        };
        // The selected row keeps its group rendered, then moves away.
        let selected = localId(61);
        const { container, rerender, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: commands,
            get selected(): MountProps['selected'] {
              return {
                kind: 'worktree',
                workspaceLocalId: 'storefront',
                worktreeLocalId: selected,
              };
            },
            // A grouped row's group menu, as a host's actions menu offers it.
            renderWorktreeStatus: (context): JSX.Element | null => {
              if (context.worktree.localId !== localId(61)) return null;
              type Item = NonNullable<
                typeof context.itemGroupMenuItems
              >[number];
              const find = (items: readonly Item[]): Item | undefined =>
                items.find((item) => item.label === 'Edit group…') ??
                items
                  .flatMap((item) =>
                    item.kind === 'submenu' ? [find(item.submenu)] : [],
                  )
                  .find((item) => item !== undefined);
              const edit = find(context.itemGroupMenuItems ?? []);
              return (
                <button
                  type="button"
                  data-test-edit-group=""
                  onClick={(): void => edit?.onSelect?.()}
                />
              );
            },
          },
          localState({ groupSize: 5, groupStart: 60 }),
        );
        const group = (): HTMLElement | null =>
          container.querySelector<HTMLElement>(
            '[data-sidebar-group-block="g-1"]',
          );
        const editor = (): HTMLElement | null =>
          document.querySelector<HTMLElement>(
            '[data-testid="sidebar-item-group-editor"]',
          );
        const elsewhere = document.createElement('button');
        document.body.appendChild(elsewhere);
        try {
          const edit = container.querySelector<HTMLElement>(
            '[data-test-edit-group]',
          );
          if (!edit) throw new Error('no group menu');
          act(() => {
            edit.click();
          });
          await act(() => Promise.resolve());
          const open = editor();
          if (open === null) throw new Error('no editor');
          act(() => {
            open.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
          });
          await act(() => Promise.resolve());
          expect(editor()).toBeNull();
          // Focus moves on, and so does the selection.
          act(() => {
            elsewhere.focus();
          });
          selected = localId(10);
          rerender(120);
          await act(() => Promise.resolve());
          expect(group()).toBeNull();
        } finally {
          unmount();
          elsewhere.remove();
          // jsdom has no ResizeObserver: delete the stub rather than leave an
          // undefined property that `'ResizeObserver' in window` still finds.
          if (original === undefined)
            Reflect.deleteProperty(window, 'ResizeObserver');
          else window.ResizeObserver = original;
        }
      });

      describe('group editors whose saves are pending', () => {
        // Two groups: A off the window (rows 60 to 64), B at the top.
        const twoGroups = (
          count: number,
        ): Pick<SessionViewModel, 'workspaces' | 'worktrees'> => ({
          workspaces: [
            {
              localId: 'storefront',
              name: 'storefront',
              type: 'single-repo',
              order: 0,
              itemGroups: [
                {
                  id: 'g-a',
                  name: 'Alpha',
                  color: 'categorical-1',
                  collapsed: false,
                  memberIds: Array.from({ length: 5 }, (_, index) =>
                    localId(60 + index),
                  ),
                },
                {
                  id: 'g-b',
                  name: 'Beta',
                  color: 'categorical-2',
                  collapsed: false,
                  memberIds: Array.from({ length: 5 }, (_, index) =>
                    localId(2 + index),
                  ),
                },
              ],
            },
          ],
          worktrees: Array.from({ length: count }, (_, index) => ({
            localId: localId(index),
            workspaceLocalId: 'storefront',
            branch: `local-${index}`,
            label: `Local ${index + 1}`,
            order: index,
          })),
        });
        // Each save waits until the test settles it.
        const settles = new Map<string, (saved: false | undefined) => void>();
        const saving = (): CodeSidebarItemGroupCommands => ({
          ...commands(),
          update: jest.fn(
            (groupId: string) =>
              new Promise<false | undefined>((resolve) => {
                settles.set(groupId, resolve);
              }),
          ),
        });
        const setUp = (): {
          container: HTMLElement;
          moveSelectionAway: () => Promise<void>;
          openEditor: (groupId: string) => Promise<HTMLElement>;
          draftAndSave: (
            editor: HTMLElement,
            name: string,
            groupId: string,
          ) => void;
          failSave: (groupId: string) => Promise<void>;
          failedDrafts: () => string[];
          unmount: () => void;
        } => {
          let selected = localId(61);
          const groupCommands = saving();
          const { container, rerender, unmount } = mount(
            120,
            {
              itemGroupCommandsFor: () => groupCommands,
              get selected(): MountProps['selected'] {
                return {
                  kind: 'worktree',
                  workspaceLocalId: 'storefront',
                  worktreeLocalId: selected,
                };
              },
            },
            twoGroups,
          );
          const editors = (): HTMLElement[] => [
            ...document.querySelectorAll<HTMLElement>(
              '[data-testid="sidebar-item-group-editor"]',
            ),
          ];
          return {
            container,
            moveSelectionAway: async (): Promise<void> => {
              selected = localId(10);
              rerender(120);
              await act(() => Promise.resolve());
            },
            openEditor: async (groupId: string): Promise<HTMLElement> => {
              const before = editors();
              const trigger = container.querySelector<HTMLElement>(
                `[data-sidebar-group-block="${groupId}"] [data-testid="sidebar-item-group-menu-trigger"]`,
              );
              if (!trigger) throw new Error(`no menu for ${groupId}`);
              act(() => {
                trigger.click();
              });
              const edit = [
                ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
              ].find((item) => item.textContent?.includes('Edit group'));
              if (!edit) throw new Error('no edit item');
              act(() => {
                edit.click();
              });
              await act(() => Promise.resolve());
              const opened = editors().find(
                (editor) => !before.includes(editor),
              );
              if (!opened) throw new Error(`no editor for ${groupId}`);
              return opened;
            },
            draftAndSave: (
              editor: HTMLElement,
              name: string,
              groupId: string,
            ): void => {
              const field = editor.querySelector('input');
              if (!(field instanceof HTMLInputElement))
                throw new Error('no name field in the editor');
              act(() => {
                Object.getOwnPropertyDescriptor(
                  HTMLInputElement.prototype,
                  'value',
                )?.set?.call(field, name);
                field.dispatchEvent(new Event('input', { bubbles: true }));
              });
              const save = [...editor.querySelectorAll('button')].find(
                (button) => button.textContent?.includes('Save changes'),
              );
              if (!save) throw new Error('no save button');
              act(() => {
                save.click();
              });
              // The save started, and the editor shows it is saving.
              expect(settles.has(groupId)).toBe(true);
              expect(
                editor.querySelector('form')?.getAttribute('aria-busy'),
              ).toBe('true');
            },
            failSave: async (groupId: string): Promise<void> => {
              const settle = settles.get(groupId);
              if (settle === undefined)
                throw new Error(`no save started for ${groupId}`);
              await act(async () => {
                settle(false);
                await Promise.resolve();
              });
            },
            // The drafts whose editors say the save failed and offer a retry.
            failedDrafts: (): string[] =>
              editors()
                .filter(
                  (editor) =>
                    editor.textContent?.includes(
                      'Group changes couldn’t be saved. Try again.',
                    ) === true &&
                    editor.querySelector('form')?.getAttribute('aria-busy') !==
                      'true' &&
                    [...editor.querySelectorAll('button')].some((button) =>
                      button.textContent?.includes('Save changes'),
                    ),
                )
                .map((editor) => editor.querySelector('input')?.value ?? ''),
            unmount,
          };
        };
        let original: typeof window.ResizeObserver;
        beforeEach(() => {
          settles.clear();
          // The editor's scroll area observes its size; jsdom has no observer.
          original = window.ResizeObserver;
          window.ResizeObserver = class {
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
          };
        });
        afterEach(() => {
          // jsdom has no ResizeObserver: delete the stub rather than leave an
          // undefined property that `'ResizeObserver' in window` still finds.
          if (original === undefined)
            Reflect.deleteProperty(window, 'ResizeObserver');
          else window.ResizeObserver = original;
        });

        it("keeps a group whose save is pending rendered once another group's editor opens, so a failed save keeps its draft", async () => {
          const view = setUp();
          try {
            view.draftAndSave(
              await view.openEditor('g-a'),
              'Alpha draft',
              'g-a',
            );
            await view.openEditor('g-b');
            // Nothing else keeps A now: the selection left it.
            await view.moveSelectionAway();
            expect(localRows(view.container)).not.toContain(localId(40));
            expect(
              view.container.querySelector('[data-sidebar-group-block="g-a"]'),
            ).not.toBeNull();
            await view.failSave('g-a');
            expect(view.failedDrafts()).toContain('Alpha draft');
          } finally {
            view.unmount();
          }
        });

        it('keeps both drafts when two groups fail to save after the first leaves the window', async () => {
          const view = setUp();
          try {
            view.draftAndSave(
              await view.openEditor('g-a'),
              'Alpha draft',
              'g-a',
            );
            view.draftAndSave(
              await view.openEditor('g-b'),
              'Beta draft',
              'g-b',
            );
            await view.moveSelectionAway();
            expect(localRows(view.container)).not.toContain(localId(40));
            await view.failSave('g-a');
            await view.failSave('g-b');
            expect(view.failedDrafts()).toEqual(
              expect.arrayContaining(['Alpha draft', 'Beta draft']),
            );
          } finally {
            view.unmount();
          }
        });
      });

      it('keeps a group whose editor is open rendered once nothing else keeps it, so its draft stays', async () => {
        // The editor's scroll area observes its size; jsdom has no observer.
        const original = window.ResizeObserver;
        window.ResizeObserver = class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        };
        // The selected row keeps its group rendered, then moves away.
        let selected = localId(61);
        const { container, rerender, unmount } = mount(
          120,
          {
            itemGroupCommandsFor: commands,
            get selected(): MountProps['selected'] {
              return {
                kind: 'worktree',
                workspaceLocalId: 'storefront',
                worktreeLocalId: selected,
              };
            },
          },
          localState({ groupSize: 5, groupStart: 60 }),
        );
        const outside = document.createElement('button');
        document.body.appendChild(outside);
        const group = (): HTMLElement | null =>
          container.querySelector<HTMLElement>(
            '[data-sidebar-group-block="g-1"]',
          );
        const editor = (): Element | null =>
          document.querySelector('[data-testid="sidebar-item-group-editor"]');
        try {
          const trigger = group()?.querySelector<HTMLElement>(
            '[data-testid="sidebar-item-group-menu-trigger"]',
          );
          if (!trigger) throw new Error('no group menu');
          act(() => {
            trigger.click();
          });
          const edit = [
            ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ].find((item) => item.textContent?.includes('Edit group'));
          if (!edit) throw new Error('no edit item');
          act(() => {
            edit.click();
          });
          await act(() => Promise.resolve());
          expect(editor()).not.toBeNull();
          // A draft name, then focus leaves the editor: only the editor being
          // open can keep its group rendered now.
          const name = editor()?.querySelector('input');
          if (!(name instanceof HTMLInputElement))
            throw new Error('no name field in the editor');
          act(() => {
            Object.getOwnPropertyDescriptor(
              HTMLInputElement.prototype,
              'value',
            )?.set?.call(name, 'Draft name');
            name.dispatchEvent(new Event('input', { bubbles: true }));
          });
          act(() => {
            outside.focus();
          });
          expect(document.activeElement).toBe(outside);

          selected = localId(10);
          rerender(120);
          await act(() => Promise.resolve());
          expect(localRows(container)).not.toContain(localId(40));
          expect(group()).not.toBeNull();
          expect(editor()).not.toBeNull();
          expect(editor()?.querySelector('input')?.value).toBe('Draft name');
        } finally {
          outside.remove();
          unmount();
          // jsdom has no ResizeObserver: delete the stub rather than leave an
          // undefined property that `'ResizeObserver' in window` still finds.
          if (original === undefined)
            Reflect.deleteProperty(window, 'ResizeObserver');
          else window.ResizeObserver = original;
        }
      });
    });
  });

  it('keeps tasks with the same localId in different paired workspaces distinct for rows, live status, and approvals', async () => {
    const fake = fakeApi(() =>
      Promise.resolve({
        workspaces: [
          {
            localId: 'shop',
            name: 'storefront',
            type: 'single-repo',
            owner: {
              type: 'organization',
              organizationId: ORG,
              projectId: ORG_PROJECT,
            },
          },
          { localId: 'docs-remote', name: 'docs', type: 'single-repo' },
        ],
        worktrees: [
          {
            localId: 'shared-id',
            workspaceLocalId: 'shop',
            branch: 'shop-branch',
            isStreaming: true,
          },
          {
            localId: 'shared-id',
            workspaceLocalId: 'docs-remote',
            branch: 'docs-branch',
            status: 'done',
          },
        ],
      }),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    // Both tasks survive snapshot deduplication and appear under their own workspaces.
    const build = createPairedSidebarRowsBuilder(createProjectGrouper());
    const rows = rowsFor(build);
    const qualifiedId = `computer-${MAC}:shared-id`;
    const remoteDocsId = `computer-${MAC}:docs-remote`;
    expect(
      rows.worktrees.map((w) => [w.workspaceLocalId, w.localId, w.branch]),
    ).toEqual([
      ['storefront', qualifiedId, 'shop-branch'],
      [remoteDocsId, qualifiedId, 'docs-branch'],
    ]);

    // Mount usePairedSidebarRows so rowRemoteWorkspaceIds is published, and verify
    // each row resolves its own workspace's live status and tool approval.
    const { usePairedSidebarRows } =
      await import('../usePairedComputersSidebar');
    const { useProjectsStore } = await import('@/stores/projectsStore');
    const prevProjects = useProjectsStore.getState().projects;
    useProjectsStore.setState({ projects: [LOCAL_STOREFRONT, LOCAL_DOCS] });
    let shopOverrides: WorktreeRowOverrides | undefined;
    let docsOverrides: WorktreeRowOverrides | undefined;
    const shopCtx = rowContext('storefront', qualifiedId);
    const docsCtx = rowContext(remoteDocsId, qualifiedId);
    function Probe(): null {
      usePairedSidebarRows();
      shopOverrides = usePairedWorktreeRowOverrides(shopCtx);
      docsOverrides = usePairedWorktreeRowOverrides(docsCtx);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => {
        root.render(createElement(Probe));
        await settle();
      });
      await act(async () => {
        fake.update(MAC, {
          type: 'push',
          channel: 'approval:request',
          args: [
            {
              requestId: 'r-docs',
              projectId: 'docs-remote',
              worktreeId: 'shared-id',
            },
          ],
        });
        await settle();
      });
      expect(shopOverrides).toMatchObject({
        isStreaming: true,
        uiStatus: 'working',
        hasPendingToolApproval: false,
      });
      expect(docsOverrides).toMatchObject({
        uiStatus: 'done',
        runtimeState: 'done',
        hasPendingToolApproval: true,
      });
    } finally {
      act(() => {
        root.unmount();
      });
      useProjectsStore.setState({ projects: prevProjects });
    }
  });

  it('bounds oversized paired snapshots, reports an error, and keeps tasks within the cap', async () => {
    const errors: unknown[] = [];
    const fake = fakeApi();
    follower = new PairedComputersSidebarFollower(fake.api, (err) =>
      errors.push(err),
    );
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    applyPairedSnapshot(
      MAC,
      {
        workspaces: Array.from(
          { length: MAX_PAIRED_SNAPSHOT_WORKSPACES + 2 },
          (_, i) => ({
            localId: `ws-${i}`,
            name: `ws-${i}`,
            type: 'single-repo',
          }),
        ),
        worktrees: [
          { localId: 'kept', workspaceLocalId: 'ws-0', branch: 'kept' },
          {
            localId: 'dropped',
            workspaceLocalId: `ws-${MAX_PAIRED_SNAPSHOT_WORKSPACES + 1}`,
            branch: 'dropped',
          },
        ],
      },
      (err) => errors.push(err),
    );
    const afterWorkspacesCap = pairedSidebarStore
      .getState()
      .computers.get(MAC)?.structure;
    expect(afterWorkspacesCap?.workspaces).toHaveLength(
      MAX_PAIRED_SNAPSHOT_WORKSPACES,
    );
    expect(afterWorkspacesCap?.tasks.map((task) => task.localId)).toEqual([
      'kept',
    ]);

    applyPairedSnapshot(
      MAC,
      {
        workspaces: [
          { localId: 'shop', name: 'storefront', type: 'single-repo' },
        ],
        worktrees: Array.from(
          { length: MAX_PAIRED_SNAPSHOT_TASKS + 2 },
          (_, i) => ({
            localId: `wt-${i}`,
            workspaceLocalId: 'shop',
            branch: `b-${i}`,
          }),
        ),
      },
      (err) => errors.push(err),
    );

    expect(errors).toHaveLength(2);
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.structure?.tasks,
    ).toHaveLength(MAX_PAIRED_SNAPSHOT_TASKS);
  });

  it('suppresses Working streaming status while a paired task has a pending tool approval', async () => {
    const fake = fakeApi(() =>
      Promise.resolve(macSnapshot({ isStreaming: true, busy: true })),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    const probe = renderOverrides(
      rowContext('storefront', `computer-${MAC}:fix-upload`),
    );
    try {
      expect(probe.current()).toMatchObject({
        isStreaming: true,
        uiStatus: 'working',
        hasPendingToolApproval: false,
      });

      await act(async () => {
        fake.update(MAC, {
          type: 'push',
          channel: 'approval:request',
          args: [
            {
              requestId: 'r-stream',
              projectId: 'shop',
              worktreeId: 'fix-upload',
            },
          ],
        });
        await settle();
      });
      expect(probe.current()).toMatchObject({
        isStreaming: false,
        uiStatus: 'idle',
        hasPendingToolApproval: true,
      });

      await act(async () => {
        fake.update(MAC, {
          type: 'push',
          channel: 'approval:cancelled',
          args: [{ requestId: 'r-stream' }],
        });
        await settle();
      });
      expect(probe.current()).toMatchObject({
        isStreaming: true,
        uiStatus: 'working',
        hasPendingToolApproval: false,
      });
    } finally {
      act(() => {
        probe.root.unmount();
      });
    }
  });

  it('keeps showing a status row when a peer with no projected tree tasks reconnects or needs an update', async () => {
    const fake = fakeApi((deviceId) =>
      Promise.resolve(
        deviceId === MAC
          ? {
              workspaces: [
                {
                  localId: 'cowork',
                  name: 'Notes',
                  type: 'cowork',
                  layout: 'flat',
                },
              ],
              worktrees: [],
            }
          : { workspaces: [], worktrees: [] },
      ),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([
      { deviceId: MAC, name: 'MacBook Pro' },
      { deviceId: LINUX, name: 'Linux Box' },
    ]);
    await settle();
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.structure?.workspaces,
    ).toHaveLength(1);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(PairedComputerStatusRows));
      });
      expect(container.textContent).toBe('');

      await act(async () => {
        fake.state(MAC, { status: 'connecting' });
        fake.state(LINUX, {
          status: 'needs-update',
          reason: 'computer-too-old',
          computerVersion: null,
          computerAppVersion: '1.10.0',
          thisComputerVersion: { protocolVersion: 26, appVersion: '1.24.0' },
          update: null,
        });
        await settle();
      });
      expect(container.textContent).toContain('MacBook Pro');
      expect(container.textContent).toContain('Connecting…');
      expect(container.textContent).toContain('Linux Box');
      expect(container.textContent).toContain('Update it there');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('lists an outdated computer only as its status row, whose action updates it there, shows the progress and lists its tasks again once it is back (CAN-7770)', async () => {
    const hostUpdate = (
      over: Partial<RemoteHostUpdateStatus> = {},
    ): RemoteHostUpdateStatus => ({
      target: 'host',
      hostVersion: '1.10.0',
      localVersion: '1.24.0',
      hostFlavor: 'stable',
      localFlavor: 'stable',
      phase: 'ready',
      reason: null,
      progress: null,
      detail: null,
      waitingForChats: false,
      requestedBy: null,
      canCancel: false,
      ...over,
    });
    const needsUpdate = (
      update: RemoteHostUpdateStatus | null,
    ): PairedComputerState => ({
      status: 'needs-update',
      reason:
        update?.target === 'this-computer'
          ? 'this-computer-older'
          : 'computer-too-old',
      computerVersion: { protocolVersion: 25, appVersion: '1.10.0' },
      computerAppVersion: '1.10.0',
      thisComputerVersion: { protocolVersion: 26, appVersion: '1.24.0' },
      update,
    });
    const fake = fakeApi();
    const noop = (): void => undefined;
    const localUpdater = {
      getAppVersion: jest.fn(() => Promise.resolve('1.24.0')),
      getDependencyVersions: jest.fn(() => Promise.resolve(null)),
      getState: jest.fn(() => Promise.resolve({ phase: 'idle' })),
      onUpdateEvent: jest.fn((): (() => void) => noop),
      checkForUpdates: jest.fn(() => Promise.resolve()),
      downloadUpdate: jest.fn(() => Promise.resolve()),
      installUpdate: jest.fn(() => Promise.resolve()),
    };
    const prevApi = window.api;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const row = (): HTMLElement | null =>
      container.querySelector('[data-testid="sidebar-paired-computer-status"]');
    const action = (): HTMLButtonElement | null =>
      container.querySelector('[data-testid="sidebar-paired-computer-update"]');
    const notice = (): Element | null =>
      document.querySelector(
        '[data-testid="sidebar-paired-computer-update-notice"]',
      );
    const press = async (target: Element | null): Promise<void> => {
      await act(async () => {
        target?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await settle();
      });
    };
    const setState = async (state: PairedComputerState): Promise<void> => {
      await act(async () => {
        fake.state(MAC, state);
        await settle();
      });
    };
    try {
      const { refreshOneWindowSwitch } =
        await import('@/stores/oneWindowStore');
      window.api = {
        ...prevApi,
        loadPreferences: jest
          .fn()
          .mockResolvedValue({ __oneWindowEnabled: true }),
        onPreferencesSynced: jest.fn((): (() => void) => noop),
        onPreferencesChanged: jest.fn((): (() => void) => noop),
        pairedComputers: fake.api,
        update: localUpdater as unknown as typeof prevApi.update,
      };
      await refreshOneWindowSwitch();
      follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
      follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
      await settle();
      expect(
        pairedSidebarStore.getState().structures.get(MAC)?.structure?.tasks,
      ).not.toHaveLength(0);
      act(() => {
        root.render(createElement(PairedComputerStatusRows));
      });
      expect(row()).toBeNull();

      // Below the floor: its tasks aren't listed, only its row with Update.
      await setState(needsUpdate(hostUpdate()));
      expect(
        pairedSidebarStore.getState().structures.get(MAC)?.structure,
      ).toBeNull();
      expect(row()?.textContent).toContain('MacBook Pro');
      expect(row()?.textContent).toContain('Needs an update');
      expect(accessibleName(action())).toBe('Update MacBook Pro');
      // The computer's name is in no recorded attribute, and masked where it
      // shows, for session replay.
      expect(action()?.getAttribute('aria-label')).toBe('Update');
      expect(
        Array.from(
          container.querySelectorAll('.ph-mask'),
          (node) => node.textContent,
        ),
      ).toContain('MacBook Pro');
      const masked = (): (string | null)[] =>
        Array.from(
          notice()?.querySelectorAll('.ph-mask') ?? [],
          (node) => node.textContent,
        );
      // One press starts the update there and opens its notice; a failure
      // shows in it, the name still masked.
      fake.runUpdate.mockRejectedValueOnce(new Error(''));
      await press(action());
      expect(fake.runUpdate).toHaveBeenCalledWith(MAC, 'update');
      // The notice opens as a dialog named for its computer.
      expect(accessibleName(document.querySelector('[role="dialog"]'))).toBe(
        'Update MacBook Pro',
      );
      expect(notice()?.textContent).toContain('MacBook Pro needs an update');
      expect(notice()?.textContent).toContain(
        "Couldn't reach MacBook Pro. Try again.",
      );
      // Title, body and the error: every mention masked. A button's text
      // reaches click analytics, so the Update button doesn't name it.
      expect(masked()).toEqual(Array(3).fill('MacBook Pro'));
      const start = document.querySelector<HTMLButtonElement>(
        '[data-testid="remote-host-update-start"]',
      );
      expect(start?.textContent).toBe('Update');

      // Its progress shows on the row. The notice drops its Update button
      // while it downloads; focus on it stays in the notice.
      start?.focus();
      expect(document.activeElement).toBe(start);
      await setState(
        needsUpdate(hostUpdate({ phase: 'downloading', progress: 0.42 })),
      );
      expect(row()?.textContent).toContain('Downloading… 42%');
      expect(document.activeElement).not.toBe(document.body);
      expect(
        document
          .querySelector('[role="dialog"]')
          ?.contains(document.activeElement),
      ).toBe(true);
      expect(accessibleName(action())).toBe('Update details for MacBook Pro');
      // Another computer asked for its restart: that one's name is masked too.
      await setState(
        needsUpdate(
          hostUpdate({
            phase: 'waiting',
            waitingForChats: true,
            requestedBy: 'Studio',
          }),
        ),
      );
      expect(row()?.textContent).toContain('Waiting for chats');
      expect(notice()?.textContent).toContain('Studio asked MacBook Pro');
      expect(masked()).toEqual(
        expect.arrayContaining(['Studio', 'MacBook Pro']),
      );
      await setState(needsUpdate(hostUpdate({ phase: 'restarting' })));
      expect(row()?.textContent).toContain('Restarting…');
      // It drops off the relay to restart: it stays followed, and its row
      // says where it is, until it comes back.
      await act(async () => {
        follower?.follow([]);
        await settle();
      });
      expect(fake.release).not.toHaveBeenCalled();
      await setState(needsUpdate(hostUpdate({ phase: 'not-back' })));
      expect(row()?.textContent).toContain("Hasn't come back");
      await act(async () => {
        follower?.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
        await settle();
      });
      expect(fake.hold).toHaveBeenCalledTimes(1);

      // Back on a compatible version: its tasks list again and the row goes.
      await act(async () => {
        fake.state(MAC, CONNECTED);
        fake.update(MAC, { type: 'reconnected' });
        await settle();
      });
      expect(row()).toBeNull();
      expect(
        pairedSidebarStore.getState().structures.get(MAC)?.structure?.tasks,
      ).not.toHaveLength(0);

      // One without update operations says to update it there; Reconnect
      // reads it again once it has been.
      fake.runUpdate.mockClear();
      await setState(needsUpdate(null));
      expect(row()?.textContent).toContain('Update it there');
      await press(action());
      expect(notice()?.textContent).toContain(
        'on that computer to see its tasks here',
      );
      await press(
        document.querySelector('[data-testid="remote-host-update-reconnect"]'),
      );
      expect(fake.runUpdate).toHaveBeenCalledWith(MAC, 'reconnect');
      await press(action());

      // After a failed step, the row's Update tries again in one press.
      fake.runUpdate.mockClear();
      await setState(needsUpdate(hostUpdate({ phase: 'failed' })));
      expect(row()?.textContent).toContain("Couldn't update");
      await press(action());
      expect(fake.runUpdate).toHaveBeenCalledWith(MAC, 'update');
      await press(action());

      // A Windows computer, or one that doesn't allow updates from other
      // computers, says to update it there; nothing runs from here.
      fake.runUpdate.mockClear();
      for (const reason of ['windows-host', 'remote-updates-off'] as const) {
        await setState(
          needsUpdate(hostUpdate({ phase: 'unavailable', reason })),
        );
        expect(row()?.textContent).toContain('Update it there');
        expect(accessibleName(action())).toBe('Update details for MacBook Pro');
        await press(action());
        expect(notice()?.textContent).toContain(
          reason === 'windows-host'
            ? "Updating a Windows computer from another computer isn't available yet."
            : "MacBook Pro doesn't allow updates from other computers.",
        );
        await press(action());
      }
      expect(fake.runUpdate).not.toHaveBeenCalledWith(MAC, 'update');
      // It answers again on a build without update operations: no update
      // left to show, so the row says to update it there.
      await setState(needsUpdate(null));
      expect(row()?.textContent).toContain('Update it there');
      await press(action());
      expect(notice()?.textContent).toContain(
        'on that computer to see its tasks here',
      );
      await press(action());

      // This computer is the older one: Update runs this computer's update.
      await setState(
        needsUpdate(hostUpdate({ target: 'this-computer', phase: 'ready' })),
      );
      expect(row()?.textContent).toContain('Update this computer');
      // Its action, and the notice it opens, say it's this computer that
      // updates, to control the other one.
      expect(accessibleName(action())).toBe(
        'Update this computer to control MacBook Pro',
      );
      expect(action()?.getAttribute('aria-label')).toBe('Update this computer');
      // One press starts this computer's update and opens its notice.
      await press(action());
      expect(accessibleName(document.querySelector('[role="dialog"]'))).toBe(
        'Update this computer to control MacBook Pro',
      );
      expect(notice()?.textContent).toContain(
        'Update this computer to control MacBook Pro',
      );
      expect(localUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      // A release already available (one picked for this computer) downloads
      // without another check, even before the notice's own copy loads.
      await press(action());
      localUpdater.getState.mockResolvedValue({ phase: 'available' });
      await press(action());
      expect(localUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      expect(localUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      // One already downloading, or downloaded, is kept: no check drops it.
      for (const phase of ['downloading', 'downloaded']) {
        await press(action());
        localUpdater.getState.mockResolvedValue({ phase });
        await press(action());
        expect(localUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
        expect(localUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      }
      expect(fake.runUpdate).not.toHaveBeenCalledWith(MAC, 'update');
      // Escape closes the notice and puts focus back on the row's action.
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await settle();
      });
      expect(notice()).toBeNull();
      expect(document.activeElement).toBe(action());

      // A connection lost without a restart isn't an update going through
      // one: once it drops off the relay, it's released like any other.
      await setState(needsUpdate(hostUpdate({ phase: 'reconnecting' })));
      await act(async () => {
        follower?.follow([]);
        await settle();
      });
      expect(fake.release).toHaveBeenCalledWith(`hold-${MAC}`);
    } finally {
      window.api = prevApi;
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('ignores oversized approval ids and bounds sparse pending-requests replies', async () => {
    const sparseReply = new Array<unknown>(10_000_000);
    sparseReply[0] = {
      requestId: 'r-valid',
      projectId: 'shop',
      worktreeId: 'fix-upload',
    };
    sparseReply[9_999_999] = {
      requestId: 'r-out-of-range',
      projectId: 'shop',
      worktreeId: 'other',
    };
    const fake = fakeApi();
    fake.api.invoke = (_deviceId, channel): Promise<unknown> =>
      Promise.resolve(
        channel === 'approval:pending-requests' ? sparseReply : macSnapshot(),
      );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    // Oversized id push is rejected instead of retained.
    fake.update(MAC, {
      type: 'push',
      channel: 'approval:request',
      args: [
        {
          requestId: 'r-' + 'x'.repeat(300),
          projectId: 'shop',
          worktreeId: 'other',
        },
      ],
    });
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.toolApprovals,
    ).toEqual(new Set([pairedTaskKey('shop', 'fix-upload')]));
  });

  it('shows a status row when visibleDeviceIds excludes an unreachable peer whose tasks are hidden by context', async () => {
    const fake = fakeApi(() => Promise.resolve(macSnapshot()));
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    await act(async () => {
      fake.state(MAC, { status: 'connecting' });
      await settle();
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <PairedComputerStatusRows visibleDeviceIds={new Set<string>()} />,
        );
      });
      expect(container.textContent).toContain('MacBook Pro');
      expect(container.textContent).toContain('Connecting…');

      act(() => {
        root.render(
          <PairedComputerStatusRows visibleDeviceIds={new Set([MAC])} />,
        );
      });
      expect(container.textContent).toBe('');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('masks paired project and computer names in WorkspaceSectionHeader button aria-labels for PostHog replay', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspaceSectionHeader
            workspaceType="single-repo"
            name="Secret Repo on Nick's Mac"
            collapsed={false}
            onToggleCollapse={(): void => undefined}
            worktreeCount={2}
            textScale="sidebar"
            inlineCollapseChevron
          />,
        );
      });
      const labeledButtons = Array.from(
        container.querySelectorAll('button[aria-label]'),
      );
      expect(labeledButtons.length).toBeGreaterThanOrEqual(2);
      for (const button of labeledButtons) {
        const label = button.getAttribute('aria-label');
        expect(label).toContain('Secret Repo');
        expect(maskReplayAttribute('aria-label', label ?? '', button)).toBe(
          '********',
        );
      }
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('redacts data-worktree-selection-row and identifier-bearing data-testid on rendered paired sidebar rows and headers', () => {
    const pairedWorkspaceId = `computer-${MAC}:secret-repo`;
    const pairedWorktreeId = `computer-${MAC}:secret-task`;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: pairedWorkspaceId,
                  name: 'Secret Repo',
                  type: 'single-repo',
                  order: 0,
                },
              ],
              worktrees: [
                {
                  localId: pairedWorktreeId,
                  workspaceLocalId: pairedWorkspaceId,
                  branch: 'secret-branch',
                  order: 0,
                },
              ],
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
            worktreeMultiSelect={{
              selectMode: false,
              onRowsChange: jest.fn(),
              escapeClears: true,
              isRemoving: () => false,
              rowMenuFor: () => undefined,
              menuItemsFor: () => ({ items: [], replacesMenu: false }),
              selection: {
                keys: new Set(),
                kind: undefined,
                active: false,
                count: 0,
                isSelected: () => false,
                toggle: jest.fn(),
                selectRange: jest.fn(),
                anchor: jest.fn(),
                extend: jest.fn(() => undefined),
                selectAllInList: jest.fn(),
                clear: jest.fn(),
                replace: jest.fn(),
              },
              selectModeFor: () => false,
              isSelectable: () => false,
            }}
            testIds={{
              workspace: (workspaceId) => `sidebar-project-${workspaceId}`,
              workspaceHeader: (workspaceId) =>
                `sidebar-project-header-${workspaceId}`,
              workspaceToggle: (workspaceId) =>
                `sidebar-project-toggle-${workspaceId}`,
              workspaceSortableHeader: (workspaceId) =>
                `sidebar-project-sortable-header-${workspaceId}`,
              workspaceEmpty: (workspaceId) =>
                `sidebar-project-${workspaceId}-empty`,
              hiddenWorktreesToggle: (workspaceId) =>
                `hidden-worktrees-toggle-${workspaceId}`,
              worktreeRow: () => 'worktree-row',
            }}
          />,
        );
      });

      const selectionEl = container.querySelector(
        '[data-worktree-selection-row]',
      );
      expect(selectionEl).not.toBeNull();
      expect(
        maskReplayAttribute(
          'data-worktree-selection-row',
          selectionEl?.getAttribute('data-worktree-selection-row') ?? '',
          selectionEl ?? undefined,
        ),
      ).toBe('********');

      const headerTestIdEl = container.querySelector(
        `[data-testid="sidebar-project-header-${pairedWorkspaceId}"]`,
      );
      const sectionTestIdEl = container.querySelector(
        `[data-testid="sidebar-project-${pairedWorkspaceId}"]`,
      );
      const staticRowEl = container.querySelector(
        '[data-testid="worktree-row"]',
      );
      expect(headerTestIdEl).not.toBeNull();
      expect(sectionTestIdEl).not.toBeNull();
      expect(staticRowEl).not.toBeNull();
      expect(
        maskReplayAttribute(
          'data-testid',
          headerTestIdEl?.getAttribute('data-testid') ?? '',
          headerTestIdEl ?? undefined,
        ),
      ).toBe('********');
      expect(
        maskReplayAttribute(
          'data-testid',
          sectionTestIdEl?.getAttribute('data-testid') ?? '',
          sectionTestIdEl ?? undefined,
        ),
      ).toBe('********');
      expect(
        maskReplayAttribute(
          'data-testid',
          staticRowEl?.getAttribute('data-testid') ?? '',
          staticRowEl ?? undefined,
        ),
      ).toBe('worktree-row');

      for (const el of Array.from(container.querySelectorAll('*'))) {
        for (const attr of Array.from(el.attributes)) {
          const masked = maskReplayAttribute(attr.name, attr.value, el);
          expect(masked).not.toContain(MAC);
          expect(masked).not.toContain('secret-repo');
          expect(masked).not.toContain('secret-task');
          expect(masked).not.toContain('secret-branch');
        }
      }
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('keeps the fallback status row visible when a reconnecting peer only has tasks in collapsed projects or hidden tasks', async () => {
    const fake = fakeApi(() => Promise.resolve(macSnapshot()));
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    await act(async () => {
      fake.state(MAC, { status: 'connecting' });
      await settle();
    });

    const pairedWorkspaceId = `computer-${MAC}:shop`;
    const pairedWorktreeId = `computer-${MAC}:fix-upload`;
    const expandedVisible = collectVisiblePairedDeviceIds({
      workspaces: [
        {
          localId: pairedWorkspaceId,
          name: 'shop',
          type: 'single-repo',
          order: 0,
          collapsed: false,
        },
      ],
      pairedWorktrees: [
        {
          localId: pairedWorktreeId,
          workspaceLocalId: pairedWorkspaceId,
          branch: 'fix-upload',
          order: 0,
        },
      ],
      hiddenWorkspaceIds: [],
      matchesWorkspaceContext: () => true,
    });
    expect(expandedVisible.has(MAC)).toBe(true);

    const collapsedVisible = collectVisiblePairedDeviceIds({
      workspaces: [
        {
          localId: pairedWorkspaceId,
          name: 'shop',
          type: 'single-repo',
          order: 0,
          collapsed: true,
        },
      ],
      pairedWorktrees: [
        {
          localId: pairedWorktreeId,
          workspaceLocalId: pairedWorkspaceId,
          branch: 'fix-upload',
          order: 0,
        },
      ],
      hiddenWorkspaceIds: [],
      matchesWorkspaceContext: () => true,
    });
    expect(collapsedVisible.has(MAC)).toBe(false);

    const hiddenTaskVisible = collectVisiblePairedDeviceIds({
      workspaces: [
        {
          localId: pairedWorkspaceId,
          name: 'shop',
          type: 'single-repo',
          order: 0,
          collapsed: false,
        },
      ],
      pairedWorktrees: [
        {
          localId: pairedWorktreeId,
          workspaceLocalId: pairedWorkspaceId,
          branch: 'fix-upload',
          hidden: true,
          order: 0,
        },
      ],
      hiddenWorkspaceIds: [],
      matchesWorkspaceContext: () => true,
    });
    expect(hiddenTaskVisible.has(MAC)).toBe(false);

    function LiveCollapsedStatusProbe(): JSX.Element {
      const pairedRows = usePairedSidebarRows();
      const visible = collectVisiblePairedDeviceIds({
        workspaces: pairedRows.workspaces,
        pairedWorktrees: pairedRows.worktrees,
        hiddenWorkspaceIds: [],
        matchesWorkspaceContext: () => true,
      });
      return <PairedComputerStatusRows visibleDeviceIds={visible} />;
    }

    const secondPairedWorkspaceId = `computer-${MAC}:docs-remote`;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        setPairedProjectCollapsed(pairedWorkspaceId, false);
        setPairedProjectCollapsed(secondPairedWorkspaceId, false);
        root.render(<LiveCollapsedStatusProbe />);
      });
      expect(container.textContent).toBe('');

      // Collapsing only one project leaves the peer's other project visible.
      act(() => {
        setPairedProjectCollapsed(pairedWorkspaceId, true);
      });
      expect(container.textContent).toBe('');

      // Collapsing all projects containing the peer's tasks reveals the fallback status row.
      act(() => {
        setPairedProjectCollapsed(secondPairedWorkspaceId, true);
      });
      expect(container.textContent).toContain('MacBook Pro');
      expect(container.textContent).toContain('Connecting…');

      act(() => {
        setPairedProjectCollapsed(pairedWorkspaceId, false);
        setPairedProjectCollapsed(secondPairedWorkspaceId, false);
      });
      expect(container.textContent).toBe('');

      act(() => {
        root.render(
          <PairedComputerStatusRows visibleDeviceIds={hiddenTaskVisible} />,
        );
      });
      expect(container.textContent).toContain('MacBook Pro');
      expect(container.textContent).toContain('Connecting…');
    } finally {
      act(() => {
        setPairedProjectCollapsed(pairedWorkspaceId, false);
        setPairedProjectCollapsed(secondPairedWorkspaceId, false);
        root.unmount();
      });
      container.remove();
    }
  });

  it('keeps previously confirmed pending approvals when a subsequent approval read times out without overflow', async () => {
    let approvalCall = 0;
    const fake = fakeApi();
    fake.api.invoke = (_deviceId, channel): Promise<unknown> => {
      if (channel === 'approval:pending-requests') {
        approvalCall += 1;
        if (approvalCall === 1) {
          return Promise.resolve([
            { requestId: 'r-1', projectId: 'shop', worktreeId: 'fix-upload' },
          ]);
        }
        return new Promise(() => undefined);
      }
      return Promise.resolve(macSnapshot());
    };
    const onError = jest.fn();
    follower = new PairedComputersSidebarFollower(fake.api, onError, {
      approvalReadTimeoutMs: 25,
    });
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.toolApprovals,
    ).toEqual(new Set([pairedTaskKey('shop', 'fix-upload')]));

    // Trigger a second read whose approval RPC hangs past the timeout.
    fake.update(MAC, { type: 'reconnected' });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(approvalCall).toBe(2);
    expect(
      onError.mock.calls.some(
        ([err]: [unknown]) =>
          err instanceof Error &&
          err.message.includes('Timed out reading pending approvals'),
      ),
    ).toBe(true);
    expect(
      pairedSidebarStore.getState().computers.get(MAC)?.toolApprovals,
    ).toEqual(new Set([pairedTaskKey('shop', 'fix-upload')]));
  });

  it('preserves the running workflow indicator alongside pending tool approval instead of showing generic Working', async () => {
    const fake = fakeApi();
    fake.api.invoke = (_deviceId, channel): Promise<unknown> =>
      Promise.resolve(
        channel === 'approval:pending-requests'
          ? [{ requestId: 'r-1', projectId: 'shop', worktreeId: 'fix-upload' }]
          : macSnapshot({
              isStreaming: true,
              isRunningRun: true,
              pipelineStatus: 'running',
            }),
      );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    const pairedWorkspaceId = `computer-${MAC}:shop`;
    const pairedWorktreeId = `computer-${MAC}:fix-upload`;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: pairedWorkspaceId,
                  name: 'storefront',
                  type: 'single-repo',
                  order: 0,
                },
              ],
              worktrees: [
                {
                  localId: pairedWorktreeId,
                  workspaceLocalId: pairedWorkspaceId,
                  branch: 'fix-upload',
                  order: 0,
                },
              ],
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            useWorktreeRowOverrides={usePairedWorktreeRowOverrides}
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });

      expect(
        container.querySelector('[aria-label="Workflow running"]'),
      ).not.toBeNull();
      expect(container.querySelector('[aria-label="Working"]')).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('keeps the fallback status row visible when the Projects section is collapsed or a paired project is paginated out of view', async () => {
    const fake = fakeApi(() => Promise.resolve(macSnapshot()));
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    await act(async () => {
      fake.state(MAC, { status: 'connecting' });
      await settle();
    });

    const pairedWorkspaceId = `computer-${MAC}:shop`;
    const pairedWorktreeId = `computer-${MAC}:fix-upload`;

    // 1) Projects section collapse via SidebarSurface.
    function CollapsibleProjectsHarness(): JSX.Element {
      const [renderedIds, setRenderedIds] =
        useState<ReadonlySet<string> | null>(null);
      const workspaces = [
        {
          localId: pairedWorkspaceId,
          name: 'storefront',
          type: 'single-repo' as const,
          order: 0,
        },
      ];
      const pairedWorktrees = [
        {
          localId: pairedWorktreeId,
          workspaceLocalId: pairedWorkspaceId,
          branch: 'fix-upload',
          order: 0,
        },
      ];
      const visible = collectVisiblePairedDeviceIds({
        workspaces,
        pairedWorktrees,
        hiddenWorkspaceIds: [],
        renderedWorktreeKeys: renderedIds ?? undefined,
        matchesWorkspaceContext: () => true,
      });
      return (
        <SidebarSurface
          variant="drawer"
          chrome="navigation-only"
          workspacesSectionCollapsible
          contentState="ready"
          capabilities={DESKTOP}
          capabilitiesFor={(): CanopyCapabilities =>
            pairedSidebarRowCapabilities(DESKTOP)
          }
          snapshot={{
            workspaces,
            worktrees: pairedWorktrees,
            standaloneChats: [],
          }}
          selection={null}
          onSelect={(): void => undefined}
          onRenderedWorktreeKeysChange={setRenderedIds}
          testIds={{
            workspacesSection: 'sidebar-section-code',
            workspacesSectionToggle: 'sidebar-section-code-toggle',
          }}
          additionalRows={
            <PairedComputerStatusRows visibleDeviceIds={visible} />
          }
        />
      );
    }

    const collapseContainer = document.createElement('div');
    document.body.appendChild(collapseContainer);
    const collapseRoot: Root = createRoot(collapseContainer);
    try {
      act(() => {
        collapseRoot.render(<CollapsibleProjectsHarness />);
      });
      expect(
        collapseContainer.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        ),
      ).toBeNull();

      const sectionToggle = collapseContainer.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-section-code-toggle"]',
      );
      expect(sectionToggle).not.toBeNull();
      act(() => {
        sectionToggle?.click();
      });
      const statusRow = collapseContainer.querySelector(
        '[data-testid="sidebar-paired-computer-status"]',
      );
      expect(statusRow?.textContent).toContain('MacBook Pro');
      expect(statusRow?.textContent).toContain('Connecting…');
    } finally {
      act(() => {
        collapseRoot.unmount();
      });
      collapseContainer.remove();
    }

    // 2) Pagination hiding the paired project past page 1.
    function PaginatedProjectsHarness(): JSX.Element {
      const [renderedIds, setRenderedIds] =
        useState<ReadonlySet<string> | null>(null);
      const workspaces = [
        ...Array.from({ length: 10 }, (_, index) => ({
          localId: `local-proj-${index}`,
          name: `Local ${index}`,
          type: 'single-repo' as const,
          order: index,
        })),
        {
          localId: pairedWorkspaceId,
          name: 'storefront',
          type: 'single-repo' as const,
          order: 10,
        },
      ];
      const pairedWorktrees = [
        {
          localId: pairedWorktreeId,
          workspaceLocalId: pairedWorkspaceId,
          branch: 'fix-upload',
          order: 0,
        },
      ];
      const visible = collectVisiblePairedDeviceIds({
        workspaces,
        pairedWorktrees,
        hiddenWorkspaceIds: [],
        renderedWorktreeKeys: renderedIds ?? undefined,
        matchesWorkspaceContext: () => true,
      });
      return (
        <>
          <WorkspacesSidebarSections
            paginateProjects
            state={{ workspaces, worktrees: pairedWorktrees }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
            onRenderedWorktreeKeysChange={setRenderedIds}
          />
          <PairedComputerStatusRows visibleDeviceIds={visible} />
        </>
      );
    }

    const pageContainer = document.createElement('div');
    document.body.appendChild(pageContainer);
    const pageRoot: Root = createRoot(pageContainer);
    try {
      act(() => {
        pageRoot.render(<PaginatedProjectsHarness />);
      });
      const pagedStatus = pageContainer.querySelector(
        '[data-testid="sidebar-paired-computer-status"]',
      );
      expect(pagedStatus?.textContent).toContain('MacBook Pro');
      expect(pagedStatus?.textContent).toContain('Connecting…');

      const showMore = pageContainer.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-projects-show-more"]',
      );
      expect(showMore).not.toBeNull();
      act(() => {
        showMore?.click();
      });
      expect(
        pageContainer.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        ),
      ).toBeNull();
    } finally {
      act(() => {
        pageRoot.unmount();
      });
      pageContainer.remove();
    }
  });

  it("removes the fallback status row when a reconnecting peer's Hidden tasks disclosure is expanded and restores it when closed", async () => {
    const fake = fakeApi(() =>
      Promise.resolve({
        workspaces: [
          { localId: 'shop', name: 'storefront', type: 'single-repo' },
        ],
        worktrees: [
          {
            localId: 'fix-upload',
            workspaceLocalId: 'shop',
            branch: 'fix-upload',
            hidden: true,
            order: 0,
          },
        ],
      }),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    await act(async () => {
      fake.state(MAC, { status: 'connecting' });
      await settle();
    });

    const pairedWorkspaceId = `computer-${MAC}:shop`;
    const pairedWorktreeId = `computer-${MAC}:fix-upload`;

    function HiddenDisclosureHarness(): JSX.Element {
      const [renderedKeys, setRenderedKeys] =
        useState<ReadonlySet<string> | null>(null);
      const workspaces = [
        {
          localId: pairedWorkspaceId,
          name: 'storefront',
          type: 'single-repo' as const,
          order: 0,
        },
      ];
      const pairedWorktrees = [
        {
          localId: pairedWorktreeId,
          workspaceLocalId: pairedWorkspaceId,
          branch: 'fix-upload',
          hidden: true,
          order: 0,
        },
      ];
      const visible = collectVisiblePairedDeviceIds({
        workspaces,
        pairedWorktrees,
        hiddenWorkspaceIds: [],
        renderedWorktreeKeys: renderedKeys ?? undefined,
        matchesWorkspaceContext: () => true,
      });
      return (
        <>
          <WorkspacesSidebarSections
            state={{ workspaces, worktrees: pairedWorktrees }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            useWorktreeRowOverrides={usePairedWorktreeRowOverrides}
            hiddenWorktreesPlacement={() => 'inline'}
            testIds={{
              hiddenWorktreesToggle: (workspaceId) =>
                `hidden-worktrees-toggle-${workspaceId}`,
            }}
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
            onRenderedWorktreeKeysChange={setRenderedKeys}
          />
          <PairedComputerStatusRows visibleDeviceIds={visible} />
        </>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(<HiddenDisclosureHarness />);
      });
      // Closed disclosure: task row is not rendered, fallback status row shows.
      expect(
        container.querySelector(`[data-worktree-id="${pairedWorktreeId}"]`),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        )?.textContent,
      ).toContain('Connecting…');

      // Expanding Hidden tasks shows the task row and removes the duplicate fallback row.
      const toggle = container.querySelector<HTMLButtonElement>(
        `[data-testid="hidden-worktrees-toggle-${pairedWorkspaceId}"]`,
      );
      expect(toggle).not.toBeNull();
      act(() => {
        toggle?.click();
      });
      expect(
        container.querySelector(`[data-worktree-id="${pairedWorktreeId}"]`),
      ).not.toBeNull();
      expect(
        container.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        ),
      ).toBeNull();

      // Closing Hidden tasks hides the task row and brings the fallback row back.
      act(() => {
        toggle?.click();
      });
      expect(
        container.querySelector(`[data-worktree-id="${pairedWorktreeId}"]`),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        )?.textContent,
      ).toContain('Connecting…');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("updates a paired row's workflow badge live when snapshot-stale pushes follow workflow status changes without a reconnect", async () => {
    let currentPipelineStatus: 'running' | 'paused' | undefined;
    const fake = fakeApi(() =>
      Promise.resolve(
        macSnapshot(
          currentPipelineStatus === undefined
            ? {}
            : { pipelineStatus: currentPipelineStatus },
        ),
      ),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    const pairedWorkspaceId = `computer-${MAC}:shop`;
    const pairedWorktreeId = `computer-${MAC}:fix-upload`;
    const renderPipelinePopover = jest.fn(() => (
      <div data-testid="local-pipeline-popover">No workflow details</div>
    ));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: pairedWorkspaceId,
                  name: 'storefront',
                  type: 'single-repo',
                  order: 0,
                },
              ],
              worktrees: [
                {
                  localId: pairedWorktreeId,
                  workspaceLocalId: pairedWorkspaceId,
                  branch: 'fix-upload',
                  order: 0,
                },
              ],
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            useWorktreeRowOverrides={usePairedWorktreeRowOverrides}
            renderPipelinePopover={renderPipelinePopover}
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
      expect(
        container.querySelector('[aria-label="Workflow running"]'),
      ).toBeNull();

      // Workflow starts on peer -> stale push refreshes badge to running.
      currentPipelineStatus = 'running';
      await act(async () => {
        fake.update(MAC, {
          type: 'push',
          channel: 'desktop:session-snapshot-stale',
          args: [],
        });
        await settle();
      });
      const runningBadge = container.querySelector(
        '[aria-label="Workflow running"]',
      );
      expect(runningBadge).not.toBeNull();
      act(() => {
        runningBadge?.dispatchEvent(
          new MouseEvent('mouseover', { bubbles: true }),
        );
        runningBadge?.dispatchEvent(
          new FocusEvent('focusin', { bubbles: true }),
        );
      });
      expect(renderPipelinePopover).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="local-pipeline-popover"]'),
      ).toBeNull();

      // Workflow pauses on peer -> stale push refreshes badge to paused.
      currentPipelineStatus = 'paused';
      await act(async () => {
        fake.update(MAC, {
          type: 'push',
          channel: 'desktop:session-snapshot-stale',
          args: [],
        });
        await settle();
      });
      const pausedBadge = container.querySelector(
        '[aria-label="Workflow paused"]',
      );
      expect(pausedBadge).not.toBeNull();
      act(() => {
        pausedBadge?.dispatchEvent(
          new MouseEvent('mouseover', { bubbles: true }),
        );
        pausedBadge?.dispatchEvent(
          new FocusEvent('focusin', { bubbles: true }),
        );
      });
      expect(renderPipelinePopover).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="local-pipeline-popover"]'),
      ).toBeNull();

      // Workflow finishes on peer -> stale push clears workflow badge.
      currentPipelineStatus = undefined;
      await act(async () => {
        fake.update(MAC, {
          type: 'push',
          channel: 'desktop:session-snapshot-stale',
          args: [],
        });
        await settle();
      });
      expect(
        container.querySelector('[aria-label="Workflow running"]'),
      ).toBeNull();
      expect(
        container.querySelector('[aria-label="Workflow paused"]'),
      ).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('masks paired project and computer names in PostHog click autocapture events from rendered headers', () => {
    const projectName = 'Secret Project';
    const computerName = "Nick's Mac";
    const displayName = `${projectName} on ${computerName}`;
    const pairedWorkspaceId = `computer-${MAC}:secret`;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspaceSectionHeader
            name={displayName}
            workspaceType="single-repo"
            worktreeCount={2}
            collapsed={false}
            onToggleCollapse={(): void => undefined}
            onSettings={(): void => undefined}
            onDelete={(): void => undefined}
            dataTestId={`sidebar-project-${pairedWorkspaceId}`}
          />,
        );
      });

      const collapseButton = container.querySelector<HTMLButtonElement>(
        `button[aria-label*="Collapse ${displayName}"]`,
      );
      expect(collapseButton).not.toBeNull();

      // Build PostHog's innermost-first $elements chain from the rendered DOM.
      const elements: Record<string, unknown>[] = [];
      for (
        let node: Element | null = collapseButton;
        node && node !== document.body;
        node = node.parentElement
      ) {
        const entry: Record<string, unknown> = {
          tag_name: node.tagName.toLowerCase(),
        };
        for (const attr of Array.from(node.attributes)) {
          entry[`attr__${attr.name}`] = attr.value;
        }
        if (node === collapseButton) {
          entry.$el_text = node.textContent ?? '';
        }
        elements.push(entry);
      }

      for (const eventName of ['$autocapture', '$rageclick', '$dead_click']) {
        const sanitized = sanitizePostHogEvent({
          event: eventName,
          properties: {
            $event_type: 'click',
            $el_text: collapseButton?.textContent ?? '',
            $elements: elements,
          },
        });
        expect(sanitized).not.toBeNull();
        const serialized = JSON.stringify(sanitized);
        expect(serialized).not.toContain(projectName);
        expect(serialized).not.toContain(computerName);
        expect(serialized).not.toContain(MAC);
        const sanitizedElements = sanitized?.properties?.$elements;
        expect(sanitizedElements?.[0]?.['attr__aria-label']).toBe('********');
      }

      // String-only $elements_chain payloads that omit $elements fail closed.
      const stringOnly = sanitizePostHogEvent({
        event: '$autocapture',
        properties: {
          $event_type: 'click',
          $el_text: displayName,
          'attr__aria-label': `Collapse ${displayName}`,
          $elements_chain: `button.focus-ring:aria-label="Collapse ${displayName}";div.ph-mask`,
        },
      });
      const stringOnlySerialized = JSON.stringify(stringOnly);
      expect(stringOnlySerialized).not.toContain(projectName);
      expect(stringOnlySerialized).not.toContain(computerName);
      expect(stringOnly?.properties?.$elements_chain).toBeUndefined();
      expect(stringOnly?.properties?.['attr__aria-label']).toBe('********');

      // Clicks outside a masked subtree keep ordinary button labels intact.
      const unmasked = sanitizePostHogEvent({
        event: '$autocapture',
        properties: {
          $event_type: 'click',
          $el_text: 'Open settings',
          $elements: [
            {
              tag_name: 'button',
              'attr__aria-label': 'Open settings',
              $el_text: 'Open settings',
            },
            { tag_name: 'div', attr__class: 'toolbar' },
          ],
        },
      });
      const unmaskedElements = unmasked?.properties?.$elements;
      expect(unmaskedElements?.[0]?.['attr__aria-label']).toBe('Open settings');
      expect(unmaskedElements?.[0]?.$el_text).toBe('Open settings');
      expect(unmasked?.properties?.$el_text).toBe('Open settings');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('does not show a duplicate Connecting status row when a reconnecting peer task is revealed by showing Hidden projects', async () => {
    const fake = fakeApi();
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    fake.state(MAC, { status: 'connecting' });

    const pairedWorkspaceId = `computer-${MAC}:shop`;
    const pairedWorktreeId = `computer-${MAC}:fix-upload`;

    function HiddenProjectsHarness(): JSX.Element {
      const [renderedKeys, setRenderedKeys] =
        useState<ReadonlySet<string> | null>(null);
      const workspaces = [
        {
          localId: 'local-visible',
          name: 'visible-repo',
          type: 'single-repo' as const,
          order: 0,
        },
        {
          localId: pairedWorkspaceId,
          name: 'storefront',
          type: 'single-repo' as const,
          order: 1,
          hidden: true,
        },
      ];
      const pairedWorktrees = [
        {
          localId: pairedWorktreeId,
          workspaceLocalId: pairedWorkspaceId,
          branch: 'fix-upload',
          order: 0,
        },
      ];
      const visible = collectVisiblePairedDeviceIds({
        workspaces,
        pairedWorktrees,
        hiddenWorkspaceIds: [pairedWorkspaceId],
        renderedWorktreeKeys: renderedKeys ?? undefined,
        matchesWorkspaceContext: () => true,
      });
      return (
        // The production surface, so the Show choice goes through the
        // Projects menu it owns.
        <SidebarSurface
          variant="drawer"
          chrome="navigation-only"
          contentState="ready"
          capabilities={DESKTOP}
          capabilitiesFor={(): CanopyCapabilities =>
            pairedSidebarRowCapabilities(DESKTOP)
          }
          useWorktreeRowOverrides={usePairedWorktreeRowOverrides}
          snapshot={{
            workspaces,
            worktrees: pairedWorktrees,
            standaloneChats: [],
          }}
          selection={null}
          onSelect={(): void => undefined}
          onCreateWorktree={(): Promise<undefined> =>
            Promise.resolve(undefined)
          }
          onRenderedWorktreeKeysChange={setRenderedKeys}
          additionalRows={
            <PairedComputerStatusRows visibleDeviceIds={visible} />
          }
        />
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(<HiddenProjectsHarness />);
      });
      // Showing All projects: task row hidden, fallback Connecting row visible.
      expect(
        container.querySelector(`[data-worktree-id="${pairedWorktreeId}"]`),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        )?.textContent,
      ).toContain('Connecting…');

      // Projects -> Show -> Hidden, through the production Projects menu.
      const showView = (view: 'all' | 'hidden'): void => {
        const menu = document.querySelector<HTMLElement>(
          '[data-testid="remote-control-workspaces-menu"]',
        );
        expect(menu).not.toBeNull();
        act(() => {
          menu?.click();
        });
        const choice = document.querySelector<HTMLElement>(
          `[data-testid="sidebar-projects-view-${view}"]`,
        );
        expect(choice).not.toBeNull();
        act(() => {
          choice?.click();
        });
      };
      // Showing Hidden projects renders the task row and removes the duplicate fallback row.
      showView('hidden');
      expect(
        container.querySelector(`[data-worktree-id="${pairedWorktreeId}"]`),
      ).not.toBeNull();
      expect(
        container.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        ),
      ).toBeNull();

      // Showing All projects again restores the fallback Connecting row.
      showView('all');
      expect(
        container.querySelector(`[data-worktree-id="${pairedWorktreeId}"]`),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-testid="sidebar-paired-computer-status"]',
        )?.textContent,
      ).toContain('Connecting…');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('keeps a deferred local project with visible paired tasks in the main Projects section while keeping explicitly hidden projects hidden', async () => {
    const fake = fakeApi(() => Promise.resolve(macSnapshot()));
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    const emptyDeferredStorefront: SingleRepoSidebarItem = {
      ...LOCAL_STOREFRONT,
      alwaysShow: false,
      worktrees: [],
    };
    const buildRows = createPairedSidebarRowsBuilder(createProjectGrouper());
    const paired = buildRows({
      localProjects: [emptyDeferredStorefront],
      localFacts: null,
      accountId: null,
      computers: pairedSidebarStore.getState().structures,
    });

    // Paired task grouped into the empty deferred local project prevents auto-hiding.
    const deferredEmpty = selectDeferredEmptyWorkspaceIds(
      [emptyDeferredStorefront],
      paired.worktrees,
    );
    expect(deferredEmpty.has('storefront')).toBe(false);

    const combined = appendPairedSidebarRows(
      {
        workspaces: [
          {
            localId: 'storefront',
            name: 'storefront',
            type: 'single-repo' as const,
            order: 0,
            alwaysShow: false,
            ...(deferredEmpty.has('storefront') ? { hidden: true } : {}),
          },
        ],
        worktrees: [],
      },
      paired,
    );
    const partitions = partitionWorkspaces(
      combined.workspaces,
      combined.worktrees,
    );
    expect(partitions.visible.map((w) => w.localId)).toContain('storefront');
    expect(partitions.hidden.map((w) => w.localId)).not.toContain('storefront');

    // Explicitly hidden projects remain hidden even when they hold visible paired tasks.
    const explicitlyHiddenPartitions = partitionWorkspaces(
      combined.workspaces.map((w) =>
        w.localId === 'storefront' ? { ...w, hidden: true } : w,
      ),
      combined.worktrees,
    );
    expect(
      explicitlyHiddenPartitions.visible.map((w) => w.localId),
    ).not.toContain('storefront');
    expect(explicitlyHiddenPartitions.hidden.map((w) => w.localId)).toContain(
      'storefront',
    );
  });

  it('renders a snapshot-backed paused badge through desktop row overrides and hydrates its popover details on open', async () => {
    const {
      resetDesktopRowLiveKeys,
      setDesktopRowLiveKeys,
      useDesktopWorktreeRowOverrides,
    } = await import('@/components/sidebar/desktopWorktreeRowOverrides');
    const {
      readDesktopPipelinePopoverEntries,
      subscribeDesktopPipelinePopoverEntries,
    } = await import('@/components/sidebar/DesktopSharedSidebarHost');
    const { SidebarPipelineStatusPopover } =
      await import('@canopy/ui-app/code/shell/SidebarPipelineStatusPopover');
    const { usePipelineRunsStore } = await import('@/stores/pipelineRunsStore');

    const key = 'storefront/csv-export';
    const baseKeys = {
      statusByKey: new Map([[key, 'idle' as const]]),
      streaming: new Set<string>(),
      awaitingApproval: new Set<string>(),
      pendingQuestion: new Set<string>(),
      toolApproval: new Set<string>(),
      unread: new Set<string>(),
      pipelineRunning: new Set<string>(),
      pipelineUnseen: new Set<string>(),
      pipelineUnseenFailed: new Set<string>(),
      pipelinePaused: new Set<string>(),
      backgroundTasks: new Map<string, number>(),
    };

    const previousPipelines = window.pipelines;
    const listExecutionsMock = jest.fn().mockResolvedValue({
      success: true,
      data: [
        {
          id: 'exec-restored-pause-1',
          pipeline_id: 'deploy-check',
          pipeline_name: 'Deploy Check',
          status: 'paused',
          started_at: '2026-11-26T00:00:00.000Z',
          cwd: '/repos/storefront/csv-export',
          project_id: 'storefront',
          worktree_id: 'csv-export',
        },
      ],
    });
    const listAdvisorSnapshotsMock = jest.fn().mockResolvedValue({
      success: true,
      data: {},
    });
    Object.defineProperty(window, 'pipelines', {
      configurable: true,
      writable: true,
      value: {
        ...(previousPipelines ?? {}),
        listExecutions: listExecutionsMock,
        listAdvisorSnapshots: listAdvisorSnapshotsMock,
      },
    });

    usePipelineRunsStore.setState({
      pipelineSummariesByWorktree: {},
      pausedExecutionsByWorktree: {},
      runningExecutionsByWorktree: {},
      unseenPipelineWorktreeKeys: new Set<string>(),
      unseenFailedPipelineWorktreeKeys: new Set<string>(),
      isHydratingGlobalPipelineStatuses: false,
      hasHydratedGlobalPipelineStatuses: true,
    });
    // Renderer only knows an unseen completion; snapshot carries the restored pause.
    setDesktopRowLiveKeys({
      ...baseKeys,
      pipelineUnseen: new Set([key]),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: 'storefront',
                  name: 'storefront',
                  type: 'single-repo',
                  order: 0,
                },
              ],
              worktrees: [
                {
                  localId: 'csv-export',
                  workspaceLocalId: 'storefront',
                  branch: 'csv-export',
                  order: 0,
                  pipelineStatus: 'paused',
                },
              ],
            }}
            capabilities={DESKTOP}
            useWorktreeRowOverrides={useDesktopWorktreeRowOverrides}
            renderPipelinePopover={({
              worktree,
              workspace,
              anchorRect,
              pipelineStatus,
              popoverListId,
            }) =>
              pipelineStatus && anchorRect ? (
                <SidebarPipelineStatusPopover
                  anchorRect={anchorRect}
                  worktreeLocalId={worktree.localId}
                  workspaceLocalId={workspace.localId}
                  getEntries={readDesktopPipelinePopoverEntries}
                  subscribeEntries={subscribeDesktopPipelinePopoverEntries}
                  status={pipelineStatus}
                  listId={popoverListId}
                />
              ) : null
            }
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });

      // Production hook merges snapshot paused above renderer-only unseen.
      const pausedBadge = container.querySelector<HTMLElement>(
        '[aria-label="Workflow paused"]',
      );
      expect(pausedBadge).not.toBeNull();

      // Focusing the snapshot-backed paused badge opens the popover and
      // hydrates workflow details on demand instead of showing "No workflow details".
      await act(async () => {
        pausedBadge?.dispatchEvent(
          new FocusEvent('focusin', { bubbles: true }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      await settle();

      expect(listExecutionsMock).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain('Deploy Check');
      expect(document.body.textContent).not.toContain('No workflow details');

      // Renderer unseen-failure and running still outrank snapshot paused.
      act(() => {
        setDesktopRowLiveKeys({
          ...baseKeys,
          pipelineUnseenFailed: new Set([key]),
        });
      });
      expect(
        container.querySelector('[aria-label="Workflow failed"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[aria-label="Workflow paused"]'),
      ).toBeNull();

      act(() => {
        setDesktopRowLiveKeys({
          ...baseKeys,
          pipelineRunning: new Set([key]),
        });
      });
      expect(
        container.querySelector('[aria-label="Workflow running"]'),
      ).not.toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
      resetDesktopRowLiveKeys();
      Object.defineProperty(window, 'pipelines', {
        configurable: true,
        writable: true,
        value: previousPipelines,
      });
    }
  });
});

describe("a paired computer's sidebar groups and pins in the main window (CAN-8093)", () => {
  /** The MacBook's snapshot with its groups and a pinned task. */
  function organizedSnapshot(): Record<string, unknown> {
    const base = macSnapshot();
    const workspaces = (base.workspaces as Record<string, unknown>[]).map(
      (workspace) =>
        workspace.localId === 'shop'
          ? {
              ...workspace,
              itemGroups: [
                {
                  id: 'grp-release',
                  name: 'Release',
                  color: 'categorical-2',
                  collapsed: false,
                  // One task it lists, one it doesn't, and many ids a
                  // misbehaving computer could send that name no task.
                  memberIds: [
                    'fix-upload',
                    'gone-task',
                    ...Array.from(
                      { length: 5000 },
                      (_, index) => `ghost-${index}`,
                    ),
                  ],
                },
              ],
            }
          : workspace.localId === 'docs-remote'
            ? {
                ...workspace,
                itemGroups: [
                  {
                    id: 'grp-docs',
                    name: 'Docs work',
                    color: 'categorical-4',
                    collapsed: true,
                    memberIds: ['search'],
                  },
                ],
              }
            : workspace,
    );
    return {
      ...base,
      workspaces,
      worktrees: [
        ...(base.worktrees as Record<string, unknown>[]),
        {
          localId: 'hotfix',
          workspaceLocalId: 'shop',
          branch: 'hotfix',
          order: 1,
          pinned: true,
        },
        // Stacked under a grouped task there by branch. The snapshot's stack
        // parent isn't the stack that computer shows, so it lists after the
        // group here rather than hidden in it.
        {
          localId: 'upload-retry',
          workspaceLocalId: 'shop',
          branch: 'upload-retry',
          order: 2,
          branchGroupingParentWorktreeId: 'fix-upload',
        },
      ],
    };
  }

  it("lists that computer's groups and pins as it has them, qualified to it, after this computer's own groups", async () => {
    const fake = fakeApi(() => Promise.resolve(organizedSnapshot()));
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();

    const build = createPairedSidebarRowsBuilder(createProjectGrouper());
    const rows = rowsFor(build);
    const localGroup = {
      id: 'grp-local',
      name: 'Mine',
      color: 'categorical-1' as const,
      collapsed: false,
      memberIds: ['csv-export'],
    };
    const merged = appendPairedSidebarRows(
      {
        ...LOCAL_SNAPSHOT,
        workspaces: LOCAL_SNAPSHOT.workspaces.map((workspace) =>
          workspace.localId === 'storefront'
            ? { ...workspace, itemGroups: [localGroup] }
            : workspace,
        ),
      },
      rows,
    );

    // A project here keeps its own groups first; the computer's group
    // follows with the same name, color and collapse, its ids qualified, and
    // only the members that are tasks its snapshot lists for that project.
    const storefront = merged.workspaces.find(
      (workspace) => workspace.localId === 'storefront',
    );
    expect(storefront?.itemGroups).toEqual([
      localGroup,
      {
        id: `computer-${MAC}:grp-release`,
        name: 'Release',
        color: 'categorical-2',
        collapsed: false,
        memberIds: [`computer-${MAC}:fix-upload`],
      },
    ]);
    // The row never joins this computer's branch stacks either.
    expect(
      merged.worktrees.find(
        (worktree) => worktree.localId === `computer-${MAC}:upload-retry`,
      ),
    ).not.toHaveProperty('branchGroupingParentWorktreeId');
    // A project only there carries that computer's groups itself.
    expect(
      merged.workspaces.find(
        (workspace) => workspace.localId === `computer-${MAC}:docs-remote`,
      )?.itemGroups,
    ).toEqual([
      {
        id: `computer-${MAC}:grp-docs`,
        name: 'Docs work',
        color: 'categorical-4',
        collapsed: true,
        memberIds: [`computer-${MAC}:search`],
      },
    ]);
    // The pin is that computer's, and leads that computer's rows only.
    const pinned = merged.worktrees.find(
      (worktree) => worktree.localId === `computer-${MAC}:hotfix`,
    );
    expect(pinned).toMatchObject({ pinned: true });
    expect(
      partitionWorktrees(merged.worktrees, 'storefront').visible.map(
        (worktree) => worktree.localId,
      ),
    ).toEqual([
      'csv-export',
      `computer-${MAC}:hotfix`,
      `computer-${MAC}:fix-upload`,
      `computer-${MAC}:upload-retry`,
    ]);

    // An unchanged snapshot keeps the rows; a changed group rebuilds them.
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'desktop:session-snapshot-stale',
        args: [],
      });
      await settle();
    });
    expect(rowsFor(build)).toBe(rows);
    // An unrelated change (a pin) rebuilds the rows but keeps each group
    // that reads the same, so a collapse kept in this window survives.
    fake.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === 'approval:pending-requests') return Promise.resolve([]);
      const next = organizedSnapshot();
      return Promise.resolve({
        ...next,
        worktrees: (next.worktrees as Record<string, unknown>[]).map(
          (worktree) =>
            worktree.localId === 'search'
              ? { ...worktree, pinned: true }
              : worktree,
        ),
      });
    });
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'desktop:session-snapshot-stale',
        args: [],
      });
      await settle();
    });
    const repinned = rowsFor(build);
    expect(repinned).not.toBe(rows);
    expect(repinned.itemGroups.get('storefront')?.[0]).toBe(
      rows.itemGroups.get('storefront')?.[0],
    );
    fake.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === 'approval:pending-requests') return Promise.resolve([]);
      const next = organizedSnapshot();
      const workspaces = (next.workspaces as Record<string, unknown>[]).map(
        (workspace) =>
          workspace.localId === 'shop'
            ? {
                ...workspace,
                itemGroups: [
                  {
                    id: 'grp-release',
                    name: 'Shipped',
                    color: 'categorical-2',
                    collapsed: true,
                    memberIds: ['fix-upload'],
                  },
                ],
              }
            : workspace,
      );
      return Promise.resolve({ ...next, workspaces });
    });
    await act(async () => {
      fake.update(MAC, {
        type: 'push',
        channel: 'desktop:session-snapshot-stale',
        args: [],
      });
      await settle();
    });
    const renamed = rowsFor(build);
    expect(renamed).not.toBe(repinned);
    expect(renamed.itemGroups.get('storefront')).toEqual([
      {
        id: `computer-${MAC}:grp-release`,
        name: 'Shipped',
        color: 'categorical-2',
        collapsed: true,
        memberIds: [`computer-${MAC}:fix-upload`],
      },
    ]);

    // While it reconnects, its groups and pins stay as last seen.
    await act(async () => {
      fake.state(MAC, { status: 'connecting' });
      await settle();
    });
    expect(rowsFor(build).itemGroups.get('storefront')).toEqual(
      renamed.itemGroups.get('storefront'),
    );
    expect(
      rowsFor(build).worktrees.find(
        (worktree) => worktree.localId === `computer-${MAC}:hotfix`,
      ),
    ).toMatchObject({ pinned: true });
  });

  it('lists a group that computer keeps while empty for a project here with none of its tasks', () => {
    const keptOnly = {
      ...NO_PAIRED_SIDEBAR_ROWS,
      itemGroups: new Map([
        [
          'storefront',
          [
            {
              id: `computer-${MAC}:grp-later`,
              name: 'Later',
              color: 'categorical-5' as const,
              collapsed: false,
              keepWhenEmpty: true,
              memberIds: [],
            },
          ],
        ],
      ]),
    };
    const merged = appendPairedSidebarRows(LOCAL_SNAPSHOT, keptOnly);
    expect(
      merged.workspaces.find((workspace) => workspace.localId === 'storefront')
        ?.itemGroups,
    ).toEqual(keptOnly.itemGroups.get('storefront'));
  });

  it("reads a selected paired group's member status once for its header and both pinned copies (CAN-8486)", () => {
    const onlyThere = `computer-${MAC}:docs-remote`;
    const selectedTask = `computer-${MAC}:search`;
    const others = ['index', 'crawl'].map((id) => `computer-${MAC}:${id}`);
    // The desktop rail's pinned-copy hosts, as AppSidebar reserves them.
    const sidebar = document.createElement('div');
    sidebar.dataset['testid'] = 'app-sidebar';
    const hosts = (edge: 'top' | 'bottom'): string =>
      `<div data-sidebar-selected-pin-${edge}>` +
      '<div data-sidebar-selected-pin-part="header"></div>' +
      '<div data-sidebar-selected-pin-part="group-header"></div>' +
      '<div data-sidebar-selected-pin-part="row"></div></div>';
    sidebar.innerHTML = hosts('top') + hosts('bottom');
    const container = document.createElement('div');
    sidebar.appendChild(container);
    document.body.appendChild(sidebar);
    const root: Root = createRoot(container);
    // Each read of a member's live status, as the desktop host subscribes it,
    // counted while mounted.
    const reading = new Map<string, number>();
    function useRowOverrides(
      context: WorktreeRowSlotContext,
    ): WorktreeRowOverrides | undefined {
      const id = context.worktree.localId;
      useEffect(() => {
        reading.set(id, (reading.get(id) ?? 0) + 1);
        return (): void => {
          reading.set(id, (reading.get(id) ?? 0) - 1);
        };
      }, [id]);
      return id === others[0] ? { isStreaming: true } : undefined;
    }
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: onlyThere,
                  name: 'docs on MacBook Pro',
                  type: 'single-repo',
                  order: 0,
                  itemGroups: [
                    {
                      id: `computer-${MAC}:grp-docs`,
                      name: 'Docs work',
                      color: 'categorical-4',
                      collapsed: true,
                      memberIds: [selectedTask, ...others],
                    },
                  ],
                },
              ],
              worktrees: [selectedTask, ...others].map((localId, index) => ({
                localId,
                workspaceLocalId: onlyThere,
                branch: localId.split(':')[1] ?? localId,
                order: 1_000_000_000 + index,
              })),
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            useWorktreeRowOverrides={useRowOverrides}
            selected={{
              kind: 'worktree',
              workspaceLocalId: onlyThere,
              worktreeLocalId: selectedTask,
            }}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
      // The in-flow header and both pinned copies show the group's status...
      const spinners = (): number =>
        sidebar.querySelectorAll('[aria-label="Active work in group"]').length;
      expect(spinners()).toBe(3);
      // ...from one read of each member the rail doesn't show.
      for (const id of others) expect(reading.get(id)).toBe(1);
    } finally {
      act(() => {
        root.unmount();
      });
      sidebar.remove();
    }
  });

  describe("a paired group's live status as members change (CAN-8486)", () => {
    const onlyThere = `computer-${MAC}:docs-remote`;
    const groupId = `computer-${MAC}:grp-docs`;
    const members = ['search', 'index', 'crawl'].map(
      (id) => `computer-${MAC}:${id}`,
    );
    // Each member's live status, published as the desktop host's store does:
    // a change re-renders only the reads subscribed to it.
    const live = new Set<string>();
    const listeners = new Set<() => void>();
    const reads = { count: 0 };
    const subscribe = (listener: () => void): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    };
    function useRowOverrides(
      context: WorktreeRowSlotContext,
    ): WorktreeRowOverrides | undefined {
      const id = context.worktree.localId;
      reads.count += 1;
      const streaming = useSyncExternalStore(subscribe, () => live.has(id));
      return streaming ? { isStreaming: true } : undefined;
    }
    const setStreaming = (id: string, on: boolean): void => {
      act(() => {
        if (on) live.add(id);
        else live.delete(id);
        for (const listener of [...listeners]) listener();
      });
    };
    const render = (root: Root, selectedId?: string): void => {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: onlyThere,
                  name: 'docs on MacBook Pro',
                  type: 'single-repo',
                  order: 0,
                  itemGroups: [
                    {
                      id: groupId,
                      name: 'Docs work',
                      color: 'categorical-4',
                      collapsed: true,
                      memberIds: members,
                    },
                  ],
                },
              ],
              worktrees: members.map((localId, index) => ({
                localId,
                workspaceLocalId: onlyThere,
                branch: localId.split(':')[1] ?? localId,
                order: 1_000_000_000 + index,
              })),
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            useWorktreeRowOverrides={useRowOverrides}
            selected={
              selectedId === undefined
                ? null
                : {
                    kind: 'worktree',
                    workspaceLocalId: onlyThere,
                    worktreeLocalId: selectedId,
                  }
            }
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
    };
    afterEach(() => {
      live.clear();
      listeners.clear();
      reads.count = 0;
    });

    it('re-reads an unselected group no more than develop did when one member starts', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      try {
        render(root);
        reads.count = 0;
        setStreaming(members[1] ?? '', true);
        expect(
          container.querySelectorAll('[aria-label="Active work in group"]')
            .length,
        ).toBe(1);
        // develop ac03ffecf6c, same scenario: the member that changed, then
        // the group's three reads once as its status lands.
        expect(reads.count).toBe(DEVELOP_UNSELECTED_READS);
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });

    it("never shows a selected group's status from before it was expanded and collapsed again", () => {
      const sidebar = document.createElement('div');
      sidebar.dataset['testid'] = 'app-sidebar';
      const hosts = (edge: 'top' | 'bottom'): string =>
        `<div data-sidebar-selected-pin-${edge}>` +
        '<div data-sidebar-selected-pin-part="header"></div>' +
        '<div data-sidebar-selected-pin-part="group-header"></div>' +
        '<div data-sidebar-selected-pin-part="row"></div></div>';
      sidebar.innerHTML = hosts('top') + hosts('bottom');
      const container = document.createElement('div');
      sidebar.appendChild(container);
      document.body.appendChild(sidebar);
      const root: Root = createRoot(container);
      const spinner = '[aria-label="Active work in group"]';
      const toggle = (): void => {
        const button = container.querySelector<HTMLElement>(
          `[data-testid="sidebar-item-group-${groupId}"] [data-testid="sidebar-item-group-toggle"]`,
        );
        if (!button) throw new Error('no toggle');
        act(() => {
          button.click();
        });
      };
      try {
        render(root, members[0]);
        setStreaming(members[1] ?? '', true);
        expect(sidebar.querySelectorAll(spinner).length).toBe(3);
        // Expanded, the header shows no status; the member stops meanwhile.
        toggle();
        expect(sidebar.querySelectorAll(spinner).length).toBe(0);
        setStreaming(members[1] ?? '', false);
        // Collapsed again, no spinner is ever drawn, not even for a commit:
        // one drawn and taken down again shows in the removed nodes.
        const touched: Node[] = [];
        const note = (records: MutationRecord[]): void => {
          for (const record of records)
            touched.push(...record.addedNodes, ...record.removedNodes);
        };
        const observer = new MutationObserver(note);
        observer.observe(sidebar, { childList: true, subtree: true });
        toggle();
        note(observer.takeRecords());
        observer.disconnect();
        expect(
          touched.some(
            (node) =>
              node instanceof Element &&
              (node.matches(spinner) || node.querySelector(spinner) !== null),
          ),
        ).toBe(false);
        expect(sidebar.querySelectorAll(spinner).length).toBe(0);
      } finally {
        act(() => {
          root.unmount();
        });
        sidebar.remove();
      }
    });
  });

  it("pins a paired group's header with its selected row as its list draws it, in both pin hosts, naming that computer nowhere replay records (CAN-8346)", () => {
    const onlyThere = `computer-${MAC}:docs-remote`;
    const pairedTask = `computer-${MAC}:search`;
    const unnamedTask = `computer-${MAC}:crawl`;
    const unnamed = `computer-${MAC}:grp-unnamed`;
    // The desktop rail's pinned-copy hosts, as AppSidebar reserves them.
    const sidebar = document.createElement('div');
    sidebar.dataset['testid'] = 'app-sidebar';
    const hosts = (edge: 'top' | 'bottom'): string =>
      `<div data-sidebar-selected-pin-${edge}>` +
      '<div data-sidebar-selected-pin-part="header"></div>' +
      '<div data-sidebar-selected-pin-part="group-header"></div>' +
      '<div data-sidebar-selected-pin-part="row"></div></div>';
    sidebar.innerHTML = hosts('top') + hosts('bottom');
    const container = document.createElement('div');
    sidebar.appendChild(container);
    document.body.appendChild(sidebar);
    const root: Root = createRoot(container);
    const commands = {
      create: jest.fn(),
      update: jest.fn(),
      ungroup: jest.fn(),
      moveItem: jest.fn(),
      moveGroup: jest.fn(),
    };
    const state: Pick<SessionViewModel, 'workspaces' | 'worktrees'> = {
      workspaces: [
        {
          localId: 'storefront',
          name: 'storefront',
          type: 'single-repo',
          order: 0,
          itemGroups: [
            {
              id: 'grp-local',
              name: 'Mine',
              color: 'categorical-1',
              collapsed: false,
              memberIds: ['csv-export'],
            },
          ],
        },
        {
          localId: onlyThere,
          name: 'docs on MacBook Pro',
          type: 'single-repo',
          order: 1,
          itemGroups: [
            {
              id: `computer-${MAC}:grp-docs`,
              name: 'Docs work',
              color: 'categorical-4',
              collapsed: false,
              memberIds: [pairedTask],
            },
            {
              id: unnamed,
              name: 'Group 2',
              color: 'categorical-3',
              collapsed: false,
              labelHidden: true,
              memberIds: [unnamedTask],
            },
          ],
        },
      ],
      worktrees: [
        {
          localId: 'csv-export',
          workspaceLocalId: 'storefront',
          branch: 'csv-export',
          order: 0,
        },
        {
          localId: pairedTask,
          workspaceLocalId: onlyThere,
          branch: 'search',
          order: 1_000_000_000,
        },
        {
          localId: unnamedTask,
          workspaceLocalId: onlyThere,
          branch: 'crawl',
          order: 1_000_000_001,
        },
      ],
    };
    const select = (
      workspaceLocalId: string,
      worktreeLocalId: string,
      editable = false,
    ): void => {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={state}
            capabilities={DESKTOP}
            capabilitiesFor={(localId): CanopyCapabilities =>
              localId.startsWith('computer-')
                ? pairedSidebarRowCapabilities(DESKTOP, { organize: editable })
                : DESKTOP
            }
            pairedItemGroupCommandsFor={() => (editable ? commands : undefined)}
            useWorktreeRowOverrides={(): undefined => undefined}
            selected={{ kind: 'worktree', workspaceLocalId, worktreeLocalId }}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
    };
    const groupHeaderCopy = (edge: 'top' | 'bottom'): Element | null =>
      sidebar.querySelector(
        `[data-sidebar-selected-pin-${edge}] [data-sidebar-selected-pin-part="group-header"] [data-testid="sidebar-item-group-header-frame-pin-${edge}"]`,
      );
    const inCopy = (edge: 'top' | 'bottom', testId: string): Element | null =>
      groupHeaderCopy(edge)?.querySelector(
        `[data-testid="${testId}-pin-${edge}"]`,
      ) ?? null;
    // Replay records no attribute, pinned or in flow, naming that computer
    // or its group.
    const noReplayAttributeNamesThatComputer = (): void => {
      for (const el of Array.from(sidebar.querySelectorAll('*')))
        for (const attr of Array.from(el.attributes)) {
          const recorded = maskReplayAttribute(attr.name, attr.value, el);
          expect(recorded).not.toContain(MAC);
          expect(recorded).not.toContain('Docs work');
        }
    };
    try {
      // This computer's own group pins its header with the selected row.
      select('storefront', 'csv-export');
      for (const edge of ['top', 'bottom'] as const) {
        expect(groupHeaderCopy(edge)?.textContent).toContain('Mine');
        expect(inCopy(edge, 'sidebar-item-group-menu-trigger')).not.toBeNull();
      }
      // A paired group pins its header too, read-only as its list draws it:
      // no menu, no create.
      select(onlyThere, pairedTask);
      for (const edge of ['top', 'bottom'] as const) {
        expect(groupHeaderCopy(edge)?.textContent).toContain('Docs work');
        expect(inCopy(edge, 'sidebar-item-group-menu-trigger')).toBeNull();
        expect(inCopy(edge, 'sidebar-item-group-create')).toBeNull();
      }
      noReplayAttributeNamesThatComputer();
      // Where its groups can be edited from here, the copy has the list's
      // menu, and still no create.
      select(onlyThere, pairedTask, true);
      for (const edge of ['top', 'bottom'] as const) {
        expect(inCopy(edge, 'sidebar-item-group-menu-trigger')).not.toBeNull();
        expect(inCopy(edge, 'sidebar-item-group-create')).toBeNull();
      }
      noReplayAttributeNamesThatComputer();
      // An expanded hidden-label group has no header to pin; collapsed in
      // this window, it pins the header its list then draws.
      select(onlyThere, unnamedTask);
      for (const edge of ['top', 'bottom'] as const)
        expect(groupHeaderCopy(edge)).toBeNull();
      const rail = container.querySelector<HTMLElement>(
        `[data-testid="sidebar-item-group-${unnamed}"] [data-testid="sidebar-item-group-rail"]`,
      );
      if (!rail) throw new Error('no hidden-label rail');
      act(() => {
        rail.click();
      });
      for (const edge of ['top', 'bottom'] as const) {
        expect(groupHeaderCopy(edge)?.textContent).toContain('1');
        expect(inCopy(edge, 'sidebar-item-group-menu-trigger')).toBeNull();
      }
      noReplayAttributeNamesThatComputer();
    } finally {
      act(() => {
        root.unmount();
      });
      sidebar.remove();
    }
  });

  it("shows a reconnecting computer's status row while its groups, collapsed there or here, hide every task of it, and not once one shows (CAN-8347)", async () => {
    const fake = fakeApi(() => Promise.resolve(macSnapshot()));
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    await act(async () => {
      fake.state(MAC, { status: 'connecting' });
      await settle();
    });
    const onlyThere = `computer-${MAC}:docs-remote`;
    const plans = `computer-${MAC}:grp-plans`;
    const later = `computer-${MAC}:grp-later`;
    const search = `computer-${MAC}:search`;
    const groups = (
      collapsed: boolean,
    ): NonNullable<SessionViewModel['workspaces'][number]['itemGroups']> => [
      {
        id: plans,
        name: 'Plans',
        color: 'categorical-2',
        collapsed,
        memberIds: [search],
      },
      {
        id: later,
        name: 'Later',
        color: 'categorical-3',
        collapsed,
        memberIds: [`computer-${MAC}:index`],
      },
    ];
    // Each as one snapshot would hold it, unchanged across renders.
    const collapsedThere = groups(true);
    const openThere = groups(false);
    // That computer's Plans group gone, Later unchanged.
    const plansGone = openThere.filter((group) => group.id !== plans);
    const worktrees = ['search', 'index'].map((id, index) => ({
      localId: `computer-${MAC}:${id}`,
      workspaceLocalId: onlyThere,
      branch: id,
      order: 1_000_000_000 + index,
    }));
    const commands = {
      create: jest.fn(),
      update: jest.fn(),
      ungroup: jest.fn(),
      moveItem: jest.fn(),
      moveGroup: jest.fn(),
    };
    function Harness({
      itemGroups,
      selectedId,
      editable,
    }: {
      itemGroups: typeof collapsedThere;
      selectedId?: string;
      editable: boolean;
    }): JSX.Element {
      const [rendered, setRendered] = useState<ReadonlySet<string> | null>(
        null,
      );
      const workspaces = [
        {
          localId: onlyThere,
          name: 'docs on MacBook Pro',
          type: 'single-repo' as const,
          order: 0,
          itemGroups,
        },
      ];
      const visible = collectVisiblePairedDeviceIds({
        workspaces,
        pairedWorktrees: worktrees,
        hiddenWorkspaceIds: [],
        renderedWorktreeKeys: rendered ?? undefined,
        matchesWorkspaceContext: () => true,
      });
      return (
        <>
          <WorkspacesSidebarSections
            state={{ workspaces, worktrees }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP, { organize: editable })
            }
            pairedItemGroupCommandsFor={
              editable ? (): typeof commands => commands : undefined
            }
            useWorktreeRowOverrides={(): undefined => undefined}
            selected={
              selectedId === undefined
                ? null
                : {
                    kind: 'worktree',
                    workspaceLocalId: onlyThere,
                    worktreeLocalId: selectedId,
                  }
            }
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
            onRenderedWorktreeKeysChange={setRendered}
            testIds={{ workspaceToggle: () => 'project-toggle' }}
          />
          <PairedComputerStatusRows visibleDeviceIds={visible} />
        </>
      );
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const render = (
      itemGroups: typeof collapsedThere,
      selectedId?: string,
      editable = false,
    ): void => {
      act(() => {
        root.render(
          <Harness
            itemGroups={itemGroups}
            selectedId={selectedId}
            editable={editable}
          />,
        );
      });
    };
    const searchRow = (): Element | null =>
      container.querySelector(`[data-worktree-id="${search}"]`);
    const status = (): string =>
      container.querySelector('[data-testid="sidebar-paired-computer-status"]')
        ?.textContent ?? '';
    const toggle = (id: string): void => {
      const button = container.querySelector<HTMLElement>(
        `[data-testid="sidebar-item-group-${id}"] [data-testid="sidebar-item-group-toggle"]`,
      );
      if (!button) throw new Error(`no toggle for ${id}`);
      act(() => {
        button.click();
      });
    };
    try {
      // Collapsed on that computer, its groups hide every task of it.
      render(collapsedThere);
      expect(status()).toContain('Connecting…');
      // Expanded here, one shows its task; collapsed again, it doesn't.
      toggle(plans);
      expect(status()).toBe('');
      toggle(plans);
      expect(status()).toContain('Connecting…');
      // A collapsed group still shows its selected task.
      render(collapsedThere, search);
      expect(status()).toBe('');
      // Open there and collapsed here, one group at a time.
      render(openThere);
      expect(status()).toBe('');
      toggle(plans);
      expect(status()).toBe('');
      toggle(later);
      expect(status()).toContain('Connecting…');
      toggle(later);
      expect(status()).toBe('');
      // Once its groups can be edited from here, that computer keeps their
      // collapse: the one held here is dropped, and doesn't return when
      // they are read-only again.
      expect(searchRow()).toBeNull();
      render(openThere, undefined, true);
      expect(searchRow()).not.toBeNull();
      render(openThere);
      expect(searchRow()).not.toBeNull();
      // Nor is it kept for a group that goes away: when the group comes back
      // unchanged and read-only, it shows as that computer has it.
      toggle(plans);
      expect(searchRow()).toBeNull();
      render(plansGone);
      expect(searchRow()).not.toBeNull();
      render(openThere);
      expect(searchRow()).not.toBeNull();
      // It is kept while its project is collapsed and reopened.
      toggle(plans);
      const project = (): void => {
        const button = container.querySelector<HTMLElement>(
          '[data-testid="project-toggle"]',
        );
        if (!button) throw new Error('no project toggle');
        act(() => {
          button.click();
        });
      };
      project();
      expect(status()).toContain('Connecting…');
      project();
      expect(searchRow()).toBeNull();
      expect(status()).toBe('');
      expect(commands.update).not.toHaveBeenCalled();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("keeps this computer's own groups collapsing as before: written to its sidebar where it can, else in its own list until the group changes (CAN-8347)", () => {
    const commands = {
      create: jest.fn(),
      update: jest.fn(),
      ungroup: jest.fn(),
      moveItem: jest.fn(),
      moveGroup: jest.fn(),
    };
    type Group = NonNullable<
      SessionViewModel['workspaces'][number]['itemGroups']
    >[number];
    const mine = (collapsed: boolean): Group => ({
      id: 'grp-local',
      name: 'Mine',
      color: 'categorical-1',
      collapsed,
      memberIds: ['csv-export'],
    });
    const open = mine(false);
    const worktrees = [
      {
        localId: 'csv-export',
        workspaceLocalId: 'storefront',
        branch: 'csv-export',
        order: 0,
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const render = (group: Group, editable: boolean): void => {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: 'storefront',
                  name: 'storefront',
                  type: 'single-repo',
                  order: 0,
                  itemGroups: [group],
                },
              ],
              worktrees,
            }}
            capabilities={DESKTOP}
            itemGroupCommandsFor={
              editable ? (): typeof commands => commands : undefined
            }
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
    };
    const row = (): Element | null =>
      container.querySelector('[data-worktree-id="csv-export"]');
    const toggle = (): void => {
      const button = container.querySelector<HTMLElement>(
        '[data-testid="sidebar-item-group-grp-local"] [data-testid="sidebar-item-group-toggle"]',
      );
      if (!button) throw new Error('no toggle');
      act(() => {
        button.click();
      });
    };
    try {
      // Editable: the toggle writes the collapse, and the list shows the
      // group as its sidebar then has it.
      render(open, true);
      toggle();
      expect(commands.update).toHaveBeenCalledWith('grp-local', {
        collapsed: true,
      });
      expect(row()).not.toBeNull();
      render(mine(true), true);
      expect(row()).toBeNull();
      // Read-only: the list collapses it here, across renders of the same
      // group, until that group changes.
      commands.update.mockClear();
      render(open, false);
      expect(row()).not.toBeNull();
      toggle();
      expect(row()).toBeNull();
      render(open, false);
      expect(row()).toBeNull();
      toggle();
      expect(row()).not.toBeNull();
      toggle();
      render(mine(false), false);
      expect(row()).not.toBeNull();
      expect(commands.update).not.toHaveBeenCalled();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("keeps a paired group's name out of click events, collapses a hidden-label group by keyboard, and reserves no status room while idle", () => {
    const onlyThere = `computer-${MAC}:docs-remote`;
    const named = `computer-${MAC}:grp-plans`;
    const hidden = `computer-${MAC}:grp-unnamed`;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: onlyThere,
                  name: 'docs on MacBook Pro',
                  type: 'single-repo',
                  order: 0,
                  itemGroups: [
                    {
                      id: named,
                      name: 'Private plans',
                      color: 'categorical-2',
                      collapsed: true,
                      memberIds: [`computer-${MAC}:search`],
                    },
                    {
                      id: hidden,
                      name: 'Group 2',
                      color: 'categorical-3',
                      collapsed: true,
                      labelHidden: true,
                      memberIds: [
                        `computer-${MAC}:index`,
                        `computer-${MAC}:crawl`,
                      ],
                    },
                  ],
                },
              ],
              worktrees: ['search', 'index', 'crawl'].map((id, index) => ({
                localId: `computer-${MAC}:${id}`,
                workspaceLocalId: onlyThere,
                branch: id,
                order: 1_000_000_000 + index,
              })),
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP)
            }
            // As desktop: live status through the row overrides, idle here.
            useWorktreeRowOverrides={(): undefined => undefined}
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
      const group = (id: string): HTMLElement | null =>
        container.querySelector(`[data-testid="sidebar-item-group-${id}"]`);
      // A click on the disclosure: PostHog's innermost-first $elements chain
      // from the rendered DOM, with the button's own text, as autocapture
      // records it.
      const toggle = group(named)?.querySelector<HTMLElement>(
        '[data-testid="sidebar-item-group-toggle"]',
      );
      if (!toggle) throw new Error('no toggle');
      const elements: Record<string, unknown>[] = [];
      for (
        let node: Element | null = toggle;
        node && node !== document.body;
        node = node.parentElement
      ) {
        const entry: Record<string, unknown> = {
          tag_name: node.tagName.toLowerCase(),
        };
        for (const attr of Array.from(node.attributes))
          entry[`attr__${attr.name}`] = attr.value;
        if (node === toggle) entry.$el_text = node.textContent ?? '';
        elements.push(entry);
      }
      expect(toggle.textContent).toContain('Private plans');
      const clicked = sanitizePostHogEvent({
        event: '$autocapture',
        properties: {
          $event_type: 'click',
          $el_text: toggle.textContent ?? '',
          $elements: elements,
        },
      });
      expect(JSON.stringify(clicked)).not.toContain('Private plans');
      // Idle, the collapsed group's status takes no room: its box is empty
      // and hides itself.
      const statusBox = group(named)?.querySelector('.h-6.w-6');
      expect(statusBox?.childElementCount).toBe(0);
      expect(statusBox?.classList.contains('empty:hidden')).toBe(true);
      // Expanding a hidden-label group from the keyboard removes its header;
      // its rail takes focus and collapses it again.
      const hiddenToggle = group(hidden)?.querySelector<HTMLElement>(
        '[data-testid="sidebar-item-group-toggle"]',
      );
      if (!hiddenToggle) throw new Error('no hidden-label toggle');
      act(() => {
        hiddenToggle.focus();
        hiddenToggle.dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 0 }),
        );
      });
      expect(
        group(hidden)?.querySelector(
          '[data-testid="sidebar-item-group-toggle"]',
        ),
      ).toBeNull();
      const rail = group(hidden)?.querySelector<HTMLElement>(
        '[data-testid="sidebar-item-group-rail"]',
      );
      expect(rail?.tabIndex).toBe(0);
      expect(document.activeElement).toBe(rail);
      act(() => {
        rail?.click();
      });
      expect(
        group(hidden)?.querySelector(
          '[data-testid="sidebar-item-group-toggle"]',
        ),
      ).not.toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("draws that computer's groups read-only after this computer's, never as a local group, menu or drop target", () => {
    const pairedGroupId = `computer-${MAC}:grp-release`;
    const pairedTask = `computer-${MAC}:fix-upload`;
    const pairedPinned = `computer-${MAC}:hotfix`;
    const pairedLoose = `computer-${MAC}:loose`;
    const onlyThere = `computer-${MAC}:docs-remote`;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const pairedCaps = pairedSidebarRowCapabilities(DESKTOP);
    try {
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: 'storefront',
                  name: 'storefront',
                  type: 'single-repo',
                  order: 0,
                  itemGroups: [
                    {
                      id: 'grp-local',
                      name: 'Mine',
                      color: 'categorical-1',
                      collapsed: false,
                      memberIds: ['csv-export'],
                    },
                    {
                      id: pairedGroupId,
                      name: 'Release',
                      color: 'categorical-2',
                      collapsed: false,
                      memberIds: [pairedTask],
                    },
                  ],
                },
                {
                  localId: onlyThere,
                  name: 'docs on MacBook Pro',
                  type: 'single-repo',
                  order: 1,
                  itemGroups: [
                    {
                      id: `computer-${MAC}:grp-docs`,
                      name: 'Docs work',
                      color: 'categorical-4',
                      collapsed: false,
                      memberIds: [`computer-${MAC}:search`],
                    },
                    // Kept by that computer while empty: it lists here too.
                    {
                      id: `computer-${MAC}:grp-later`,
                      name: 'Later',
                      color: 'categorical-5',
                      collapsed: false,
                      keepWhenEmpty: true,
                      memberIds: [],
                    },
                  ],
                },
              ],
              worktrees: [
                {
                  localId: 'csv-export',
                  workspaceLocalId: 'storefront',
                  branch: 'csv-export',
                  order: 0,
                },
                {
                  localId: pairedTask,
                  workspaceLocalId: 'storefront',
                  branch: 'fix-upload',
                  label: 'Fix flaky upload test',
                  order: 1_000_000_000,
                },
                {
                  localId: pairedLoose,
                  workspaceLocalId: 'storefront',
                  branch: 'loose',
                  order: 1_000_000_001,
                },
                {
                  localId: pairedPinned,
                  workspaceLocalId: 'storefront',
                  branch: 'hotfix',
                  order: 1_000_000_002,
                  pinned: true,
                },
                {
                  localId: `computer-${MAC}:search`,
                  workspaceLocalId: onlyThere,
                  branch: 'search',
                  order: 1_000_000_000,
                },
              ],
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(localId): CanopyCapabilities =>
              localId.startsWith('computer-') ? pairedCaps : DESKTOP
            }
            // That computer's task runs: its live status rides on the row
            // overrides, never on the list's rows.
            useWorktreeRowOverrides={(
              context,
            ): WorktreeRowOverrides | undefined =>
              context.worktree.localId === pairedTask
                ? { isStreaming: true }
                : context.worktree.localId === `computer-${MAC}:search`
                  ? { pipelineStatus: 'running' }
                  : undefined
            }
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });

      const lists = Array.from(
        container.querySelectorAll('[data-testid="sidebar-code-item-groups"]'),
      );
      // storefront: this computer's list, then the MacBook's; the project
      // only there: the MacBook's.
      expect(lists).toHaveLength(3);
      const [localList, pairedList, onlyThereList] = lists;
      // This computer's list holds its own group and rows only.
      expect(
        localList?.querySelector(
          '[data-testid="sidebar-item-group-grp-local"]',
        ),
      ).not.toBeNull();
      expect(
        localList?.querySelector(
          `[data-sidebar-group-block="${pairedGroupId}"]`,
        ),
      ).toBeNull();
      expect(
        localList?.querySelector('[data-worktree-id^="computer-"]'),
      ).toBeNull();
      // The MacBook's group, as it has it, read-only: no menu, no create.
      const group = pairedList?.querySelector(
        `[data-testid="sidebar-item-group-${pairedGroupId}"]`,
      );
      expect(group?.textContent).toContain('Release');
      expect(
        group?.querySelector(`[data-worktree-id="${pairedTask}"]`),
      ).not.toBeNull();
      expect(
        pairedList?.querySelector(
          '[data-testid="sidebar-item-group-menu-trigger"], [data-testid="sidebar-item-group-create"], [data-testid="sidebar-item-group-drop-zone"]',
        ),
      ).toBeNull();
      expect(
        Boolean(
          localList &&
          pairedList &&
          localList.compareDocumentPosition(pairedList) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
      // Its pinned task leads its rows, ahead of its group.
      const pairedIds = Array.from(
        pairedList?.querySelectorAll('[data-worktree-id]') ?? [],
      ).map((element) => element.getAttribute('data-worktree-id'));
      expect(pairedIds[0]).toBe(pairedPinned);
      expect(pairedIds).toEqual(
        expect.arrayContaining([pairedTask, pairedLoose]),
      );
      expect(
        onlyThereList?.querySelector(
          `[data-testid="sidebar-item-group-computer-${MAC}:grp-docs"]`,
        )?.textContent,
      ).toContain('Docs work');
      expect(
        onlyThereList?.querySelector(
          `[data-testid="sidebar-item-group-computer-${MAC}:grp-later"]`,
        )?.textContent,
      ).toContain('Later');
      // A group's name is the person's own: replay masks it.
      expect(
        group
          ?.querySelector('[data-testid="sidebar-item-group-toggle"] [title]')
          ?.closest(`.${REPLAY_MASK_CLASS}`),
      ).not.toBeNull();

      // Collapsing that computer's group does so in this window only.
      const toggle = group?.querySelector<HTMLElement>(
        '[data-testid="sidebar-item-group-toggle"]',
      );
      expect(toggle).not.toBeNull();
      act(() => {
        toggle?.click();
      });
      expect(
        pairedList?.querySelector(`[data-worktree-id="${pairedTask}"]`),
      ).toBeNull();
      expect(
        pairedList?.querySelector(`[data-worktree-id="${pairedPinned}"]`),
      ).not.toBeNull();
      // Collapsed, it still says its task is running there.
      expect(
        group?.querySelector('[aria-label="Active work in group"]'),
      ).not.toBeNull();
      // A workflow running there counts as work too.
      const docsGroup = onlyThereList?.querySelector(
        `[data-testid="sidebar-item-group-computer-${MAC}:grp-docs"]`,
      );
      act(() => {
        docsGroup
          ?.querySelector<HTMLElement>(
            '[data-testid="sidebar-item-group-toggle"]',
          )
          ?.click();
      });
      expect(
        docsGroup?.querySelector('[aria-label="Active work in group"]'),
      ).not.toBeNull();

      // Nothing replay records names that computer or its ids.
      for (const el of Array.from(container.querySelectorAll('*'))) {
        for (const attr of Array.from(el.attributes)) {
          expect(maskReplayAttribute(attr.name, attr.value, el)).not.toContain(
            MAC,
          );
        }
      }
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });
});

describe("editing a paired computer's sidebar groups and pins from the main window (CAN-8093)", () => {
  const ORGANIZING: PairedComputerState = {
    ...CONNECTED,
    capabilities: [...CONNECTED.capabilities, 'organize', 'organizeGroups'],
  };
  // A host built with #11333: membership, pin and hide only.
  const ORGANIZE_ONLY: PairedComputerState = {
    ...CONNECTED,
    capabilities: [...CONNECTED.capabilities, 'organize'],
  };
  const groupId = `computer-${MAC}:grp-release`;
  const task = `computer-${MAC}:fix-upload`;
  const docsTask = `computer-${MAC}:search`;
  const onlyThere = `computer-${MAC}:docs-remote`;
  const snapshot = (): Record<string, unknown> => {
    const base = macSnapshot();
    return {
      ...base,
      workspaces: (base.workspaces as Record<string, unknown>[]).map(
        (workspace) =>
          workspace.localId === 'shop'
            ? {
                ...workspace,
                itemGroups: [
                  {
                    id: 'grp-release',
                    name: 'Release',
                    color: 'categorical-2',
                    collapsed: false,
                    memberIds: ['fix-upload'],
                  },
                ],
              }
            : workspace,
      ),
    };
  };

  /**
   * A held computer in the given state, with the sidebar rows mounted so
   * each paired row and group knows its project on that computer.
   */
  async function held(state: PairedComputerState): Promise<{
    fake: FakeApi;
    report: jest.Mock<void, [string, unknown]>;
    unmount: () => void;
  }> {
    const fake = fakeApi(() => Promise.resolve(snapshot()));
    fake.hold.mockImplementation((deviceId: string) =>
      Promise.resolve({ holdId: `hold-${deviceId}`, state }),
    );
    follower = new PairedComputersSidebarFollower(fake.api, jest.fn());
    follower.follow([{ deviceId: MAC, name: 'MacBook Pro' }]);
    await settle();
    const { useProjectsStore } = await import('@/stores/projectsStore');
    const previous = useProjectsStore.getState().projects;
    useProjectsStore.setState({ projects: [LOCAL_STOREFRONT, LOCAL_DOCS] });
    function Probe(): null {
      usePairedSidebarRows();
      return null;
    }
    const root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(createElement(Probe));
      await settle();
    });
    fake.invoke.mockClear();
    return {
      fake,
      report: jest.fn<void, [string, unknown]>(),
      unmount: (): void => {
        act(() => {
          root.unmount();
        });
        useProjectsStore.setState({ projects: previous });
      },
    };
  }

  /** The calls that reached that computer, each checked as its host checks it. */
  function sentEdits(fake: FakeApi): [string, unknown][] {
    return fake.invoke.mock.calls.flatMap(
      (call: readonly unknown[]): [string, unknown][] => {
        const [deviceId, channel, args] = call;
        if (
          typeof channel !== 'string' ||
          channel === 'desktop:session-snapshot'
        )
          return [];
        expect(deviceId).toBe(MAC);
        const list: readonly unknown[] = Array.isArray(args) ? args : [];
        expect(oneWindowInvocationAllowed(channel, list)).toBe(true);
        return [[channel, list[0]]];
      },
    );
  }

  it('sends each edit to that computer with its own ids, and lists the group it creates as this sidebar does', async () => {
    const { fake, report, unmount } = await held(ORGANIZING);
    try {
      fake.invoke.mockImplementation((_device: string, channel: string) =>
        Promise.resolve(
          channel === 'sidebar-item-groups:create'
            ? {
                id: 'grp-new',
                name: 'Group 1',
                color: 'categorical-1',
                collapsed: false,
                labelHidden: true,
                memberIds: ['search'],
              }
            : undefined,
        ),
      );
      const options = { api: fake.api, report };
      const shop = pairedItemGroupCommands('storefront', MAC, options);
      const docs = pairedItemGroupCommands(onlyThere, MAC, options);
      const created = await docs.create(docsTask);
      expect(created).toMatchObject({
        id: `computer-${MAC}:grp-new`,
        memberIds: [docsTask],
      });
      await expect(
        shop.update(groupId, { name: 'Shipped', color: 'categorical-3' }),
      ).resolves.toBeUndefined();
      await shop.update(groupId, { collapsed: true });
      // A cleared name, which that computer turns back into the default.
      await expect(shop.update(groupId, { name: '' })).resolves.toBeUndefined();
      shop.moveItem(task, { groupId: null, membershipOnly: true });
      shop.moveItem(task, { groupId, membershipOnly: true });
      shop.ungroup(groupId);
      setPairedWorktreeFlags('storefront', task, { pinned: true }, options);
      setPairedWorktreeFlags(onlyThere, docsTask, { hidden: true }, options);
      await settle();
      const shopScope = { workspaceLocalId: 'shop' };
      expect(sentEdits(fake)).toEqual([
        [
          'sidebar-item-groups:create',
          { scope: { workspaceLocalId: 'docs-remote' }, itemId: 'search' },
        ],
        [
          'sidebar-item-groups:update',
          {
            scope: shopScope,
            groupId: 'grp-release',
            name: 'Shipped',
            color: 'categorical-3',
          },
        ],
        [
          'sidebar-item-groups:update',
          { scope: shopScope, groupId: 'grp-release', collapsed: true },
        ],
        [
          'sidebar-item-groups:update',
          { scope: shopScope, groupId: 'grp-release', name: '' },
        ],
        [
          'sidebar-item-groups:move-item',
          { scope: shopScope, itemId: 'fix-upload', groupId: null },
        ],
        [
          'sidebar-item-groups:move-item',
          { scope: shopScope, itemId: 'fix-upload', groupId: 'grp-release' },
        ],
        [
          'sidebar-item-groups:ungroup',
          { scope: shopScope, groupId: 'grp-release' },
        ],
        [
          'worktree:set-pinned',
          { projectId: 'shop', worktreeId: 'fix-upload', pinned: true },
        ],
        [
          'worktree:set-hidden',
          { projectId: 'docs-remote', worktreeId: 'search', hidden: true },
        ],
      ]);
      expect(report).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('refuses an edit with a reason while that computer connects, needs an update, or serves no organize capability, and when the call fails', async () => {
    const connecting = await held(ORGANIZING);
    try {
      await act(async () => {
        connecting.fake.state(MAC, { status: 'connecting' });
        await settle();
      });
      connecting.fake.invoke.mockClear();
      const options = { api: connecting.fake.api, report: connecting.report };
      await expect(
        pairedItemGroupCommands('storefront', MAC, options).update(groupId, {
          name: 'Shipped',
        }),
      ).resolves.toBe(false);
      setPairedWorktreeFlags('storefront', task, { pinned: true }, options);
      await settle();
      expect(sentEdits(connecting.fake)).toEqual([]);
      expect(connecting.report.mock.calls.map(([message]) => message)).toEqual([
        "That computer is connecting. Try again once it's connected.",
        "That computer is connecting. Try again once it's connected.",
      ]);
    } finally {
      connecting.unmount();
    }
    follower?.dispose();

    // Released before the capability: its groups and pins show read-only.
    const older = await held(CONNECTED);
    try {
      const options = { api: older.fake.api, report: older.report };
      pairedItemGroupCommands('storefront', MAC, options).ungroup(groupId);
      await settle();
      expect(sentEdits(older.fake)).toEqual([]);
      expect(older.report).toHaveBeenCalledWith(
        'Update that computer to change its sidebar from here.',
        expect.anything(),
      );
    } finally {
      older.unmount();
    }
    follower?.dispose();

    // A call the connection drops, or that computer refuses, says so.
    const dropped = await held(ORGANIZING);
    try {
      dropped.fake.invoke.mockImplementation(() =>
        Promise.reject(
          new Error('The connection to that computer was closed.'),
        ),
      );
      const options = { api: dropped.fake.api, report: dropped.report };
      const commands = pairedItemGroupCommands('storefront', MAC, options);
      await expect(commands.update(groupId, { collapsed: true })).resolves.toBe(
        false,
      );
      // Nothing reorders from here: a position or a whole group is refused
      // before anything is sent.
      dropped.fake.invoke.mockClear();
      commands.moveItem(task, {
        groupId,
        before: `computer-${MAC}:other`,
        membershipOnly: false,
      });
      commands.moveGroup(groupId, { groupId: null, membershipOnly: false });
      // A task or group of another computer never goes to this one.
      commands.ungroup(`computer-${LINUX}:grp-release`);
      await settle();
      expect(dropped.fake.invoke).not.toHaveBeenCalled();
      expect(
        dropped.report.mock.calls.map(([message]) => message).sort(),
      ).toEqual(
        [
          "That change didn't reach the other computer. The connection to that computer was closed.",
          "Tasks on another computer can't be reordered from here.",
          "Groups on another computer can't be reordered from here.",
          "That task or group isn't on this computer's list.",
        ].sort(),
      );
    } finally {
      dropped.unmount();
    }
  });

  it("says an edit its computer didn't answer in time may have been made, closes the group editor as after a save, and opens none for a new group (CAN-8536)", async () => {
    const unanswered = await held(ORGANIZING);
    try {
      // What main sends for a paired call past its deadline.
      unanswered.fake.invoke.mockImplementation(() =>
        Promise.reject(
          Object.assign(
            new Error("The other computer didn't answer in time."),
            createAppError('external.remote_request_timed_out'),
          ),
        ),
      );
      const options = { api: unanswered.fake.api, report: unanswered.report };
      const commands = pairedItemGroupCommands('storefront', MAC, options);
      await expect(
        commands.update(groupId, { name: 'Shipped' }),
      ).resolves.toBeUndefined();
      // A new group may exist there: no editor opens, as for a dropped one.
      await expect(commands.create(task)).rejects.toBeInstanceOf(
        PairedActionDroppedError,
      );
      commands.ungroup(groupId);
      setPairedWorktreeFlags('storefront', task, { pinned: true }, options);
      await settle();
      expect(unanswered.report.mock.calls.map(([message]) => message)).toEqual(
        Array.from(
          { length: 4 },
          () =>
            "That computer didn't answer in time. Its list shows whether the change was made.",
        ),
      );
    } finally {
      unanswered.unmount();
    }
  });

  describe("an edit whose account or pairing changes after its press, as a paired chat's Send is fenced (CAN-8042)", () => {
    type Edit = (options: PairedOrganizeOptions) => Promise<unknown>;
    // Each edit as the sidebar calls it; the void ones settle unseen.
    const edits: [string, string, Edit][] = [
      [
        'a new group',
        'sidebar-item-groups:create',
        (options) =>
          pairedItemGroupCommands('storefront', MAC, options).create(task),
      ],
      [
        'a rename',
        'sidebar-item-groups:update',
        // The shared commands type allows a void update; this one is async.
        (options) =>
          Promise.resolve(
            pairedItemGroupCommands('storefront', MAC, options).update(
              groupId,
              { name: 'Shipped' },
            ),
          ),
      ],
      [
        'an ungroup',
        'sidebar-item-groups:ungroup',
        (options) => {
          pairedItemGroupCommands('storefront', MAC, options).ungroup(groupId);
          return Promise.resolve();
        },
      ],
      [
        'a move out of its group',
        'sidebar-item-groups:move-item',
        (options) => {
          pairedItemGroupCommands('storefront', MAC, options).moveItem(task, {
            groupId: null,
            membershipOnly: true,
          });
          return Promise.resolve();
        },
      ],
      [
        'a pin',
        'worktree:set-pinned',
        (options) => {
          setPairedWorktreeFlags('storefront', task, { pinned: true }, options);
          return Promise.resolve();
        },
      ],
      [
        'a hide',
        'worktree:set-hidden',
        (options) => {
          setPairedWorktreeFlags('storefront', task, { hidden: true }, options);
          return Promise.resolve();
        },
      ],
    ];
    // What the paired teardown advances (closeOpenPairedChat): a sign-out
    // and another account's sign-in both advance the identity generation,
    // an unpair that computer's fence, and One Window turned off retires
    // every press.
    const changes: [string, () => void][] = [
      ['a sign-out', advancePairedAccountGeneration],
      ["another account's sign-in", advancePairedAccountGeneration],
      ['an unpair', (): void => advancePairedDeviceReadFence(MAC)],
      ['One Window turned off', retirePairedActions],
    ];
    const created = {
      id: 'grp-new',
      name: 'Group 1',
      color: 'categorical-1',
      collapsed: false,
      labelHidden: true,
      memberIds: ['fix-upload'],
    };

    afterEach(() => {
      setPairedAccountUnconfirmed(false);
    });

    /**
     * A dropped rename resolves as a save, so its editor closes without a
     * failure (CAN-8400); a new group rejects as dropped.
     */
    async function expectDropped(
      label: string,
      outcome: Promise<unknown>,
    ): Promise<void> {
      if (label === 'a new group')
        await expect(outcome).rejects.toBeInstanceOf(PairedActionDroppedError);
      else if (label === 'a rename')
        await expect(outcome).resolves.toBeUndefined();
      else await expect(outcome).resolves.toBeUndefined();
    }

    it.each(
      edits.flatMap(([label, channel, edit]) =>
        changes.flatMap(([change, apply]) =>
          (['answers', 'fails'] as const).map(
            (reply) => [label, change, reply, channel, edit, apply] as const,
          ),
        ),
      ),
    )(
      '%s in flight across %s, whose call then %s, shows nothing',
      async (label, _change, reply, channel, edit, apply) => {
        const { fake, report, unmount } = await held(ORGANIZING);
        try {
          const replies: ((ok: boolean) => void)[] = [];
          fake.invoke.mockImplementation(
            (_device: string, called: string): Promise<unknown> =>
              called === 'desktop:session-snapshot'
                ? Promise.resolve(snapshot())
                : new Promise((resolve, reject) => {
                    replies.push((ok) =>
                      ok
                        ? resolve(called === channel ? created : undefined)
                        : reject(new Error('That computer refused it.')),
                    );
                  }),
          );
          const outcome = edit({ api: fake.api, report });
          await settle();
          expect(sentEdits(fake).map(([sent]) => sent)).toEqual([channel]);
          apply();
          replies[0]?.(reply === 'answers');
          await expectDropped(label, outcome);
          await settle();
          expect(report).not.toHaveBeenCalled();
        } finally {
          unmount();
        }
      },
    );

    it.each(
      edits.flatMap(([label, , edit]) =>
        changes.map(([change, apply]) => [label, change, edit, apply] as const),
      ),
    )(
      '%s pressed while the account is checked never goes out after %s',
      async (label, _change, edit, apply) => {
        const { fake, report, unmount } = await held(ORGANIZING);
        try {
          setPairedAccountUnconfirmed(true);
          const outcome = edit({ api: fake.api, report });
          await settle();
          // The check settles after the change, and the press goes nowhere.
          apply();
          setPairedAccountUnconfirmed(false);
          await expectDropped(label, outcome);
          await settle();
          expect(sentEdits(fake)).toEqual([]);
          expect(report).not.toHaveBeenCalled();
        } finally {
          unmount();
        }
      },
    );

    it.each(
      edits.flatMap(([label, channel, edit]) =>
        (['answers', 'fails'] as const).map(
          (reply) => [label, reply, channel, edit] as const,
        ),
      ),
    )(
      '%s whose call %s while another account is being confirmed shows nothing once it is',
      async (label, reply, channel, edit) => {
        const { fake, report, unmount } = await held(ORGANIZING);
        try {
          const replies: ((ok: boolean) => void)[] = [];
          fake.invoke.mockImplementation(
            (_device: string, called: string): Promise<unknown> =>
              called === 'desktop:session-snapshot'
                ? Promise.resolve(snapshot())
                : new Promise((resolve, reject) => {
                    replies.push((ok) =>
                      ok
                        ? resolve(called === channel ? created : undefined)
                        : reject(new Error('That computer refused it.')),
                    );
                  }),
          );
          const outcome = edit({ api: fake.api, report });
          await settle();
          expect(sentEdits(fake).map(([sent]) => sent)).toEqual([channel]);
          // An account notice: the account is unconfirmed at once, and the
          // switch moves the fence only once its read confirms it.
          setPairedAccountUnconfirmed(true);
          replies[0]?.(reply === 'answers');
          await settle();
          expect(report).not.toHaveBeenCalled();
          advancePairedAccountGeneration();
          setPairedAccountUnconfirmed(false);
          await expectDropped(label, outcome);
          await settle();
          expect(report).not.toHaveBeenCalled();
        } finally {
          unmount();
        }
      },
    );

    it('releases an outcome held for the account check once the same account is confirmed', async () => {
      const { fake, report, unmount } = await held(ORGANIZING);
      try {
        fake.invoke.mockImplementation(
          (_device: string, called: string): Promise<unknown> =>
            called === 'sidebar-item-groups:create'
              ? Promise.resolve(created)
              : Promise.reject(new Error('That computer refused it.')),
        );
        setPairedAccountUnconfirmed(false);
        const commands = pairedItemGroupCommands('storefront', MAC, {
          api: fake.api,
          report,
        });
        const pending = commands.create(task);
        const update = commands.update(groupId, { name: 'Shipped' });
        setPairedAccountUnconfirmed(true);
        await settle();
        expect(report).not.toHaveBeenCalled();
        setPairedAccountUnconfirmed(false);
        await expect(pending).resolves.toMatchObject({
          id: `computer-${MAC}:grp-new`,
        });
        await expect(update).resolves.toBe(false);
        expect(report.mock.calls.map(([message]) => message)).toEqual([
          "That change didn't reach the other computer. That computer refused it.",
        ]);
      } finally {
        unmount();
      }
    });

    it("closes a paired group's editor without a save error when its rename is dropped after a sign-out (CAN-8400)", async () => {
      const { fake, report, unmount } = await held(ORGANIZING);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        const replies: ((ok: boolean) => void)[] = [];
        fake.invoke.mockImplementation(
          (_device: string, called: string): Promise<unknown> =>
            called === 'desktop:session-snapshot'
              ? Promise.resolve(snapshot())
              : new Promise((resolve) => {
                  replies.push(() => resolve(undefined));
                }),
        );
        const commands = pairedItemGroupCommands('storefront', MAC, {
          api: fake.api,
          report,
        });
        act(() => {
          root.render(
            <WorkspacesSidebarSections
              state={{
                workspaces: [
                  {
                    localId: 'storefront',
                    name: 'storefront',
                    type: 'single-repo',
                    order: 0,
                    itemGroups: [
                      {
                        id: groupId,
                        name: 'Release',
                        color: 'categorical-2',
                        collapsed: false,
                        memberIds: [task],
                      },
                    ],
                  },
                ],
                worktrees: [
                  {
                    localId: task,
                    workspaceLocalId: 'storefront',
                    branch: 'fix-upload',
                    order: 1_000_000_000,
                  },
                ],
              }}
              capabilities={DESKTOP}
              capabilitiesFor={(): CanopyCapabilities =>
                pairedSidebarRowCapabilities(DESKTOP, { organize: true })
              }
              pairedItemGroupCommandsFor={() => commands}
              selected={null}
              onSelectWorktree={(): void => undefined}
              onCreateWorktree={(): Promise<undefined> =>
                Promise.resolve(undefined)
              }
            />,
          );
        });
        const group = container.querySelector(
          `[data-testid="sidebar-item-group-${groupId}"]`,
        );
        act(() => {
          group
            ?.querySelector<HTMLElement>(
              '[data-testid="sidebar-item-group-menu-trigger"]',
            )
            ?.click();
        });
        act(() => {
          document
            .querySelector<HTMLElement>(
              '[data-testid="sidebar-item-group-edit"]',
            )
            ?.click();
        });
        const input = document.querySelector<HTMLInputElement>(
          '[data-testid="sidebar-item-group-name"]',
        );
        if (!input) throw new Error('no group editor');
        // The portaled editor masks its name field, placeholder included.
        expect(input.closest(`.${REPLAY_MASK_CLASS}`)).not.toBeNull();
        act(() => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )?.set?.call(input, 'Shipped');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
          input.form?.requestSubmit();
          await settle();
        });
        expect(sentEdits(fake).map(([sent]) => sent)).toEqual([
          'sidebar-item-groups:update',
        ]);
        // A sign-out lands while the rename is on its way; its reply is
        // dropped.
        await act(async () => {
          advancePairedAccountGeneration();
          replies[0]?.(true);
          await settle();
        });
        expect(
          document.querySelector('[data-testid="sidebar-item-group-editor"]'),
        ).toBeNull();
        expect(document.body.textContent).not.toContain(
          'Group changes couldn’t be saved',
        );
        expect(report).not.toHaveBeenCalled();
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
        unmount();
      }
    });

    it('offers a computer that serves organize but not organizeGroups only membership edits, and collapses its groups in this window (CAN-8400)', async () => {
      const { fake, report, unmount } = await held(ORGANIZE_ONLY);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        fake.invoke.mockImplementation(
          (_device: string, called: string): Promise<unknown> =>
            called === 'desktop:session-snapshot'
              ? Promise.resolve(snapshot())
              : Promise.resolve(undefined),
        );
        const options = { api: fake.api, report };
        // As the sidebar host builds them for this computer.
        const commands = pairedListGroupCommands(
          'storefront',
          MAC,
          options,
          false,
        );
        expect(Object.keys(commands).sort()).toEqual([
          'moveGroup',
          'moveItem',
          'ungroup',
        ]);
        // Even called directly, a create or update never goes out.
        const full = pairedItemGroupCommands('storefront', MAC, options);
        await expect(full.update(groupId, { collapsed: true })).resolves.toBe(
          false,
        );
        await expect(full.create(task)).rejects.toThrow(
          'Update that computer to change its sidebar from here.',
        );
        expect(sentEdits(fake)).toEqual([]);
        report.mockClear();
        act(() => {
          root.render(
            <WorkspacesSidebarSections
              state={{
                workspaces: [
                  {
                    localId: 'storefront',
                    name: 'storefront',
                    type: 'single-repo',
                    order: 0,
                    itemGroups: [
                      {
                        id: groupId,
                        name: 'Release',
                        color: 'categorical-2',
                        collapsed: false,
                        memberIds: [task],
                      },
                    ],
                  },
                ],
                worktrees: [
                  {
                    localId: task,
                    workspaceLocalId: 'storefront',
                    branch: 'fix-upload',
                    order: 1_000_000_000,
                  },
                ],
              }}
              capabilities={DESKTOP}
              capabilitiesFor={(): CanopyCapabilities =>
                pairedSidebarRowCapabilities(DESKTOP, { organize: true })
              }
              pairedItemGroupCommandsFor={() => commands}
              selected={null}
              onSelectWorktree={(): void => undefined}
              onCreateWorktree={(): Promise<undefined> =>
                Promise.resolve(undefined)
              }
            />,
          );
        });
        const group = container.querySelector(
          `[data-testid="sidebar-item-group-${groupId}"]`,
        );
        act(() => {
          group
            ?.querySelector<HTMLElement>(
              '[data-testid="sidebar-item-group-menu-trigger"]',
            )
            ?.click();
        });
        // Ungroup, but no Edit group.
        expect(
          document.querySelector('[data-testid="sidebar-item-group-ungroup"]'),
        ).not.toBeNull();
        expect(
          document.querySelector('[data-testid="sidebar-item-group-edit"]'),
        ).toBeNull();
        act(() => {
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
          );
        });
        // Collapsing stays in this window: nothing goes to that computer.
        act(() => {
          group
            ?.querySelector<HTMLElement>(
              '[data-testid="sidebar-item-group-toggle"]',
            )
            ?.click();
        });
        await settle();
        expect(
          container.querySelector(`[data-worktree-id="${task}"]`),
        ).toBeNull();
        expect(sentEdits(fake)).toEqual([]);
        expect(report).not.toHaveBeenCalled();
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
        unmount();
      }
    });

    it('still sends an edit pressed while the account is checked once the same account is confirmed', async () => {
      const { fake, report, unmount } = await held(ORGANIZING);
      try {
        fake.invoke.mockImplementation(() => Promise.resolve(undefined));
        setPairedAccountUnconfirmed(true);
        const outcome = pairedItemGroupCommands('storefront', MAC, {
          api: fake.api,
          report,
        }).update(groupId, { name: 'Shipped' });
        await settle();
        expect(sentEdits(fake)).toEqual([]);
        setPairedAccountUnconfirmed(false);
        await expect(outcome).resolves.toBeUndefined();
        expect(sentEdits(fake).map(([sent]) => sent)).toEqual([
          'sidebar-item-groups:update',
        ]);
        expect(report).not.toHaveBeenCalled();
      } finally {
        unmount();
      }
    });
  });

  it("offers a new group from that computer's rows before it has any while it can be edited, and no group menu otherwise", () => {
    const commands = {
      create: jest.fn(),
      update: jest.fn(),
      ungroup: jest.fn(),
      moveItem: jest.fn(),
      moveGroup: jest.fn(),
    };
    const rowMenus = (editable: boolean): (string[] | undefined)[] => {
      const menus: (string[] | undefined)[] = [];
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: onlyThere,
                  name: 'docs on MacBook Pro',
                  type: 'single-repo',
                  order: 0,
                },
              ],
              worktrees: [
                {
                  localId: docsTask,
                  workspaceLocalId: onlyThere,
                  branch: 'search',
                  order: 1_000_000_000,
                },
              ],
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP, { organize: editable })
            }
            pairedItemGroupCommandsFor={(): typeof commands | undefined =>
              editable ? commands : undefined
            }
            renderWorktreeActions={(context): null => {
              if (context.worktree.localId === docsTask)
                menus.push(context.itemGroupMenuItems?.map((item) => item.key));
              return null;
            }}
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
      expect(
        container.querySelector(`[data-worktree-id="${docsTask}"]`),
      ).not.toBeNull();
      act(() => {
        root.unmount();
      });
      container.remove();
      return menus;
    };
    expect(rowMenus(true).at(-1)).toContain('sidebar-group-new');
    expect(rowMenus(false).at(-1) ?? []).not.toContain('sidebar-group-new');
  });

  it("keeps that computer's group names in a row's group menu, a hidden-label group's rail menu and a group's action tooltip out of session replay and click events", async () => {
    const commands = {
      create: jest.fn(),
      update: jest.fn(),
      ungroup: jest.fn(),
      moveItem: jest.fn(),
      moveGroup: jest.fn(),
    };
    const otherTask = `computer-${MAC}:index`;
    let menu: readonly ActionMenuItem[] | undefined;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <WorkspacesSidebarSections
          state={{
            workspaces: [
              {
                localId: onlyThere,
                name: 'docs on MacBook Pro',
                type: 'single-repo',
                order: 0,
                itemGroups: [
                  {
                    id: `computer-${MAC}:grp-docs`,
                    name: 'Docs work',
                    color: 'categorical-4',
                    collapsed: false,
                    // Its name shows only in its rail's menu.
                    labelHidden: true,
                    memberIds: [docsTask],
                  },
                  {
                    id: `computer-${MAC}:grp-later`,
                    name: 'Later on',
                    color: 'categorical-2',
                    collapsed: false,
                    memberIds: [otherTask],
                  },
                ],
              },
            ],
            worktrees: [
              {
                localId: docsTask,
                workspaceLocalId: onlyThere,
                branch: 'search',
                order: 1_000_000_000,
              },
              {
                localId: otherTask,
                workspaceLocalId: onlyThere,
                branch: 'index',
                order: 2_000_000_000,
              },
            ],
          }}
          capabilities={DESKTOP}
          capabilitiesFor={(): CanopyCapabilities =>
            pairedSidebarRowCapabilities(DESKTOP, { organize: true })
          }
          pairedItemGroupCommandsFor={(): typeof commands => commands}
          renderWorktreeActions={(context): null => {
            if (context.worktree.localId === docsTask)
              menu = context.itemGroupMenuItems;
            return null;
          }}
          selected={null}
          onSelectWorktree={(): void => undefined}
          onCreateWorktree={(): Promise<undefined> =>
            Promise.resolve(undefined)
          }
        />,
      );
    });
    // The rail's menu, portaled outside the sidebar, heads with the name.
    const rail = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-item-group-rail"]',
    );
    act(() => {
      rail?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const railMenu = document.querySelector<HTMLElement>(
      '[data-testid="sidebar-item-group-menu"]',
    );
    expect(railMenu).not.toBeNull();
    expect(container.contains(railMenu)).toBe(false);
    // The element holding the name's own text, wherever it sits.
    const holding = (root: ParentNode, name: string): HTMLElement => {
      const element = Array.from(root.querySelectorAll<HTMLElement>('*'))
        .filter((candidate) =>
          Array.from(candidate.childNodes).some(
            (node) =>
              node.nodeType === Node.TEXT_NODE &&
              node.textContent?.includes(name) === true,
          ),
        )
        .at(0);
      if (!element) throw new Error(`No element holds ${name}`);
      return element;
    };
    if (!railMenu) throw new Error('no rail menu');
    expect(
      holding(railMenu, 'Docs work').closest(`.${REPLAY_MASK_CLASS}`),
    ).not.toBeNull();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    // A shown group's action button names it in a tooltip, also portaled
    // outside the sidebar.
    const trigger = container.querySelector<HTMLElement>(
      '[data-testid^="sidebar-item-group-menu-trigger"]',
    );
    if (!trigger) throw new Error('no group action button');
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 800));
    });
    const tip = Array.from(
      document.querySelectorAll<HTMLElement>('[role="tooltip"]'),
    ).find((element) => element.textContent?.includes('Later on') === true);
    if (!tip) throw new Error('no group action tooltip');
    expect(container.contains(tip)).toBe(false);
    expect(
      holding(tip, 'Later on').closest(`.${REPLAY_MASK_CLASS}`),
    ).not.toBeNull();
    act(() => {
      root.unmount();
    });
    const [organize] = menu ?? [];
    expect(organize?.kind).toBe('submenu');
    const rows = organize?.kind === 'submenu' ? organize.submenu : [];
    // The flyout's rows as the menu draws them, outside the masked sidebar.
    const menuRoot = createRoot(container);
    act(() => {
      menuRoot.render(
        <ActionMenuItems items={rows} onSelect={(): void => undefined} />,
      );
    });
    try {
      const named = (name: string): HTMLElement => holding(container, name);
      // The current group's heading and a destination are masked...
      expect(
        named('Docs work').closest(`.${REPLAY_MASK_CLASS}`),
      ).not.toBeNull();
      const destination = named('Later on');
      expect(destination.closest(`.${REPLAY_MASK_CLASS}`)).not.toBeNull();
      // ...and a click on the destination is never autocaptured.
      expect(
        destination.closest(`.${AUTOCAPTURE_IGNORE_CLASS}`),
      ).not.toBeNull();
      // The menu's own words stay recorded.
      expect(
        named('Remove from group').closest(`.${REPLAY_MASK_CLASS}`),
      ).toBeNull();
    } finally {
      act(() => {
        menuRoot.unmount();
      });
      container.remove();
    }
  });

  it("gives a selected paired task's pinned copy that computer's group actions, as its row has them (CAN-8370)", () => {
    const onlyThere = `computer-${MAC}:docs-remote`;
    const loose = `computer-${MAC}:search`;
    const grouped = `computer-${MAC}:index`;
    const commands = {
      create: jest.fn(),
      update: jest.fn(),
      ungroup: jest.fn(),
      moveItem: jest.fn(),
      moveGroup: jest.fn(),
    };
    // The desktop rail's pinned-copy hosts, as AppSidebar reserves them.
    const sidebar = document.createElement('div');
    sidebar.dataset['testid'] = 'app-sidebar';
    const hosts = (edge: 'top' | 'bottom'): string =>
      `<div data-sidebar-selected-pin-${edge}>` +
      '<div data-sidebar-selected-pin-part="header"></div>' +
      '<div data-sidebar-selected-pin-part="group-header"></div>' +
      '<div data-sidebar-selected-pin-part="row"></div></div>';
    sidebar.innerHTML = hosts('top') + hosts('bottom');
    const container = document.createElement('div');
    sidebar.appendChild(container);
    document.body.appendChild(sidebar);
    const root: Root = createRoot(container);
    const menus = new Map<string, readonly ActionMenuItem[] | undefined>();
    act(() => {
      root.render(
        <WorkspacesSidebarSections
          state={{
            workspaces: [
              {
                localId: onlyThere,
                name: 'docs on MacBook Pro',
                type: 'single-repo',
                order: 0,
                itemGroups: [
                  {
                    id: `computer-${MAC}:grp-docs`,
                    name: 'Docs work',
                    color: 'categorical-4',
                    collapsed: false,
                    memberIds: [grouped],
                  },
                ],
              },
            ],
            worktrees: [loose, grouped].map((localId, index) => ({
              localId,
              workspaceLocalId: onlyThere,
              branch: localId.split(':')[1] ?? localId,
              order: 1_000_000_000 + index,
            })),
          }}
          capabilities={DESKTOP}
          capabilitiesFor={(): CanopyCapabilities =>
            pairedSidebarRowCapabilities(DESKTOP, { organize: true })
          }
          pairedItemGroupCommandsFor={(): typeof commands => commands}
          renderWorktreeActions={(context): null => {
            if (context.worktree.localId === loose)
              menus.set(
                context.pinnedSurface ?? 'flow',
                context.itemGroupMenuItems,
              );
            return null;
          }}
          selected={{
            kind: 'worktree',
            workspaceLocalId: onlyThere,
            worktreeLocalId: loose,
          }}
          onSelectWorktree={(): void => undefined}
          onCreateWorktree={(): Promise<undefined> =>
            Promise.resolve(undefined)
          }
        />,
      );
    });
    act(() => {
      root.unmount();
    });
    // Every level of a menu, as its flyouts draw them.
    const levels = (
      items: readonly ActionMenuItem[],
    ): (readonly ActionMenuItem[])[] => [
      items,
      ...items.flatMap((item) =>
        item.kind === 'submenu' ? levels(item.submenu) : [],
      ),
    ];
    const drawn = (surface: string): HTMLElement => {
      const items = menus.get(surface);
      if (!items) throw new Error(`no group actions on ${surface}`);
      const element = document.createElement('div');
      document.body.appendChild(element);
      const menuRoot = createRoot(element);
      act(() => {
        menuRoot.render(
          <>
            {levels(items).map((level, index) => (
              <ActionMenuItems
                key={index}
                items={level}
                onSelect={(): void => undefined}
              />
            ))}
          </>,
        );
      });
      return element;
    };
    const flow = drawn('flow');
    try {
      for (const surface of ['pin-top', 'pin-bottom']) {
        const pinned = drawn(surface);
        // The same entries as the row in flow: New group, and that
        // computer's group under Move to, its name masked.
        expect(pinned.textContent).toBe(flow.textContent);
        expect(pinned.textContent).toContain('New group');
        const name = Array.from(pinned.querySelectorAll<HTMLElement>('*')).find(
          (element) =>
            Array.from(element.childNodes).some(
              (node) =>
                node.nodeType === Node.TEXT_NODE &&
                node.textContent?.includes('Docs work') === true,
            ),
        );
        if (!name) throw new Error(`no Docs work on ${surface}`);
        expect(name.closest(`.${REPLAY_MASK_CLASS}`)).not.toBeNull();
        pinned.remove();
      }
    } finally {
      flow.remove();
      sidebar.remove();
    }
  });

  it("never names a paired computer's task in its actions menu's label, which portals outside the masked row", () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <SidebarSurface
          variant="drawer"
          chrome="navigation-only"
          contentState="ready"
          capabilities={DESKTOP}
          capabilitiesFor={(): CanopyCapabilities =>
            pairedSidebarRowCapabilities(DESKTOP, { organize: true })
          }
          snapshot={{
            workspaces: [
              {
                localId: onlyThere,
                name: 'docs on MacBook Pro',
                type: 'single-repo',
                order: 0,
              },
            ],
            worktrees: [
              {
                localId: docsTask,
                workspaceLocalId: onlyThere,
                branch: 'search',
                label: 'Secret launch plan',
                order: 1_000_000_000,
              },
            ],
            standaloneChats: [],
          }}
          selection={null}
          onSelect={(): void => undefined}
          onUpdateWorktree={jest.fn()}
          onCreateWorktree={(): Promise<undefined> =>
            Promise.resolve(undefined)
          }
        />,
      );
    });
    try {
      const row = container.querySelector<HTMLElement>(
        `[data-worktree-id="${docsTask}"]`,
      );
      const button = row?.querySelector<HTMLElement>(
        '[data-testid="remote-control-worktree-actions-menu-button"]',
      );
      if (!button) throw new Error('no actions menu button on the paired row');
      act(() => {
        button.click();
      });
      const menu = document.querySelector<HTMLElement>(
        '[data-testid="remote-control-worktree-actions-menu"]',
      );
      if (!menu) throw new Error('no actions menu');
      expect(container.contains(menu)).toBe(false);
      expect(menu.getAttribute('aria-label')).toBe('Actions for this task');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("offers that computer's group menus and writes its collapse there while it can be edited, and is read-only otherwise", () => {
    const commands = {
      create: jest.fn(),
      update: jest.fn(),
      ungroup: jest.fn(),
      moveItem: jest.fn(),
      moveGroup: jest.fn(),
    };
    const render = (
      editable: boolean,
    ): { container: HTMLElement; root: Root } => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <WorkspacesSidebarSections
            state={{
              workspaces: [
                {
                  localId: onlyThere,
                  name: 'docs on MacBook Pro',
                  type: 'single-repo',
                  order: 0,
                  itemGroups: [
                    {
                      id: `computer-${MAC}:grp-docs`,
                      name: 'Docs work',
                      color: 'categorical-4',
                      collapsed: false,
                      memberIds: [docsTask],
                    },
                  ],
                },
              ],
              worktrees: [
                {
                  localId: docsTask,
                  workspaceLocalId: onlyThere,
                  branch: 'search',
                  order: 1_000_000_000,
                },
              ],
            }}
            capabilities={DESKTOP}
            capabilitiesFor={(): CanopyCapabilities =>
              pairedSidebarRowCapabilities(DESKTOP, { organize: editable })
            }
            pairedItemGroupCommandsFor={(workspaceId, computerId) => {
              expect(workspaceId).toBe(onlyThere);
              expect(computerId).toBe(`computer-${MAC}`);
              return editable ? commands : undefined;
            }}
            selected={null}
            onSelectWorktree={(): void => undefined}
            onCreateWorktree={(): Promise<undefined> =>
              Promise.resolve(undefined)
            }
          />,
        );
      });
      return { container, root };
    };
    const editable = render(true);
    try {
      const group = editable.container.querySelector(
        `[data-testid="sidebar-item-group-computer-${MAC}:grp-docs"]`,
      );
      // Its menu, never a create, a drop target or drag.
      expect(
        group?.querySelector('[data-testid="sidebar-item-group-menu-trigger"]'),
      ).not.toBeNull();
      expect(
        editable.container.querySelector(
          '[data-testid="sidebar-item-group-create"], [data-testid="sidebar-item-group-drop-zone"]',
        ),
      ).toBeNull();
      act(() => {
        group
          ?.querySelector<HTMLElement>(
            '[data-testid="sidebar-item-group-toggle"]',
          )
          ?.click();
      });
      expect(commands.update).toHaveBeenCalledWith(`computer-${MAC}:grp-docs`, {
        collapsed: true,
      });
    } finally {
      act(() => {
        editable.root.unmount();
      });
      editable.container.remove();
    }
    commands.update.mockClear();
    const readOnly = render(false);
    try {
      const group = readOnly.container.querySelector(
        `[data-testid="sidebar-item-group-computer-${MAC}:grp-docs"]`,
      );
      expect(
        group?.querySelector('[data-testid="sidebar-item-group-menu-trigger"]'),
      ).toBeNull();
      act(() => {
        group
          ?.querySelector<HTMLElement>(
            '[data-testid="sidebar-item-group-toggle"]',
          )
          ?.click();
      });
      // Collapsed here only.
      expect(commands.update).not.toHaveBeenCalled();
      expect(
        readOnly.container.querySelector(`[data-worktree-id="${docsTask}"]`),
      ).toBeNull();
    } finally {
      act(() => {
        readOnly.root.unmount();
      });
      readOnly.container.remove();
    }
  });
});
