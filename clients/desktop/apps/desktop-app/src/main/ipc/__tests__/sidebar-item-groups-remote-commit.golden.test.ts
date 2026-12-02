/**
 * CAN-8093: a paired main window's sidebar group edit is held to the
 * session's pairing when it commits, as a one-window send is (CAN-7854).
 * The real IPC handlers, the real group service and the real group file
 * writer run; the worktree and work entry list writers, the group file's
 * location and its final install, and preferences are stood in for, so the
 * test sees whether anything is written. Each stand-in installs as the real
 * writer does: it runs the caller's install check once its file is staged.
 */
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CoworkWorkEntryData,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type { SidebarItemGroup } from '@canopy/protocol/sidebar';
import type * as PathsLib from '../../lib/paths';
import type * as SidebarItemGroupsLib from '../../lib/sidebar-item-groups';

type Handler = (event: { sender: { id: number } }, request: unknown) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));

let guard: (() => boolean) | undefined;
jest.mock('../../remote-control/host/bridge-window', () => ({
  remoteBridgeCommitGuard: (): (() => boolean) | undefined => guard,
}));
jest.mock('../../lib/window-send', () => ({ sendToAllWindows: jest.fn() }));
jest.mock('../../services/desktop-session-snapshot-invalidation', () => ({
  scheduleDesktopSessionSnapshotInvalidation: jest.fn(),
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: jest.fn(),
}));
jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<{ groupChildBranchesWithBase: boolean }> =>
    Promise.resolve({ groupChildBranchesWithBase: false }),
}));
jest.mock('../../lib/w5-commit-log-file-store', () => ({
  getW5IdentityStore: (): undefined => undefined,
}));
jest.mock('../../lib/cowork-migration-map', () => ({
  resolveCoworkWorkspaceId: (id: string): string => id,
}));

let groups: SidebarItemGroup[] = [];
/** Runs inside the registry's lock, before the group service decides. */
let duringLock: () => void = () => undefined;
/** Runs while the group file writer reads, after the service decided. */
let duringFileWrite: () => void = () => undefined;
/** The in-lock read reads the group file on disk instead of `groups`. */
let readsGroupFile = false;
/** Runs once a file is staged, before its install check. */
let whileStaged: () => void = () => undefined;
const groupsDir = mkdtempSync(join(tmpdir(), 'can8093-groups-'));
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<typeof PathsLib>('../../lib/paths'),
  // Only the group file writer asks for it: the service's reads are below.
  getSidebarItemGroupsFilePath: (workspaceId: string): string => {
    duringFileWrite();
    return join(groupsDir, `${workspaceId}.json`);
  },
}));
const writtenGroups = jest.fn();
jest.mock('../../lib/atomic-file', () => ({
  writeFileAtomically: async (
    path: string,
    text: string,
    options?: { beforeInstall?: (temporaryPath: string) => Promise<void> },
  ): Promise<void> => {
    whileStaged();
    await options?.beforeInstall?.(`${path}.tmp`);
    writtenGroups(path, text);
  },
}));
jest.mock('../../lib/sidebar-item-groups', () => {
  const actual = jest.requireActual<typeof SidebarItemGroupsLib>(
    '../../lib/sidebar-item-groups',
  );
  return {
    ...actual,
    // The service's read inside the registry's lock: the real one reading
    // the group file on disk while `readsGroupFile` is set.
    readSidebarItemGroupsViews: (
      ...args: Parameters<typeof actual.readSidebarItemGroupsViews>
    ): Promise<{
      savedGroups: SidebarItemGroup[];
      groups: SidebarItemGroup[];
    }> => {
      duringLock();
      if (readsGroupFile) return actual.readSidebarItemGroupsViews(...args);
      return Promise.resolve({
        savedGroups: groups.map((group) => ({ ...group })),
        groups: groups.map((group) => ({ ...group })),
      });
    },
    // The group file writer's check for newer data, as it writes.
    readSidebarItemGroups: (): Promise<SidebarItemGroup[]> =>
      Promise.resolve(groups.map((group) => ({ ...group }))),
    reconcileSidebarItemGroups: (): Promise<void> => Promise.resolve(),
  };
});

const worktrees: WorktreeData[] = [
  {
    uuid: 'fix-upload',
    displayName: 'fix-upload',
    branchName: 'fix-upload',
    createdAt: '2026-11-27T00:00:00.000Z',
  },
];
const writtenOrders = jest.fn();
jest.mock('../../lib/worktree-update', () => ({
  // The worktree list writer: it commits the group file, then writes the
  // order the decision returns.
  reorderWorktreeGroupMembership: async ({
    decide,
  }: {
    decide: (rows: WorktreeData[]) => Promise<{
      order: string[];
      commitMembership: () => Promise<void>;
    }>;
  }): Promise<void> => {
    const decision = await decide(worktrees);
    await decision.commitMembership();
    writtenOrders(decision.order);
  },
}));
/** The project's kind: a worktree list, or a cowork project's work entries. */
let projectType: 'single-repo' | 'cowork' = 'single-repo';
jest.mock('../../lib/workspace-persistence', () => ({
  readWorkspaceConfigDetailed: (): Promise<unknown> =>
    Promise.resolve({
      authority: 'ok',
      config: { type: projectType, itemSortMode: 'manual' },
    }),
  setWorktreeRegistryReconciler: jest.fn(),
}));
const workEntries: CoworkWorkEntryData[] = [
  { id: 'fix-upload', createdAt: '2026-11-27T00:00:00.000Z' },
];
jest.mock('../../lib/cowork-work-entries', () => ({
  readWorkEntriesFileStrict: jest.fn(),
  // The work entry list writer: it stages the list, checks the caller's
  // install check, installs, then lets the group file follow.
  updateWorkEntryRegistry: async (
    _projectId: string,
    updater: (entries: CoworkWorkEntryData[]) => Promise<CoworkWorkEntryData[]>,
    options?: {
      assertCanCommit?: () => void;
      afterWrite?: () => Promise<void>;
    },
  ): Promise<void> => {
    const entries = await updater(workEntries);
    whileStaged();
    options?.assertCanCommit?.();
    writtenOrders(entries.map((entry) => entry.id));
    await options?.afterWrite?.();
  },
  setWorkEntryRegistryReconciler: jest.fn(),
}));

import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { toIpcRejection } from '../app-error-rejection';
import { registerSidebarItemGroupHandlers } from '../sidebar-item-groups';

const scope = { workspaceLocalId: 'shop' };
const bridge = { sender: { id: 7 } };

beforeAll(() => {
  registerSidebarItemGroupHandlers();
});

afterAll(() => {
  rmSync(groupsDir, { recursive: true, force: true });
});

beforeEach(() => {
  groups = [
    {
      id: 'grp-release',
      name: 'Release',
      color: 'categorical-2',
      collapsed: false,
      memberIds: ['fix-upload'],
    },
  ];
  guard = undefined;
  duringLock = (): void => undefined;
  duringFileWrite = (): void => undefined;
  whileStaged = (): void => undefined;
  readsGroupFile = false;
  projectType = 'single-repo';
  writtenGroups.mockClear();
  writtenOrders.mockClear();
});

/**
 * Refused as the controller receives it, once stable IPC converts the
 * refusal: its own code and fixed copy, never an unexpected defect or
 * generic input copy.
 */
async function expectRevoked(
  channel: string,
  pending: Promise<unknown>,
): Promise<void> {
  const error: unknown = await pending.then(
    () => undefined,
    (refused: unknown) => refused,
  );
  expect(error).toBeInstanceOf(Error);
  const converted: unknown = JSON.parse(toIpcRejection(channel, error).message);
  expect(converted).toHaveProperty(
    'appError.code',
    'input.remote_sidebar_change_refused',
  );
  expect(converted).toHaveProperty(
    'appError.copy.title',
    'The paired session no longer authorizes this change.',
  );
}

function call(channel: string, request: unknown): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return Promise.resolve().then(() => handler(bridge, request));
}

const edits: [string, unknown][] = [
  [IPC_CHANNELS.sidebarItemGroupsCreate, { scope, itemId: 'fix-upload' }],
  [
    IPC_CHANNELS.sidebarItemGroupsUpdate,
    { scope, groupId: 'grp-release', name: 'Shipped' },
  ],
  [IPC_CHANNELS.sidebarItemGroupsUngroup, { scope, groupId: 'grp-release' }],
  [
    IPC_CHANNELS.sidebarItemGroupsMoveItem,
    { scope, itemId: 'fix-upload', groupId: null },
  ],
];

describe("a paired main window's group edits held to the pairing when they commit (CAN-8093)", () => {
  it.each(edits)(
    '%s whose pairing goes between entry and commit writes nothing and is refused',
    async (channel, request) => {
      let paired = true;
      guard = (): boolean => paired;
      // The pairing goes while the edit waits inside the registry's lock.
      duringLock = (): void => {
        paired = false;
      };
      await expectRevoked(channel, call(channel, request));
      expect(writtenOrders).not.toHaveBeenCalled();
      expect(writtenGroups).not.toHaveBeenCalled();
    },
  );

  it.each(edits)(
    '%s whose pairing goes while its group file is written changes neither file',
    async (channel, request) => {
      let paired = true;
      guard = (): boolean => paired;
      // The service has decided; the group file writer is reading.
      duringFileWrite = (): void => {
        paired = false;
      };
      await expectRevoked(channel, call(channel, request));
      expect(writtenGroups).not.toHaveBeenCalled();
      expect(writtenOrders).not.toHaveBeenCalled();
    },
  );

  it.each(edits)(
    '%s whose pairing goes once its group file is staged changes neither file',
    async (channel, request) => {
      let paired = true;
      guard = (): boolean => paired;
      // The group file is written and waits to be installed.
      whileStaged = (): void => {
        paired = false;
      };
      await expectRevoked(channel, call(channel, request));
      expect(writtenGroups).not.toHaveBeenCalled();
      expect(writtenOrders).not.toHaveBeenCalled();
    },
  );

  it.each(edits)(
    '%s in a cowork project whose pairing goes once its work entry list is staged changes neither file',
    async (channel, request) => {
      projectType = 'cowork';
      let paired = true;
      guard = (): boolean => paired;
      whileStaged = (): void => {
        paired = false;
      };
      await expectRevoked(channel, call(channel, request));
      expect(writtenOrders).not.toHaveBeenCalled();
      expect(writtenGroups).not.toHaveBeenCalled();
    },
  );

  it.each(edits)(
    '%s in a cowork project commits both files while the session stays paired',
    async (channel, request) => {
      projectType = 'cowork';
      guard = (): boolean => true;
      await call(channel, request);
      expect(writtenOrders).toHaveBeenCalledTimes(1);
      expect(writtenGroups).toHaveBeenCalledTimes(1);
    },
  );

  describe('with an unreadable group file (CAN-8380)', () => {
    const file = join(groupsDir, 'shop.json');
    const copy = `${file}.corrupt-1764547200000-00000000-0000-4000-8000-000000000000`;
    const filesNow = (): string[] =>
      readdirSync(groupsDir)
        .filter((name) => name.startsWith('shop.json'))
        .sort();
    beforeEach(() => {
      readsGroupFile = true;
      for (const name of filesNow()) rmSync(join(groupsDir, name));
      writeFileSync(file, '{ not json');
      writeFileSync(copy, '{ an older one');
    });

    it.each(edits)(
      '%s whose pairing goes inside the lock leaves the file and its recovery copies as they were',
      async (channel, request) => {
        let paired = true;
        guard = (): boolean => paired;
        duringLock = (): void => {
          paired = false;
        };
        const before = filesNow();
        await expectRevoked(channel, call(channel, request));
        expect(filesNow()).toEqual(before);
        expect(readFileSync(file, 'utf8')).toBe('{ not json');
        expect(writtenGroups).not.toHaveBeenCalled();
        expect(writtenOrders).not.toHaveBeenCalled();
      },
    );

    it('is set aside, as before, by an edit whose session stays paired', async () => {
      guard = (): boolean => true;
      await call(IPC_CHANNELS.sidebarItemGroupsCreate, {
        scope,
        itemId: 'fix-upload',
      });
      expect(filesNow()).not.toContain('shop.json');
      expect(
        filesNow().filter((name) => name.includes('.corrupt-')),
      ).toHaveLength(2);
    });
  });

  it.each(edits)(
    '%s from a session that has lost its pairing is refused at once',
    async (channel, request) => {
      guard = (): boolean => false;
      let locked = false;
      duringLock = (): void => {
        locked = true;
      };
      await expectRevoked(channel, call(channel, request));
      expect(locked).toBe(false);
      expect(writtenGroups).not.toHaveBeenCalled();
    },
  );

  it.each(edits)(
    '%s commits while the session stays paired, and from this computer’s own windows',
    async (channel, request) => {
      guard = (): boolean => true;
      await call(channel, request);
      expect(writtenOrders).toHaveBeenCalledTimes(1);
      expect(writtenGroups).toHaveBeenCalledTimes(1);
      writtenOrders.mockClear();
      writtenGroups.mockClear();
      guard = undefined;
      await call(channel, request);
      expect(writtenOrders).toHaveBeenCalledTimes(1);
      expect(writtenGroups).toHaveBeenCalledTimes(1);
    },
  );
});
