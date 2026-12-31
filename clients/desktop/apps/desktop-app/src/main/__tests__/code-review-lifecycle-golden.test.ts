import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as directoryFlush from '@canopy/core-platform/directory-flush';
import { createGitReadHost } from '@canopy/core-platform/git-read/host';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  ChatDeltaJournalWriter,
  demoteFromDeltaJournal,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import { createRecordedWorkerGitHosts } from '@canopy/core-runtime/node/git';
import {
  removeReviewState,
  writeReviewStateText,
} from '@canopy/core-runtime/node/review';
import { createCoreReviewReadModule } from '@canopy/core-runtime/node/review/daemon-review-reads';
import { isCoworkWorkspace } from '@canopy/core-runtime/node/workspace/workspace-registry';
import {
  assertAdmittedWriter,
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
} from '@canopy/core-runtime/storage';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  buildCodeReviewScopeKey,
} from '@canopy/desktop-shared/types';
import { admittedStorageRowForPath } from '@canopy/execution-engine/node/lib/admitted-storage-paths';
import { CANOPY_IN_PROCESS_WORKER_TARGET_ID } from '@canopy/protocol/canopy-core';
import { readDaemonCodeReviewScope } from '../../../../core-daemon/src/chat-code-review-registry';
import { readNodeW5FileSync } from '../../../../core-daemon/src/chat-workspace-port';
import { executeArchiveIoRequest } from '../archive/desktop-archive-io-engine';
import type {
  ArchiveIoOperationRequest,
  ArchiveIoOperationType,
} from '@canopy/core-runtime/node/archive/io/archive-io-protocol';
import * as archiveIoRunner from '../archive/desktop-archive-io-runner';
import { createCoreReviewAdapter } from '../canopy-runtime/core-review-adapter';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
} from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import {
  createChatScopeRoute,
  type DaemonChatScopeWrite,
} from '../canopy-runtime/daemon-chat-scope-route';
import { daemonGitRequestExecution } from '../canopy-runtime/daemon-git-environment';
import { migrateAppAdvisorChatsToWorkEntries } from '../lib/app-advisor-work-entry-migration';
import { migrateAppManagedChatWorkspaces } from '../lib/app-managed-workspaces';
import {
  commitArchivedContainer,
  listArchivedContainerManifests,
  listArchivedContainerManifestsStrict,
  purgeArchivedContainer,
  purgeArchivedContainerForDiscard,
} from '../lib/archived-containers';
import * as atomic from '../lib/atomic-file';
import { workspacePort } from '../lib/chat-host-ports/workspace';
import '../lib/chat-storage-host-ports';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import {
  removeCodeReviewChatsForWorktree,
  retireCodeReviewTarget,
} from '../lib/code-review-cleanup';
import { runCodeReviewTask } from '../lib/code-review-deletion-fence';
import { setCodeReviewArmed } from '../lib/code-review-persistence';
import {
  getCodeReviewTarget,
  getCodeReviewTargetSync,
  listCodeReviewTargets,
  markCodeReviewTargetRetiring,
  registerCodeReviewTarget,
  removeCodeReviewTarget,
} from '../lib/code-review-registry';
import {
  ensureCodeReviewNamespaceQualification,
  getCodeReviewNamespaceGuardrail,
  withCodeReviewTargetLifecycle,
} from '../lib/code-review-storage-admission';
import * as chatSplit from '../lib/cowork-work-entry-migration';
import type * as ArchiveStorage from '../lib/daemon-archive-storage-route';
import * as mainProcessLogging from '../lib/main-process-logging';
import {
  getArchivedContainerManifestPath,
  getCodeReviewRegistryFilePath,
  getCodeReviewStateFilePath,
  getWorktreeAttachmentsDir,
  getWorktreeDataDir,
  getWorktreeDir,
} from '../lib/paths';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import { cleanupPersistedWorktreeData } from '../lib/worktree-data-cleanup';
import { terminalPersistenceStore } from '../terminal/persistence';
import * as chatService from '../services/chat-state-service';
import { ChatStateV2Repository } from '../services/chat-state-v2-repository';
import { message } from './helpers/chat-delta-journal-harness';
import {
  createChatStateServiceFixture,
  type ChatStateServiceFixture,
} from './helpers/chat-state-service-fixture';

jest.setTimeout(30_000);
let teardown = (): Promise<void> => Promise.resolve();
jest.mock('node:fs/promises', () => ({
  __esModule: true,
  ...jest.requireActual<typeof fsPromises>('node:fs/promises'),
}));
jest.mock('../lib/worktree-live-cleanup', () => ({
  cleanupLiveWorktreeState: (): Promise<void> => teardown(),
  purgeLiveWorktreeObservabilityData: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../chat-search/service', () => ({
  getChatSearchService: (): object => ({
    deleteWorktreeDocs: (): Promise<void> => Promise.resolve(),
    deleteWorkspaceDocs: (): Promise<void> => Promise.resolve(),
    worktreeContainerPurged: (): Promise<void> => Promise.resolve(),
  }),
}));
jest.mock('../plugins/plugin-cleanup', () => ({
  cleanupWorktreeChatPluginDirs: (): void => undefined,
}));
jest.mock('../app-advisor/watchers', () => ({
  getAppAdvisorWatcherService: (): object => ({
    cancelLocalScope: (): Promise<void> => Promise.resolve(),
    commitLocalScopeCancellation: (): Promise<void> => Promise.resolve(),
    releaseLocalScopeFence: (): Promise<void> => Promise.resolve(),
    cancelLocalWorkspace: (): Promise<void> => Promise.resolve(),
    commitLocalWorkspaceCancellation: (): Promise<void> => Promise.resolve(),
    releaseLocalWorkspaceFence: (): Promise<void> => Promise.resolve(),
    handleChatTerminalEvent: (): Promise<void> => Promise.resolve(),
  }),
}));
jest.mock('../browser/browser-profile-lifecycle', () => ({
  retireRemovedBrowserTask: (): Promise<void> => Promise.resolve(),
  prepareWorkspaceBrowserRetirement: (): Promise<never[]> =>
    Promise.resolve([]),
}));
jest.mock('../code-graph/daemon-code-graph-route', () => ({
  drainDaemonCodeGraphWorktree: (): Promise<void> => Promise.resolve(),
}));

type Files = Readonly<Record<string, string>>;
const ROOTS: Files = {
  legacy: 'code-review-chats',
  workspace: 'workspaces/code-review-chat',
  app: 'app-workspaces/code-review-chat',
  custody: '.code-review-namespace-custody',
};
const owner = { projectId: 'review-project', worktreeId: 'review-worktree' };
const key = 'review-project--review-worktree';
const reviewScope = (worktreeId: string): typeof owner => ({
  projectId: CODE_REVIEW_CHAT_PROJECT_ID,
  worktreeId,
});
const scope = reviewScope(key);
const REGISTRY = 'app/chats/registry.json';
let root: string;
let fixture: ChatStateServiceFixture;
let priorRoot: string | undefined;

function at(short: string): string {
  const [first = '', ...rest] = short.split('/');
  return join(root, ROOTS[first] ?? first, ...rest);
}
function put(files: Files): void {
  for (const [short, content] of Object.entries(files)) {
    const path = at(short);
    const folder = short.endsWith('/');
    mkdirSync(folder ? path : dirname(path), { recursive: true });
    if (folder) continue;
    if (content.startsWith('-> ')) symlinkSync(at(content.slice(3)), path);
    else writeFileSync(path, content);
  }
}
function tree(...shorts: string[]): Files {
  const files: Record<string, string> = {};
  const walk = (short: string): void => {
    const info = lstatSync(at(short), { throwIfNoEntry: false });
    if (info?.isDirectory())
      for (const name of readdirSync(at(short))) walk(`${short}/${name}`);
    else if (info)
      files[short] = info.isSymbolicLink()
        ? '-> link'
        : readFileSync(at(short), 'utf8');
  };
  (shorts.length > 0 ? shorts : Object.keys(ROOTS)).forEach(walk);
  return files;
}
const read = (short: string): string | undefined => tree(short)[short];
const registryOf = (targets: object): string =>
  JSON.stringify({ version: 1, extension: 'retain', targets });
const targetKeys = async (): Promise<string[]> =>
  Object.keys(await listCodeReviewTargets()).sort();
const removeReviews = (target = owner): Promise<string[]> =>
  removeCodeReviewChatsForWorktree(target.projectId, target.worktreeId);
const tabsOf = async (
  target = scope,
): Promise<
  Awaited<ReturnType<ChatStateV2Repository['getState']>>['tabsFile']['tabs']
> => (await fixture.repository.getState(target)).tabsFile.tabs;
type Mutations = Parameters<ChatStateV2Repository['transact']>[1];
const byPerson = { source: 'renderer-command' } as const;
const retitled = (title: string): Mutations => [
  { type: 'tab.metadata_patched', tabId: 'chat-1', patch: { title } },
];
async function withChats<T>(
  work: (chats: ChatStateV2Repository) => Promise<T>,
): Promise<T> {
  const chats = new ChatStateV2Repository({ writerPrincipal: 'daemon' });
  try {
    return await work(chats);
  } finally {
    await chats.drainAll();
  }
}
function gate(): { promise: Promise<void>; release: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, release: resolve };
}
function busy(how: 'rename' | 'write', ...shorts: string[]): () => void {
  const stuck = new Set(shorts.map(at));
  const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
  const rename = fsPromises.rename;
  const write = atomic.writeFileAtomically;
  const spy =
    how === 'rename'
      ? jest
          .spyOn(fsPromises, 'rename')
          .mockImplementation((from, to) =>
            stuck.has(String(from)) ? Promise.reject(error) : rename(from, to),
          )
      : jest
          .spyOn(atomic, 'writeFileAtomically')
          .mockImplementation((path, data, options) =>
            stuck.has(path)
              ? Promise.reject(error)
              : write(path, data, options),
          );
  return () => spy.mockRestore();
}
async function launch(): Promise<string> {
  await migrateAppManagedChatWorkspaces();
  const { qualified, failure } = getCodeReviewNamespaceGuardrail();
  expect(failure?.code).toBe(
    qualified ? undefined : 'code_review_namespace_unqualified',
  );
  return failure?.message ?? 'qualified';
}

beforeEach(async () => {
  priorRoot = process.env.CANOPY_DATA_DIR;
  root = mkdtempSync(join(tmpdir(), 'review-lifecycle-'));
  process.env.CANOPY_DATA_DIR = root;
  registerWorkspaceTypes(new Map());
  await ensureCodeReviewNamespaceQualification();
  fixture = createChatStateServiceFixture({
    canonicalPaths: true,
    daemonStorage: true,
    scopeRoute: createChatScopeRoute({ route: () => 'in_process' }),
  });
  workspacePort.chatScopeWithoutWorktreeRows = (
    projectId,
    worktreeId,
  ): 'cowork' | 'code_review' | null => {
    if (projectId !== CODE_REVIEW_CHAT_PROJECT_ID)
      return isCoworkWorkspace(projectId) ? 'cowork' : null;
    const review = readDaemonCodeReviewScope(
      root,
      worktreeId,
      readNodeW5FileSync,
    );
    return review.served && review.live ? 'code_review' : null;
  };
  const { service } = fixture;
  jest.spyOn(chatService, 'getChatStateService').mockReturnValue(service);
  setChatScopeDeletionForTests({
    runWithScopeDeletion: (target, operation) =>
      service.runWithScopeDeletion(target, operation),
    runWithScopeDeletionLifecycle: (target, operation) =>
      service.runWithScopeDeletionLifecycle(target, operation),
    deleteScope: (target) => service.deleteScope(target),
    assertScopeDeletable: (): void => undefined,
  });
  teardown = (): Promise<void> => Promise.resolve();
});
afterEach(async () => {
  delete workspacePort.chatScopeWithoutWorktreeRows;
  setChatScopeDeletionForTests();
  fixture.service.disposeTurnHandoff();
  await fixture.dispose();
  jest.restoreAllMocks();
  registerWorkspaceTypes(new Map());
  if (priorRoot === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = priorRoot;
  rmSync(root, { recursive: true, force: true });
});

describe('review chats from an earlier version', () => {
  const UUID = '12345678-1234-4234-8234-123456789abc';
  const CHAT = `chats/${key}.json`;
  const MANIFEST = `chat-storage-manifests/${key}.json`;
  const INDEX = `chat-storage-v2/${key}/live-index.json`;
  const TRANSCRIPT = `chat-storage-v2/${key}/transcripts/chat-1.jsonl`;
  const temporary = (name: string, id = UUID): string =>
    `app/chats/.${name}.123.${id}.tmp`;
  const manifest = (version = 3, fields: object = {}): string =>
    JSON.stringify({
      version,
      scopeId: key,
      migrationId: 'predecessor',
      sourceRevision: 0,
      sourceDigest: 'a'.repeat(64),
      cleanupComplete: version !== 2,
      ...(version === 3 && { journal: 'chat-delta-journal-v1' }),
      ...fields,
    });
  const disagree: Files = {
    [REGISTRY]: registryOf({ [key]: owner }),
    'legacy/registry.json': registryOf({
      [key]: { ...owner, projectId: 'different' },
    }),
  };
  const pending: Files = {
    'custody/pending/before/': '',
    'custody/pending/source-0/': '',
    'custody/pending/source-1/': '',
  };
  const moving: Files = {
    ...pending,
    [`workspace/${CHAT}`]: 'history',
    [`custody/pending/source-1/${CHAT}`]: 'history',
  };
  const retained = 'custody/pending/publication-temporaries';
  const indexed = JSON.stringify({
    version: 1,
    workspaces: [
      {
        id: CODE_REVIEW_CHAT_PROJECT_ID,
        type: 'single-repo',
        name: 'A real project of that name',
        color: 'blue',
      },
    ],
  });
  const home = (short: string): string =>
    short.replace(/^workspace\//, 'app/').replace(/^legacy\//, 'app/chats/');
  const moved = (files: Files, shorts: readonly string[]): Files =>
    Object.fromEntries(
      Object.entries(files).map(([short, content]) => [
        shorts.includes(short) ? home(short) : short,
        content,
      ]),
    );
  function evidence(kind: 'completed' | 'abandoned'): string {
    const name = readdirSync(at('custody')).find((entry) =>
      entry.startsWith(`${kind}-`),
    );
    if (name === undefined) throw new Error(`Nothing was ${kind}`);
    return `custody/${name}`;
  }

  it('are brought together from both earlier folders, with the originals set aside', async () => {
    expect(await launch()).toBe('qualified');
    expect(tree()).toEqual({});
    const custom = { ...owner, custom: 'keep' };
    const other = { projectId: 'other', worktreeId: 'w' };
    const files: Files = {
      'legacy/registry.json': registryOf({ [key]: custom }),
      [`legacy/${key}.json`]: 'the same chat',
      [REGISTRY]: registryOf({ [key]: custom }),
      [`app/${CHAT}`]: 'the same chat',
      'workspace/chats/registry.json': registryOf({ other }),
      'workspace/chat-journals/other.jsonl': 'other history',
      ...Object.fromEntries(
        [2, 3, 4].map((version) => [
          `workspace/chat-storage-manifests/v${version}.json`,
          manifest(version, {
            scopeId: `v${version}`,
            ...(version === 2 && { extension: 'unknown to this version' }),
          }),
        ]),
      ),
    };
    put({
      ...files,
      'migrations.json': JSON.stringify({
        version: 1,
        app_workspaces: true,
        code_review_chats_app_workspace: true,
      }),
    });
    expect(await launch()).toBe('qualified');
    expect(await listCodeReviewTargets()).toEqual({ [key]: custom, other });
    expect(tree('legacy', 'workspace')).toEqual({});
    for (const [short, content] of Object.entries(files))
      if (!short.endsWith('registry.json'))
        expect([short, read(home(short))]).toEqual([short, content]);
    const done = evidence('completed');
    for (const [from, to] of [
      ['legacy/', `${done}/retired-0/`],
      ['workspace/', `${done}/retired-1/`],
    ] as const)
      expect(tree(to.slice(0, -1))).toEqual(
        Object.fromEntries(
          Object.entries(files)
            .filter(([short]) => short.startsWith(from))
            .map(([short, content]) => [short.replace(from, to), content]),
        ),
      );
    await registerCodeReviewTarget('new-key', owner);
    expect(await launch()).toBe('qualified');
    expect(await getCodeReviewTarget('new-key')).toEqual(owner);
  });

  const differing = (family: string): Files => ({
    [REGISTRY]: registryOf({ [key]: owner }),
    'workspace/chats/registry.json': registryOf({ [key]: owner }),
    [`app/${family}`]: 'first history',
    [`workspace/${family}`]: 'second history',
  });
  const besideIndex = (index: string): Files => ({
    'workspaces/index.json': index,
    'workspace/real-user-file': 'never move',
  });
  it.each<[string, Files]>([
    ['the new folder is a file', { app: 'not a folder' }],
    ['the new folder is a link', { app: '-> missing' }],
    [
      'an earlier folder is a link',
      { 'outside/chats/a.json': 'theirs', workspace: '-> outside' },
    ],
    ['a registry is damaged', { 'legacy/registry.json': '{' }],
    [
      'a chat names another scope',
      { [`workspace/${MANIFEST}`]: manifest(2, { scopeId: 'other' }) },
    ],
    [
      'a chat is malformed',
      { [`workspace/${MANIFEST}`]: manifest(2, { sourceDigest: 'invalid' }) },
    ],
    ['a chat is newer', { [`workspace/${MANIFEST}`]: manifest(5) }],
    ['a chat differs', differing(CHAT)],
    ['a stored chat differs', differing(INDEX)],
    ['a chat journal differs', differing(`chat-journals/${key}.jsonl`)],
    [
      'only a backup differs',
      {
        [`app/${CHAT}`]: 'current history',
        [`legacy/${key}.json.bak`]: 'recoverable history',
      },
    ],
    ['the project list is damaged', besideIndex('{')],
    [
      'the project list has no list',
      besideIndex('{"version":1,"workspaces":{}}'),
    ],
    [
      'the project list has an unknown project',
      besideIndex('{"version":1,"workspaces":[{"id":"o","type":"unknown"}]}'),
    ],
    [
      'the project list cannot be opened',
      { 'workspaces/index.json/': '', 'workspace/real-user-file': 'real?' },
    ],
    [
      'an interrupted preparation left a damaged registry',
      { [REGISTRY]: '{', 'custody/preparing-interrupted/before/': '' },
    ],
    [
      'the new chats folder links elsewhere',
      { ...moving, 'outside/': '', 'app/chats': '-> outside' },
    ],
    [
      'a leftover is a link',
      { ...moving, [temporary(`${key}.json`)]: `-> workspace/${CHAT}` },
    ],
    [
      'set-aside leftovers link elsewhere',
      {
        ...moving,
        [temporary(`${key}.json`)]: '{partial',
        'unrelated/': '',
        [`${retained}/chats`]: '-> unrelated',
      },
    ],
    [
      'a set-aside leftover is a link',
      {
        ...moving,
        [temporary(`${key}.json`)]: '{partial',
        [temporary(`${key}.json`).replace('app', retained)]:
          `-> workspace/${CHAT}`,
      },
    ],
    [
      'a leftover was already set aside with other content',
      {
        ...moving,
        [temporary(`${key}.json`)]: '{partial',
        [temporary(`${key}.json`).replace('app', retained)]: 'earlier evidence',
      },
    ],
    [
      'something unknown was set aside',
      { ...moving, [`${retained}/foreign`]: 'unknown evidence' },
    ],
  ])('all stay exactly where they are when %s', async (_label, files) => {
    put(files);
    const before = tree();
    expect(await launch()).not.toBe('qualified');
    expect(tree()).toEqual(before);
    expect(tree('unrelated', 'outside')).toEqual(
      Object.fromEntries(
        Object.entries(files).filter(([short]) => /^outside\/./.test(short)),
      ),
    );
  });

  it.each<[string, Files, Files]>([
    [
      'without reading the chats already there',
      {
        [REGISTRY]: registryOf({ [key]: owner }),
        [`app/chat-storage-v2/${key}/transcripts/chat.jsonl`]: '-> outside',
        'custody/completed-prior/before/history': 'retained history',
      },
      {},
    ],
    [
      'when an interrupted move had nothing to move',
      { ...pending, [REGISTRY]: '{' },
      {},
    ],
    [
      'when a chat was used after it moved but before the originals were set aside',
      {
        ...pending,
        [REGISTRY]: registryOf({ [key]: owner }),
        [`app/${CHAT}`]: 'later history',
        'custody/pending/source-0/registry.json': registryOf({ [key]: owner }),
        [`custody/pending/source-0/${key}.json`]: 'moved history',
        'custody/pending/retired-0/registry.json': registryOf({ [key]: owner }),
        [`custody/pending/retired-0/${key}.json`]: 'moved history',
      },
      {},
    ],
    [
      "beside a file that only looks like the app's own leftover",
      {
        [`workspace/${CHAT}`]: 'history',
        [temporary(`${key}.json`)]: 'theirs',
      },
      { [`app/${CHAT}`]: 'history' },
    ],
    [
      'beside a link in a folder that is not moving',
      {
        ...moving,
        'outside/': '',
        'app/worktree-data/other/profile': '-> outside',
        'custody/pending/before/worktree-data/other/profile/a.json': '{}',
      },
      { [`app/${CHAT}`]: 'history' },
    ],
  ])('are ready to use %s', async (_label, files, added) => {
    put(files);
    const before = tree('app');
    expect(await launch()).toBe('qualified');
    expect(tree('app')).toEqual({ ...before, ...added });
    expect(tree('workspace', 'custody/pending')).toEqual({});
  });

  it('are finished by the next launch, which sets aside only what the interrupted one left half written', async () => {
    const theirs = {
      [temporary('foreign.json')]: 'theirs',
      [temporary(`${key}.json`, 'not-a-uuid')]: 'theirs',
    };
    const earlier = `chats/.${key}.json.456.${UUID}.tmp`;
    put({
      ...moving,
      ...theirs,
      [temporary(`${key}.json`)]: '{partial',
      [`${retained}/${earlier}`]: '{earlier partial',
    });
    expect(await launch()).toBe('qualified');
    expect(tree('app')).toEqual({ ...theirs, [`app/${CHAT}`]: 'history' });
    const kept = `${evidence('completed')}/publication-temporaries`;
    expect(tree(kept)).toEqual({
      [temporary(`${key}.json`).replace('app', kept)]: '{partial',
      [`${kept}/${earlier}`]: '{earlier partial',
    });
  });

  it('never replace a real project of the same name', async () => {
    put({
      ...besideIndex(indexed),
      'workspace/checkout': '-> unavailable-checkout',
    });
    const project = tree('workspace');
    expect(await launch()).not.toBe('qualified');
    registerWorkspaceTypes(
      new Map([[CODE_REVIEW_CHAT_PROJECT_ID, 'single-repo']]),
    );
    expect(await launch()).toBe('qualified');
    put({ 'legacy/registry.json': registryOf({ [key]: owner }) });
    expect(await launch()).not.toBe('qualified');
    expect(tree('legacy', 'workspace', 'app')).toEqual({
      ...project,
      'legacy/registry.json': registryOf({ [key]: owner }),
    });
  });

  it('move while another chat is being written, and lose neither', async () => {
    put({
      'app/chats/resident.json': 'resident history',
      'workspace/chats/new.json': 'new history',
    });
    const write = atomic.writeFileAtomically;
    jest
      .spyOn(atomic, 'writeFileAtomically')
      .mockImplementation((path, data, options) => {
        if (path === at('app/chats/new.json'))
          put({ 'app/chats/resident.json': 'resident write' });
        return write(path, data, options);
      });
    expect(await launch()).toBe('qualified');
    expect(tree('app', 'custody/pending')).toEqual({
      'app/chats/resident.json': 'resident write',
      'app/chats/new.json': 'new history',
    });
  });

  describe('whose move was interrupted', () => {
    const files: Files = {
      'workspace/chats/registry.json': registryOf({ [key]: owner }),
      'workspace/chats/other.json': 'other history',
      [`workspace/${MANIFEST}`]: manifest(),
      [`workspace/${INDEX}`]: 'index',
      [`workspace/chat-storage-v2/${key}/transcripts/c.json`]: 'transcript',
      [`workspace/summaries/${key}.json`]: 'summary',
      'app/chats/preexisting.json': 'here first',
    };
    it.each<[string, () => unknown, boolean]>([
      ['nothing else happened', (): undefined => undefined, true],
      [
        'a review was registered',
        (): Promise<void> => registerCodeReviewTarget('new-key', owner),
        true,
      ],
      [
        'a review began to be removed',
        (): Promise<void> =>
          markCodeReviewTargetRetiring(
            getCodeReviewRegistryFilePath(),
            key,
            owner,
          ),
        true,
      ],
      ['a file was added', (): void => put({ 'app/foreign': 'theirs' }), true],
      [
        'an unrelated chat was deleted',
        (): void => rmSync(at('app/chats/preexisting.json')),
        true,
      ],
      [
        'a moved file was edited',
        (): void => put({ [`app/summaries/${key}.json`]: 'edited' }),
        false,
      ],
      [
        'an original was edited',
        (): void => put({ 'workspace/chats/other.json': 'edited' }),
        false,
      ],
    ])(
      'arrive whole at the next launch, or not at all, when %s meanwhile',
      async (what, meanwhile, arrives) => {
        put(files);
        const release = busy('write', `app/${INDEX}`);
        expect(await launch()).toContain('busy');
        release();
        expect(tree('app')).toEqual({
          ...moved(tree('workspace'), Object.keys(files)),
          'app/chats/preexisting.json': 'here first',
          [`app/${INDEX}`]: undefined,
        });
        await meanwhile();
        const [live, left] = [tree('app'), tree('workspace')];
        expect((await launch()) === 'qualified').toBe(arrives);
        expect(tree('app')).toEqual({
          ...live,
          ...(arrives && { [`app/${INDEX}`]: 'index' }),
        });
        expect(tree('workspace')).toEqual(arrives ? {} : left);
        const kept = arrives
          ? `${evidence('completed')}/retired-1`
          : what.startsWith('a moved')
            ? `${evidence('abandoned')}/source-1`
            : 'custody/pending/source-1';
        expect(read(`${kept}/${INDEX}`)).toBe('index');
        expect(existsSync(at('custody/pending'))).toBe(
          kept.startsWith('custody/pending'),
        );
      },
    );

    it('keep both originals until each could be set aside', async () => {
      const other = { projectId: 'other', worktreeId: 'w' };
      put({
        'legacy/registry.json': registryOf({ [key]: owner }),
        'workspace/chats/registry.json': registryOf({ other }),
      });
      const release = busy('rename', 'workspace');
      expect(await launch()).toContain('busy');
      release();
      expect(tree('workspace', 'custody/pending/retired-0')).toEqual({
        'workspace/chats/registry.json': registryOf({ other }),
        'custody/pending/retired-0/registry.json': registryOf({ [key]: owner }),
      });
      expect(await launch()).toBe('qualified');
      expect(await listCodeReviewTargets()).toEqual({ [key]: owner, other });
      expect(tree('legacy', 'workspace', 'custody/pending')).toEqual({});
    });

    async function seedChat(
      saved: 'whole' | 'older' | 'halfway' = 'whole',
    ): Promise<void> {
      put({ [REGISTRY]: registryOf({ [key]: owner }) });
      await withChats(async (chats) => {
        await chats.transact(
          scope,
          [
            {
              type: 'tab.created',
              tab: {
                id: 'chat-1',
                title: 'Earlier chat',
                createdAt: '2026-11-17',
                messages: [message('m1', 'Earlier history', 'user')],
              },
            },
          ],
          byPerson,
        );
        await chats.flushScope(scope);
      });
      const store = new ChatStorageV2(at('app'), key);
      if (saved === 'older')
        expect(
          await demoteFromDeltaJournal(store, { writerPrincipal: 'daemon' }),
        ).toBe(true);
      if (saved === 'halfway') {
        const writer = await ChatDeltaJournalWriter.open(store, {
          writerPrincipal: 'daemon',
          onBoundary: (point) =>
            point === 'checkpoint-publishing-marked'
              ? Promise.reject(new Error('crash'))
              : Promise.resolve(),
        });
        const next = structuredClone(writer.indexes());
        next.live.revision += 1;
        next.archive.revision += 1;
        next.recovery.mutationIds = [...next.recovery.mutationIds, 'streamed'];
        await writer.commit({
          expectedRevision: writer.indexes().live.revision,
          next,
          writes: [
            {
              chatId: 'chat-1',
              kind: 'active-upsert',
              messages: [message('m2', 'streaming')],
            },
          ],
          mutationIds: ['streamed'],
        });
        await expect(writer.checkpoint()).rejects.toThrow('crash');
      }
      mkdirSync(at('workspaces'), { recursive: true });
      renameSync(at('app'), at('workspace'));
    }
    const openChat = (): Promise<unknown> =>
      withChats(async (chats) => {
        const { tabsFile } = await chats.getState(scope, {
          chatIds: ['chat-1'],
          fullTranscript: true,
        });
        return tabsFile.tabs.map(({ title, messages }) => [
          title,
          messages.map(({ id }) => id),
        ]);
      });

    it.each([
      ['an attachment', `attachments/${key}/a.txt`, 'whole', ['m1']],
      ['the transcript of an older chat', TRANSCRIPT, 'older', ['m1']],
      [
        'the transcript of a chat a crash left half saved',
        TRANSCRIPT,
        'halfway',
        ['m1', 'm2'],
      ],
    ] as const)(
      'cannot be opened without %s, and open whole once it arrived',
      async (_label, missing, saved, messages) => {
        await seedChat(saved);
        put({ [`workspace/attachments/${key}/a.txt`]: 'attached' });
        const release = busy('write', `app/${missing}`);
        expect(await launch()).toContain('busy');
        release();
        const partial = tree('app');
        await expect(openChat()).rejects.toThrow();
        expect(tree('app')).toEqual(partial);
        expect(await launch()).toBe('qualified');
        expect(read(`app/${missing}`)).toBeDefined();
        expect(await openChat()).toEqual([['Earlier chat', messages]]);
      },
    );

    it('keep what a person changed in a chat that had already moved', async () => {
      await seedChat();
      put({ 'workspace/chats/zz.json': 'later history' });
      const release = busy('write', 'app/chats/zz.json');
      expect(await launch()).toContain('busy');
      release();
      await withChats((chats) =>
        chats.transact(scope, retitled('Edited'), byPerson),
      );
      expect(await launch()).not.toBe('qualified');
      expect(read('app/chats/zz.json')).toBe('later history');
      expect(await openChat()).toEqual([['Edited', ['m1']]]);
      expect(read(`workspace/${MANIFEST}`)).toBeDefined();
    });
  });

  describe('while two earlier registries disagree', () => {
    it('are moved only as whole chats the app does not have, and only once', async () => {
      const files: Files = {
        ...disagree,
        'legacy/legacy-only.json': 'legacy only',
        'app/chats/shared.json': 'app copy',
        'legacy/shared.json': 'legacy copy',
        'legacy/shared.json.bak': 'legacy backup',
        'workspace/chat-storage-v2/ws-only/live-index.json': 'index',
        'workspace/chat-storage-manifests/bad.json': '{"version":9}',
        'workspace/chats/bad.json': 'beside a chat this version cannot read',
      };
      put(files);
      expect(await launch()).not.toBe('qualified');
      const after = moved(files, [
        'legacy/legacy-only.json',
        'workspace/chat-storage-v2/ws-only/live-index.json',
      ]);
      expect(tree()).toEqual(after);
      put({ 'legacy/later.json': 'later' });
      await launch();
      expect(tree()).toEqual({ ...after, 'legacy/later.json': 'later' });
    });

    const TABS = 'workspace/chats/split.json';
    const JOURNAL = 'workspace/chat-journals/split.jsonl';
    const ATTACHMENT = 'workspace/attachments/split/a.txt';
    const STUCK = 'workspace/chat-journals/stuck.jsonl';
    const WHOLE = 'workspace/chat-storage-v2/whole/live-index.json';
    interface Interrupted {
      readonly files: Files;
      readonly stuck: readonly string[];
      readonly meanwhile?: Files;
      readonly first: readonly string[];
      readonly last: readonly string[];
      readonly done: boolean;
    }
    it.each<[string, Interrupted]>([
      [
        'whole chats and late ones',
        {
          files: { [STUCK]: 'a', [WHOLE]: 'b', 'legacy/late.json': 'c' },
          stuck: [STUCK, 'legacy/late.json'],
          first: [WHOLE],
          last: [STUCK, WHOLE, 'legacy/late.json'],
          done: true,
        },
      ],
      [
        'the rest of a half moved chat, never one the app already has',
        {
          files: {
            [TABS]: 'tabs',
            [JOURNAL]: 'journal',
            'app/chats/held.json': 'fresh tabs',
            'workspace/chat-journals/held.jsonl': 'old',
          },
          stuck: [JOURNAL],
          first: [TABS],
          last: [TABS, JOURNAL],
          done: true,
        },
      ],
      [
        'nothing over what a person wrote since',
        {
          files: { [TABS]: 'tabs', [JOURNAL]: 'old journal' },
          stuck: [JOURNAL],
          meanwhile: { [home(JOURNAL)]: 'new journal' },
          first: [TABS],
          last: [TABS],
          done: false,
        },
      ],
      [
        'nothing into a chat that was opened half moved',
        {
          files: { [ATTACHMENT]: 'file', [TABS]: 'tabs' },
          stuck: [TABS],
          meanwhile: {
            'app/chat-storage-manifests/split.json': manifest(3, {
              scopeId: 'split',
            }),
          },
          first: [ATTACHMENT],
          last: [ATTACHMENT],
          done: false,
        },
      ],
      [
        'a stored chat only after its manifest',
        {
          files: {
            [`workspace/${MANIFEST}`]: manifest(),
            [`workspace/${INDEX}`]: 'index',
          },
          stuck: [`workspace/${MANIFEST}`],
          first: [],
          last: [`workspace/${MANIFEST}`, `workspace/${INDEX}`],
          done: true,
        },
      ],
    ])(
      'are moved at the next launch if a move failed: %s',
      async (_label, { files, stuck, meanwhile = {}, first, last, done }) => {
        const isDone = (): boolean =>
          read('migrations.json')?.includes('"app_workspaces"') === true;
        const all = { ...disagree, ...files };
        put(all);
        const release = busy('rename', ...stuck);
        await launch();
        release();
        const chats = (): Files => tree('legacy', 'workspace', 'app');
        expect(chats()).toEqual(moved(all, first));
        expect(isDone()).toBe(false);
        put(meanwhile);
        await launch();
        expect(chats()).toEqual({ ...moved(all, last), ...meanwhile });
        expect(isDone()).toBe(done);
      },
    );

    it("do not hold back the App Advisor's own move", async () => {
      put({
        ...disagree,
        [`workspaces/${APP_ADVISOR_PROJECT_ID}/chats/global.json`]:
          JSON.stringify({
            version: 1,
            activeTabId: 'advisor-chat',
            tabs: [
              {
                id: 'advisor-chat',
                title: 'Existing chat',
                kind: 'chat',
                createdAt: '2026-11-17T00:00:00.000Z',
                messages: [],
              },
            ],
          }),
      });
      expect(await launch()).not.toBe('qualified');
      const split = jest
        .spyOn(chatSplit, 'startDaemonFlatChatSplit')
        .mockImplementation(() => undefined);
      await migrateAppAdvisorChatsToWorkEntries();
      expect(split).toHaveBeenCalledTimes(1);
    });

    it('leave Code Review and its clean-up working, and are not touched', async () => {
      const titles = async (chats: ChatStateV2Repository): Promise<unknown> =>
        (await chats.getState(scope)).tabsFile.tabs.map(({ title }) => title);
      let promote = false;
      put({ [REGISTRY]: registryOf({ [key]: owner }) });
      const chats = new ChatStateV2Repository({
        writerPrincipal: 'daemon',
        enableFormat4: true,
        format4Promotion: (): boolean => promote,
      });
      const tab = {
        id: 'chat-1',
        title: 'Existing chat',
        createdAt: '2026-11-17T00:00:00.000Z',
        messages: [],
      };
      try {
        await chats.transact(scope, [{ type: 'tab.created', tab }], byPerson);
        await chats.transact(scope, retitled('Before'), byPerson);
        put(disagree);
        expect(await launch()).not.toBe('qualified');
        expect(await titles(chats)).toEqual(['Before']);
        await chats.transact(scope, retitled('After'), byPerson);
        promote = true;
        expect(await chats.generationStoreReadiness(scope)).toMatchObject({
          formatVersion: 4,
        });
      } finally {
        await chats.drainAll();
      }
      expect((await tabsOf()).map(({ title }) => title)).toEqual(['After']);
      await registerCodeReviewTarget('late', owner);
      expect(await getCodeReviewTarget('late')).toEqual(owner);

      await setCodeReviewArmed(owner.projectId, owner.worktreeId);
      const review = getCodeReviewStateFilePath(
        owner.projectId,
        owner.worktreeId,
      );
      const data = getWorktreeDataDir(owner.projectId, owner.worktreeId);
      mkdirSync(data, { recursive: true });
      for (const name of ['panel-layout.json', 'terminal-state.json'])
        writeFileSync(join(data, name), '{}');
      expect(existsSync(review)).toBe(true);
      expect(
        await cleanupPersistedWorktreeData(owner.projectId, owner.worktreeId),
      ).toEqual([]);
      expect(existsSync(review)).toBe(false);
      expect(readdirSync(data)).toEqual(['panel-layout.json']);
      expect(await listCodeReviewTargets()).toEqual({});
      expect(await tabsOf()).toEqual([]);
      expect(read('legacy/registry.json')).toBe(
        disagree['legacy/registry.json'],
      );
      expect([...getCodeReviewNamespaceGuardrail().proceeded].sort()).toEqual([
        'cleanup',
        'cold_load',
        'mutation',
        'promotion',
      ]);
    });
  });

  it.each(['takes too long', 'finishes in time', 'fails in time'])(
    'hold a review write for at most a second while their move %s',
    async (how) => {
      const late = how === 'takes too long';
      put({ 'legacy/migrating.json': 'migrating' });
      const [entered, blocked] = [gate(), gate()];
      const write = atomic.writeFileAtomically;
      jest
        .spyOn(atomic, 'writeFileAtomically')
        .mockImplementation(async (path, data, options) => {
          if (path === at('app/chats/migrating.json')) {
            entered.release();
            await blocked.promise;
            if (how === 'fails in time') throw new Error('busy');
          }
          return write(path, data, options);
        });
      const moves = [ensureCodeReviewNamespaceQualification(true)];
      await entered.promise;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const admitted = jest.fn(() => Promise.resolve('admitted'));
      const lifecycle = withCodeReviewTargetLifecycle(
        getCodeReviewRegistryFilePath(),
        key,
        admitted,
      );
      const armed = runCodeReviewTask(
        owner,
        () => setCodeReviewArmed(owner.projectId, owner.worktreeId),
        () => Promise.reject(new Error('unexpected stopped scope')),
      );
      const state = getCodeReviewStateFilePath(
        owner.projectId,
        owner.worktreeId,
      );
      try {
        await jest.advanceTimersByTimeAsync(500);
        if (late) moves.push(ensureCodeReviewNamespaceQualification(true));
        await jest.advanceTimersByTimeAsync(499);
        expect(admitted).not.toHaveBeenCalled();
        expect(existsSync(state)).toBe(false);
        if (late) await jest.advanceTimersByTimeAsync(1);
        else {
          blocked.release();
          await Promise.all(moves);
        }
        expect(await lifecycle).toBe('admitted');
        expect(await armed).toMatchObject({ armed: true });
        expect(getCodeReviewNamespaceGuardrail().qualified).toBe(
          how === 'finishes in time',
        );
      } finally {
        jest.useRealTimers();
        blocked.release();
        await Promise.allSettled([...moves, lifecycle, armed]);
      }
      expect(JSON.parse(readFileSync(state, 'utf8'))).toMatchObject({
        armed: true,
      });
      expect(tree('legacy', 'app')).toEqual({
        [how === 'fails in time'
          ? 'legacy/migrating.json'
          : 'app/chats/migrating.json']: 'migrating',
      });
    },
  );

  it('that were being removed are finished off by the first registration, even one admitted before they arrived', async () => {
    put({
      'legacy/registry.json': registryOf({
        [key]: { ...owner, incarnation: 'old-process', state: 'retiring' },
      }),
      [REGISTRY]: registryOf({}),
    });
    const attachment = join(
      getWorktreeAttachmentsDir(scope.projectId, key),
      'old.txt',
    );
    mkdirSync(dirname(attachment), { recursive: true });
    writeFileSync(attachment, 'retired attachment');
    const path = getCodeReviewRegistryFilePath();
    const [entered, blocked] = [gate(), gate()];
    const write = atomic.writeFileAtomically;
    jest
      .spyOn(atomic, 'writeFileAtomically')
      .mockImplementation(async (file, data, options) => {
        if (file === path) {
          entered.release();
          await blocked.promise;
        }
        return write(file, data, options);
      });
    const moving = ensureCodeReviewNamespaceQualification(true);
    await entered.promise;
    let recovered = 0;
    teardown = async (): Promise<void> => {
      recovered += 1;
      expect(existsSync(attachment)).toBe(true);
      await registerCodeReviewTarget('unrelated', owner);
    };
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const registration = registerCodeReviewTarget(key, owner);
    try {
      await jest.advanceTimersByTimeAsync(1_000);
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise<void>((done) => setImmediate(done));
      expect(recovered).toBe(0);
    } finally {
      jest.useRealTimers();
      blocked.release();
    }
    await moving;
    await registration;
    expect(recovered).toBe(1);
    const target = (await listCodeReviewTargets())[key];
    expect(target).toMatchObject({ ...owner, state: 'active' });
    expect(target?.incarnation).not.toBe('old-process');
    expect(await targetKeys()).toEqual([key, 'unrelated']);
    expect(existsSync(attachment)).toBe(false);
  });
});

describe('the chats of a review', () => {
  const filesOf = (scopeKey: string): Files =>
    Object.fromEntries(
      Object.entries(tree('app')).filter(([path]) =>
        path
          .split('/')
          .some((part) => part === scopeKey || part.startsWith(`${scopeKey}.`)),
      ),
    );
  async function seed(targets: object, scopeKey = key): Promise<Files> {
    put({ [REGISTRY]: registryOf(targets) });
    await fixture.createChat(reviewScope(scopeKey));
    await fixture.repository.flushScope(reviewScope(scopeKey));
    const files = filesOf(scopeKey);
    expect(Object.keys(files)).toContain(
      `app/chat-storage-manifests/${scopeKey}.json`,
    );
    return files;
  }
  const incarnation = async (): Promise<string | undefined> =>
    (await listCodeReviewTargets())[key]?.incarnation;
  const isRefused = (reason: string): object => ({ reason });
  const beingDeleted = { code: 'CHAT_SCOPE_DELETING' };
  const use = (): Promise<unknown> =>
    fixture.service.runWithScopeActivity(scope, () => Promise.resolve('used'));

  it('belong to one worktree, and registering them again changes nothing', async () => {
    await registerCodeReviewTarget(key, owner);
    for (const row of [undefined, { ...owner, raw: 'keep' }]) {
      if (row) put({ [REGISTRY]: registryOf({ [key]: row }) });
      const saved = read(REGISTRY);
      await registerCodeReviewTarget(key, owner);
      await expect(
        registerCodeReviewTarget(key, { ...owner, projectId: 'replacement' }),
      ).rejects.toMatchObject(isRefused('owner_changed'));
      expect(read(REGISTRY)).toBe(saved);
    }
  });

  it.each([
    '{',
    '{"version":2,"targets":{}}',
    '{"version":1,"targets":{"bad":{}}}',
  ])(
    'are neither added to nor removed from a registry this version cannot read: %s',
    async (raw) => {
      put({ [REGISTRY]: raw });
      await expect(registerCodeReviewTarget(key, owner)).rejects.toThrow();
      await expect(removeReviews()).rejects.toThrow();
      expect(read(REGISTRY)).toBe(raw);
    },
  );

  it('start under a new key beside the earlier ones, and all go with the worktree, but not those of its namesake in another project', async () => {
    const earlier = await seed({ [key]: owner });
    const current = buildCodeReviewScopeKey(owner.projectId, owner.worktreeId);
    expect(current).not.toBe(key);
    await registerCodeReviewTarget(current, owner);
    const namesake = { ...owner, projectId: 'other-project' };
    const kept = buildCodeReviewScopeKey('other-project', owner.worktreeId);
    await registerCodeReviewTarget(kept, namesake);
    await fixture.createChat(reviewScope(kept));
    await fixture.repository.flushScope(reviewScope(kept));
    const keptFiles = filesOf(kept);
    expect(await listCodeReviewTargets()).toMatchObject({
      [key]: owner,
      [current]: { ...owner, state: 'active' },
    });
    expect(filesOf(key)).toEqual(earlier);
    for (const scopeKey of [key, current])
      expect(getCodeReviewTargetSync(scopeKey)).toEqual(owner);
    await fixture.createChat(reviewScope(current));
    expect(await tabsOf()).toHaveLength(1);
    expect(await removeReviews()).toEqual([]);
    const keptActive: unknown = expect.objectContaining({
      ...namesake,
      state: 'active',
    });
    expect(await listCodeReviewTargets()).toEqual({ [kept]: keptActive });
    expect({ ...filesOf(key), ...filesOf(current) }).toEqual({});
    expect(Object.keys(keptFiles)).not.toEqual([]);
    expect(filesOf(kept)).toEqual(keptFiles);
  });

  it('saved under the old name of a renamed worktree open for it and go with it', async () => {
    const uuid = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
    put({
      [`workspaces/${owner.projectId}/worktrees.json`]: JSON.stringify({
        version: 2,
        worktrees: [
          {
            uuid,
            displayName: 'renamed',
            storageKey: owner.worktreeId,
            branchName: 'renamed',
            createdAt: new Date(0).toISOString(),
          },
        ],
      }),
    });
    await seed({ [key]: owner });
    const renamed = { ...owner, worktreeId: uuid };
    expect(await getCodeReviewTarget(key)).toEqual(renamed);
    expect(await removeReviews(renamed)).toEqual([]);
    expect(await listCodeReviewTargets()).toEqual({});
    expect(filesOf(key)).toEqual({});
  });

  it('are kept, but open for no worktree again, when another worktree could share their old key', async () => {
    const shared = { projectId: 'amb', worktreeId: 'tree--part' };
    const retiring = { projectId: 'amb', worktreeId: 'old--part' };
    const sharedKey = 'amb--tree--part';
    put({ [`app/attachments/${sharedKey}/kept.txt`]: 'shared history' });
    const kept = await seed(
      {
        [sharedKey]: shared,
        'amb--old--part': {
          ...retiring,
          incarnation: 'legacy',
          state: 'retiring',
        },
      },
      sharedKey,
    );
    expect(getCodeReviewTargetSync(sharedKey)).toEqual(shared);
    let stopped = 0;
    teardown = (): Promise<void> => {
      stopped += 1;
      return stopped === 2
        ? Promise.reject(new Error('session stuck'))
        : Promise.resolve();
    };
    const expectKept = async (): Promise<void> => {
      expect(getCodeReviewTargetSync(sharedKey)).toBeNull();
      expect(await getCodeReviewTarget(sharedKey)).toBeNull();
      expect((await listCodeReviewTargets())[sharedKey]).toEqual({
        ...shared,
        detached: true,
      });
      expect(filesOf(sharedKey)).toEqual(kept);
      expect(await tabsOf(reviewScope(sharedKey))).toHaveLength(1);
    };
    for (const times of [1, 2]) {
      expect(await removeReviews(shared)).toEqual([]);
      expect(stopped).toBe(times);
      await expectKept();
    }
    const current = buildCodeReviewScopeKey(
      shared.projectId,
      shared.worktreeId,
    );
    expect(current).toBe('cr2-1amb-1tree-0-0part');
    await registerCodeReviewTarget(current, shared);
    await fixture.createChat(reviewScope(current));
    await registerCodeReviewTarget(sharedKey, shared);
    expect(getCodeReviewTargetSync(current)).toEqual(shared);
    await expectKept();
    expect(await removeReviews(shared)).toEqual([]);
    expect(filesOf(current)).toEqual({});
    await expectKept();
    expect(await removeReviews(retiring)).toEqual([]);
    expect(await targetKeys()).toEqual([sharedKey]);
  });

  it('take no new work while they are removed, finish what runs, and start afresh only afterwards', async () => {
    await registerCodeReviewTarget(key, owner);
    const first = await incarnation();
    await fixture.createChat(scope);
    const attachment = `app/attachments/${key}/kept.txt`;
    put({ [attachment]: 'old chat' });
    const [entered, activity, closed, stopping, stop] = [
      gate(),
      gate(),
      gate(),
      gate(),
      gate(),
    ];
    teardown = async (): Promise<void> => {
      await fixture.setRuntime(scope, 'idle', null);
      stopping.release();
      await stop.promise;
    };
    const running = fixture.service.runWithScopeActivity(scope, () => {
      entered.release();
      return activity.promise;
    });
    await entered.promise;
    const { service } = fixture;
    const begin = service.runWithScopeDeletionLifecycle.bind(service);
    jest
      .spyOn(service, 'runWithScopeDeletionLifecycle')
      .mockImplementation((target, work) => {
        const result = begin(target, work);
        closed.release();
        return result;
      });
    const removal = removeReviews();
    await closed.promise;
    await expect(use()).rejects.toMatchObject(beingDeleted);
    expect(read(attachment)).toBe('old chat');
    activity.release();
    await running;
    await stopping.promise;
    expect(await getCodeReviewTarget(key)).toBeNull();
    expect(getCodeReviewTargetSync(key)).toBeNull();
    const registration = registerCodeReviewTarget(key, owner);
    await registerCodeReviewTarget('unrelated', owner);
    expect(read(attachment)).toBe('old chat');
    stop.release();
    expect(await removal).toEqual([]);
    await registration;
    expect(read(attachment)).toBeUndefined();
    expect(await incarnation()).not.toBe(first);
    await fixture.createChat(scope);
    const stale = { ...owner, incarnation: first };
    const path = getCodeReviewRegistryFilePath();
    let stops = 0;
    teardown = (): Promise<void> => {
      stops += 1;
      return Promise.resolve();
    };
    for (const attempt of [
      (): Promise<unknown> => removeCodeReviewTarget(key, stale, path),
      (): Promise<unknown> => retireCodeReviewTarget(path, key, stale),
      (): Promise<unknown> => markCodeReviewTargetRetiring(path, key, stale),
    ])
      await expect(attempt()).rejects.toMatchObject(isRefused('owner_changed'));
    expect(stops).toBe(0);
    expect(await tabsOf()).toHaveLength(1);
    const entry = (await listCodeReviewTargets())[key];
    await expect(
      removeCodeReviewTarget(key, entry, path),
    ).rejects.toMatchObject(isRefused('owner_changed'));
    await markCodeReviewTargetRetiring(path, key, entry);
    await expect(
      removeCodeReviewTarget(key, { ...entry, projectId: 'other' }, path),
    ).rejects.toMatchObject(isRefused('owner_changed'));
    expect(await incarnation()).toBe(entry.incarnation);
  });

  it('stay closed after a removal that failed, until a later registration finishes it', async () => {
    await registerCodeReviewTarget(key, owner);
    const [started, stop] = [gate(), gate()];
    teardown = async (): Promise<void> => {
      started.release();
      await stop.promise;
      throw new Error('producer alive');
    };
    const removal = removeReviews();
    await started.promise;
    const refused = expect(
      registerCodeReviewTarget(key, owner),
    ).rejects.toMatchObject(isRefused('retiring'));
    stop.release();
    expect(await removal).toEqual([expect.stringContaining('producer alive')]);
    await refused;
    expect((await listCodeReviewTargets())[key]?.state).toBe('retiring');
    await expect(use()).rejects.toMatchObject(beingDeleted);
    teardown = (): Promise<void> => Promise.resolve();
    await registerCodeReviewTarget(key, owner);
    expect((await listCodeReviewTargets())[key]?.state).toBe('active');
    expect(await use()).toBe('used');
  });

  it('are registered only once the disk confirmed it', async () => {
    await registerCodeReviewTarget(key, owner);
    const saved = read(REGISTRY);
    const write = jest.spyOn(atomic, 'writeFileAtomically');
    write.mockRejectedValueOnce(new Error('before the write'));
    await expect(registerCodeReviewTarget('next', owner)).rejects.toThrow(
      'before the write',
    );
    expect(read(REGISTRY)).toBe(saved);
    const flush = jest.spyOn(directoryFlush, 'flushDirectory');
    for (const reason of ['first flush', 'flush of the retry']) {
      flush.mockRejectedValueOnce(new Error(reason));
      await expect(
        registerCodeReviewTarget('next', owner),
      ).rejects.toBeInstanceOf(StorageOutcomeUnknownError);
      expect(await getCodeReviewTarget('next')).toEqual(owner);
    }
    const installed = read(REGISTRY);
    await registerCodeReviewTarget('next', owner);
    expect(read(REGISTRY)).toBe(installed);
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it('are removed only once the disk confirmed that they are to go', async () => {
    await registerCodeReviewTarget(key, owner);
    await fixture.createChat(scope);
    const original = atomic.writeFileAtomically;
    const write = jest.spyOn(atomic, 'writeFileAtomically');
    write.mockImplementationOnce(async (path, data, options) => {
      await original(path, data, options);
      throw new StorageOutcomeUnknownError('directory_flush', new Error('x'));
    });
    let stopped = false;
    teardown = (): Promise<void> => {
      stopped = true;
      return Promise.resolve();
    };
    expect(await removeReviews()).toHaveLength(1);
    expect((await listCodeReviewTargets())[key]?.state).toBe('retiring');
    write.mockRejectedValueOnce(new Error('still unconfirmed'));
    await expect(registerCodeReviewTarget(key, owner)).rejects.toThrow(
      'still unconfirmed',
    );
    expect(stopped).toBe(false);
    expect(await tabsOf()).toHaveLength(1);
    await registerCodeReviewTarget(key, owner);
    expect(stopped).toBe(true);
    expect((await listCodeReviewTargets())[key]?.state).toBe('active');
    expect(await tabsOf()).toEqual([]);
  });

  it('are written by the app alone, never by the background service or an unknown writer', async () => {
    for (const namespace of [
      'code_review_chats_dir',
      'code_review_chats_legacy',
      'code_review_registry',
      'code_review_state',
    ] as const)
      for (const [writer, module] of [
        ['daemon', 'main/lib/code-review-registry'],
        ['electron_main', 'unadmitted'],
      ] as const)
        expect(() =>
          assertAdmittedWriter(namespace, writer, module, STORAGE_OWNERSHIP),
        ).toThrow();
    const state = at('new/code-review.json');
    await expect(writeReviewStateText(state, '{}', 'daemon')).rejects.toThrow();
    expect(existsSync(dirname(state))).toBe(false);
    put({ 'new/code-review.json': 'keep' });
    await expect(removeReviewState(state, 'daemon')).rejects.toThrow();
    expect(read('new/code-review.json')).toBe('keep');
    for (const place of ['workspace', 'app']) {
      const registry = at(`${place}/chats/registry.json`);
      expect(admittedStorageRowForPath(registry, root)).toBe(
        'code_review_registry',
      );
      await expect(
        atomic.writeFileAtomically(registry, '{}'),
      ).rejects.toMatchObject({ reason: 'unadmitted_writer' });
      expect(existsSync(dirname(registry))).toBe(false);
      expect(
        admittedStorageRowForPath(
          join(dirname(at(place)), 'p/worktree-data/w/code-review.json'),
          root,
        ),
      ).toBe('code_review_state');
    }
  });

  it('are wiped by the background service that owns them, inside its own fence, before their row goes', async () => {
    const calls: [string, unknown, number][] = [];
    const write: jest.Mock = jest.fn(
      async (
        operation: string,
        params: { wipe?: boolean },
        attempt: Parameters<DaemonChatScopeWrite>[2],
      ) => {
        attempt.markReached();
        attempt.markDispatched();
        calls.push([operation, params, (await targetKeys()).length]);
        if (operation === 'core.chat.scope.deletion.begin')
          return { fenceId: `fence-${calls.length}`, expiresAt: 'x' };
        return {
          outcome: 'applied',
          removedChatIds: params.wipe ? ['chat-1'] : [],
        };
      },
    );
    const scopeRoute = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'win32',
      daemon: write,
      workspaceType: () => null,
    });
    const revokeScopeSecrets = (): Promise<void> => Promise.resolve();
    const routed = new chatService.ChatStateService({
      repository: fixture.repository,
      scopeRoute,
      revokeScopeSecrets,
    });
    jest.spyOn(chatService, 'getChatStateService').mockReturnValue(routed);
    jest
      .spyOn(chatService, 'getAdmittedChatStateService')
      .mockReturnValue(null);
    setChatScopeDeletionForTests(
      createChatScopeDeletion({ route: () => scopeRoute, revokeScopeSecrets }),
    );
    const current = buildCodeReviewScopeKey(owner.projectId, owner.worktreeId);
    await registerCodeReviewTarget(current, owner);
    expect(await removeReviews()).toEqual([]);
    expect(await listCodeReviewTargets()).toEqual({});
    const [begin, complete] = ['begin', 'complete'].map(
      (step) => `core.chat.scope.deletion.${step}`,
    );
    expect(calls.map(([name]) => name)).toEqual([
      begin,
      begin,
      begin,
      'core.chat.scope.flush',
      complete,
      complete,
      complete,
    ]);
    expect(calls[2]?.[1]).toMatchObject({
      scope: reviewScope(current),
      fence: 'storage',
    });
    expect(calls[4]?.slice(1)).toEqual([
      expect.objectContaining({ wipe: true }),
      1,
    ]);
    routed.disposeTurnHandoff();
  });
});

describe('a review chat that cannot be deleted (CAN-11310)', () => {
  const current = buildCodeReviewScopeKey(owner.projectId, owner.worktreeId);
  const review = reviewScope(current);
  const remove = (worktreeId = owner.worktreeId): Promise<string[]> =>
    cleanupPersistedWorktreeData(owner.projectId, worktreeId, {
      failWhileChatsStay: true,
    });
  const stateOf = async (): Promise<string | undefined> =>
    (await listCodeReviewTargets())[current]?.state;

  function refuseWipe(): () => void {
    const deleteScope = fixture.service.deleteScope.bind(fixture.service);
    const spy = jest
      .spyOn(fixture.service, 'deleteScope')
      .mockImplementation((target) =>
        target.projectId === CODE_REVIEW_CHAT_PROJECT_ID
          ? Promise.reject(new Error('chat storage busy'))
          : deleteScope(target),
      );
    return () => spy.mockRestore();
  }

  beforeEach(async () => {
    await registerCodeReviewTarget(current, owner);
    await fixture.createChat(review);
  });

  it.each(['deleting the worktree again', 'opening the same review'])(
    'keeps its worktree, and %s removes it',
    async (how) => {
      const release = refuseWipe();
      await expect(remove()).rejects.toThrow('chat storage busy');
      expect(await stateOf()).toBe('retiring');
      expect(await tabsOf(review)).toHaveLength(1);
      release();
      if (how === 'opening the same review') {
        await registerCodeReviewTarget(current, owner);
        expect(await stateOf()).toBe('active');
        expect(await tabsOf(review)).toEqual([]);
      }
      expect(await remove()).toEqual([]);
      expect(await listCodeReviewTargets()).toEqual({});
      expect(await tabsOf(review)).toEqual([]);
    },
  );

  it('keeps its worktree when it could not even be marked, and opening the review then keeps the chat', async () => {
    const release = busy('write', REGISTRY);
    await expect(remove()).rejects.toThrow('busy');
    release();
    expect(await stateOf()).toBe('active');
    await registerCodeReviewTarget(current, owner);
    expect(await tabsOf(review)).toHaveLength(1);
    expect(await remove()).toEqual([]);
    expect(await tabsOf(review)).toEqual([]);
  });

  it('keeps only its own worktree while the list of review chats cannot be read', async () => {
    const registry = read(REGISTRY);
    if (registry === undefined) throw new Error('Expected the registry');
    put({ [REGISTRY]: '{ damaged' });
    expect(await remove('another-worktree')).toEqual([
      expect.stringContaining('legacy review chats'),
    ]);
    await expect(remove()).rejects.toThrow('legacy review chats');
    put({ [REGISTRY]: registry });
    expect(await tabsOf(review)).toHaveLength(1);
    expect(await remove()).toEqual([]);
    expect(await tabsOf(review)).toEqual([]);
  });

  it('lets its worktree go once the chat is gone, with a warning about the rest', async () => {
    const retire = jest
      .spyOn(terminalPersistenceStore, 'retireTerminalRecord')
      .mockImplementation(({ projectId }) =>
        projectId === CODE_REVIEW_CHAT_PROJECT_ID
          ? Promise.reject(new Error('terminal record busy'))
          : Promise.resolve(true),
      );
    expect(await remove()).toEqual([
      expect.stringContaining('terminal record busy'),
    ]);
    retire.mockRestore();
    expect(await tabsOf(review)).toEqual([]);
  });
});

describe('an archived worktree', () => {
  const createdAt = '2026-11-01T00:00:00.000Z';
  const archiveStorage = (): typeof ArchiveStorage =>
    jest.requireMock<typeof ArchiveStorage>(
      '../lib/daemon-archive-storage-route',
    );
  const manifestPath = (): string =>
    getArchivedContainerManifestPath(owner.projectId, owner.worktreeId);
  async function archive(withGit = false): Promise<string> {
    const commit = 'a'.repeat(40);
    const repository = { repoId: '__single_repo__', repoName: 'app' };
    const manifest = {
      kind: 'worktree' as const,
      projectId: owner.projectId,
      id: owner.worktreeId,
      name: 'Retained review',
      createdAt,
      archivedAt: '2026-11-16T00:00:00.000Z',
      expiresAt: '2026-11-23T00:00:00.000Z',
      retentionDays: 7,
      chatCount: 1,
      archivedChatCount: 0,
      executionCount: 0,
    };
    if (!withGit) {
      await commitArchivedContainer({ ...manifest, version: 1 });
      return dirname(manifestPath());
    }
    await commitArchivedContainer({
      ...manifest,
      version: 2,
      lockedAt: createdAt,
      workspaceType: 'single-repo',
      originalWorktree: {
        uuid: '6d3f0f0e-4c1b-4a57-9d55-0c6a3c1f7b21',
        displayName: owner.worktreeId,
        storageKey: owner.worktreeId,
        branchName: 'review',
        createdAt,
      },
      gitState: {
        version: 1,
        diffFormatVersion: 1,
        repositories: [
          {
            ...repository,
            relativePath: '.',
            referenceRepoPath: join(root, 'gone-source'),
            comparisonBaseCommit: commit,
            headCommit: commit,
            indexSnapshotCommit: commit,
            worktreeSnapshotCommit: commit,
            snapshotRef: `refs/app/archived-containers/${owner.projectId}/${owner.worktreeId}/__single_repo__`,
          },
        ],
      },
      gitChanges: { status: 'unavailable', capturedAt: createdAt },
      pullRequestMetadata: {
        capturedAt: createdAt,
        repositories: [{ ...repository, status: 'unavailable' }],
      },
    });
    return dirname(manifestPath());
  }
  const listed = async (
    list = listArchivedContainerManifests,
  ): Promise<string[]> => (await list(owner.projectId)).map(({ id }) => id);

  it('is deleted only after its review chats are gone, and stays when anything fails', async () => {
    put({
      [`workspaces/${owner.projectId}/worktrees.json`]: JSON.stringify({
        version: 2,
        worktrees: [],
      }),
    });
    await registerCodeReviewTarget(key, owner);
    await fixture.createChat(scope);
    teardown = (): Promise<void> => Promise.reject(new Error('producer alive'));
    expect(await removeReviews()).toEqual([
      expect.stringContaining('producer alive'),
    ]);
    await archive();
    const saved = readFileSync(manifestPath(), 'utf8');
    const remove = (): Promise<unknown> =>
      purgeArchivedContainer(owner.projectId, owner.worktreeId, {
        operation: 'core.archive.container.delete',
      });
    const inDaemon = jest
      .spyOn(archiveStorage(), 'purgeArchivedContainerInDaemon')
      .mockRejectedValue(new Error('archive I/O reached'));
    await expect(remove()).rejects.toThrow('producer alive');
    teardown = (): Promise<void> => Promise.resolve();
    jest
      .spyOn(archiveStorage(), 'requireArchivePurgeDaemon')
      .mockRejectedValueOnce(new Error('archive service offline'));
    await expect(remove()).rejects.toThrow('archive service offline');
    expect(inDaemon).not.toHaveBeenCalled();
    expect((await listCodeReviewTargets())[key]?.state).toBe('retiring');
    expect(await tabsOf()).toHaveLength(1);
    await expect(remove()).rejects.toThrow('archive I/O reached');
    expect(inDaemon.mock.calls).toEqual([
      [
        expect.objectContaining({
          workspaceId: owner.projectId,
          archiveId: owner.worktreeId,
          expectedCreatedAt: createdAt,
        }),
        false,
        'core.archive.container.delete',
      ],
    ]);
    expect(await listCodeReviewTargets()).toEqual({});
    expect(await tabsOf()).toEqual([]);
    expect(readFileSync(manifestPath(), 'utf8')).toBe(saved);
  });

  describe('that shares its ID with a worktree', () => {
    const shared = {
      projectId: owner.projectId,
      worktreeId: '6d3f0f0e-4c1b-4a57-9d55-0c6a3c1f7b21',
    };
    const review = buildCodeReviewScopeKey(shared.projectId, shared.worktreeId);
    const list = `workspaces/${shared.projectId}/worktrees.json`;
    const row = {
      uuid: shared.worktreeId,
      displayName: 'task',
      branchName: 'topic',
      createdAt,
    };
    const listFile = (...worktrees: object[]): string =>
      JSON.stringify({ version: 2, worktrees });
    const plan = 'plan-old';
    const planRegistry = 'plan-explore-chats/registry.json';
    const planWords = `app-workspaces/${PLAN_EXPLORE_CHAT_PROJECT_ID}/attachments/${plan}/old.txt`;
    const oldChats = async (): Promise<unknown> => {
      const plans: unknown = JSON.parse(read(planRegistry) ?? 'null');
      return {
        review: (await listCodeReviewTargets())[review]?.state,
        reviewChats: (await tabsOf(reviewScope(review))).length,
        plans,
        planWords: read(planWords),
      };
    };
    const KEPT = {
      review: 'active',
      reviewChats: 1,
      plans: { version: 1, targets: { [plan]: shared } },
      planWords: 'Old plan words',
    };
    const GONE = {
      review: undefined,
      reviewChats: 0,
      plans: { version: 1, targets: {} },
      planWords: undefined,
    };
    const deleteArchive = (): Promise<boolean> =>
      purgeArchivedContainer(shared.projectId, shared.worktreeId, {
        operation: 'core.archive.container.delete',
      });
    const cleanWorktree = (): Promise<string[]> =>
      cleanupPersistedWorktreeData(shared.projectId, shared.worktreeId);

    async function archiveBeside(restoredTo?: string): Promise<void> {
      expect(
        getWorktreeAttachmentsDir(PLAN_EXPLORE_CHAT_PROJECT_ID, plan),
      ).toBe(dirname(at(planWords)));
      await registerCodeReviewTarget(review, shared);
      await fixture.createChat(reviewScope(review));
      put({
        [list]: listFile(row),
        [planRegistry]: JSON.stringify(KEPT.plans),
        [planWords]: KEPT.planWords,
      });
      await commitArchivedContainer({
        version: 1,
        kind: 'worktree',
        projectId: shared.projectId,
        id: shared.worktreeId,
        name: 'Shared ID',
        createdAt,
        archivedAt: '2026-11-16T00:00:00.000Z',
        expiresAt: '2026-11-23T00:00:00.000Z',
        retentionDays: 7,
        chatCount: 1,
        archivedChatCount: 0,
        executionCount: 0,
        restoredTo: restoredTo
          ? {
              kind: 'worktree',
              id: restoredTo,
              restoredAt: createdAt,
              createdAt,
            }
          : undefined,
      });
      expect(await listed()).toEqual([row.uuid]);
      expect(await oldChats()).toEqual(KEPT);
    }

    it.each([true, false])(
      'leaves the old chats to the worktree when it is deleted, and they go with the worktree: marked as restored: %s',
      async (restored) => {
        await archiveBeside(restored ? shared.worktreeId : undefined);
        expect(await deleteArchive()).toBe(true);
        expect(await listed()).toEqual([]);
        expect(await oldChats()).toEqual(KEPT);
        put({ [list]: listFile() });
        expect(await cleanWorktree()).toEqual([]);
        expect(await oldChats()).toEqual(GONE);
      },
    );

    it.each<[string, string, string | undefined]>([
      ['cannot be read', 'unreadable', '{'],
      ['has a row that cannot be read', 'partial', listFile({ uuid: 'other' })],
      ['is not there', 'absent', undefined],
    ])(
      'leaves the old chats when it is deleted and the list of worktrees %s',
      async (_, reason, content) => {
        const warn = jest
          .spyOn(mainProcessLogging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        await archiveBeside();
        if (content === undefined) rmSync(at(list));
        else put({ [list]: content });
        expect(await deleteArchive()).toBe(true);
        expect(await listed()).toEqual([]);
        expect(await oldChats()).toEqual(KEPT);
        expect(warn).toHaveBeenCalledWith(
          '[archived-containers] Could not tell if a worktree still has the ID of an archive, so its old chats are not removed',
          {
            reason,
            projectId: shared.projectId,
            containerId: shared.worktreeId,
          },
        );
      },
    );

    const restoredAs = {
      ...shared,
      worktreeId: 'b1f7c0de-52a4-4d0b-8a36-90b5f1e2c7d4',
    };

    it.each<[string, string | undefined]>([
      ['cannot be read', '{'],
      ['is not there', undefined],
    ])(
      'moves the old plan chats to the worktree it was restored as when the list of worktrees %s',
      async (_, content) => {
        await archiveBeside(restoredAs.worktreeId);
        if (content === undefined) rmSync(at(list));
        else put({ [list]: content });
        expect(await deleteArchive()).toBe(true);
        expect(await listed()).toEqual([]);
        expect(await oldChats()).toEqual({
          ...KEPT,
          plans: { version: 1, targets: { [plan]: restoredAs } },
        });
      },
    );

    it('leaves the old chats to a listed worktree when it was restored under another ID', async () => {
      await archiveBeside(restoredAs.worktreeId);
      expect(await deleteArchive()).toBe(true);
      expect(await listed()).toEqual([]);
      expect(await oldChats()).toEqual(KEPT);
    });
  });

  describe('a person chose to discard', () => {
    let directory: string;
    let short: string;
    let files: Files;
    let discard: () => Promise<boolean>;
    beforeEach(async () => {
      jest
        .spyOn(archiveIoRunner, 'runArchiveIoRequest')
        .mockImplementation(
          <T extends ArchiveIoOperationType>(
            request: Extract<ArchiveIoOperationRequest, { type: T }>,
          ) =>
            executeArchiveIoRequest<T>(request, new AbortController().signal, {
              progress: (): void => undefined,
              child: {
                started: (): void => undefined,
                exited: (): void => undefined,
              },
            }),
        );
      directory = await archive(true);
      short = directory.slice(root.length + 1);
      put({
        [`${short}/summary.md`]: 'Archived summary',
        [`${short}/attachments/note.txt`]: 'Attached',
      });
      files = tree(short);
      expect(Object.keys(files)).toHaveLength(3);
      const { dev, ino, birthtimeMs } = lstatSync(directory);
      discard = (): Promise<boolean> =>
        purgeArchivedContainerForDiscard(owner.projectId, owner.worktreeId, {
          expectedIdentity: { dev, ino, birthtimeMs },
          releaseGitState: () => Promise.resolve(),
        });
    });

    it.each(['whole', 'emptied to its manifest by an earlier version'])(
      'stays listed with its files when that fails, and a retry removes it even with its repository gone: %s',
      async (state) => {
        if (state !== 'whole') {
          rmSync(join(directory, 'summary.md'));
          rmSync(join(directory, 'attachments'), { recursive: true });
          files = tree(short);
        }
        jest
          .spyOn(archiveStorage(), 'purgeArchivedContainerInDaemon')
          .mockRejectedValueOnce(new Error('archive service offline'));
        await expect(discard()).rejects.toThrow('archive service offline');
        expect(tree(short)).toEqual(files);
        expect(await listed()).toEqual([owner.worktreeId]);
        expect(await discard()).toBe(true);
        expect(readdirSync(dirname(directory))).toEqual([]);
        expect(await listed()).toEqual([]);
      },
    );

    it('is kept when another folder took its place', async () => {
      renameSync(directory, at('confirmed-archive'));
      cpSync(at('confirmed-archive'), directory, { recursive: true });
      await expect(discard()).rejects.toThrow(
        'The archived worktree changed identity; it was preserved.',
      );
      expect(tree(short)).toEqual(files);
      expect(await listed()).toEqual([owner.worktreeId]);
    });

    it('is gone from the list once set aside, does not block deleting its project, and hides no other odd folder', async () => {
      const uuid = '0b6f7a52-3c1d-4e8f-9a70-5d2c4b1e6f38';
      const archives = dirname(directory);
      const strictly = (): Promise<string[]> =>
        listed(listArchivedContainerManifestsStrict);
      mkdirSync(join(archives, `.deleting-${owner.worktreeId}-${uuid}`));
      expect(await strictly()).toEqual([owner.worktreeId]);
      for (const name of [
        `.deleting-${owner.worktreeId}`,
        `.deleting-${uuid}`,
        `.deleting--${uuid}`,
        `.deleting-Review-${uuid}`,
        `.deleting-${owner.worktreeId}-${uuid}.bak`,
        `.deleting-${owner.worktreeId}-${uuid.slice(0, -1)}`,
        `deleting_${owner.worktreeId}-${uuid}`,
        `.other-${owner.worktreeId}-${uuid}`,
      ]) {
        mkdirSync(join(archives, name));
        await expect(strictly()).rejects.toThrow('Invalid containerId');
        rmSync(join(archives, name), { recursive: true });
      }
      put({
        'workspaces/index.json': JSON.stringify({
          version: 1,
          workspaces: [
            {
              id: owner.projectId,
              name: 'Review project',
              type: 'multi-repo',
              color: 'blue',
              collapsed: false,
              order: 0,
            },
          ],
        }),
        [`workspaces/${owner.projectId}/workspace.json`]: JSON.stringify({
          version: 1,
          type: 'multi-repo',
          repos: [],
        }),
      });
      const { installRoutedW5GoldenStore } =
        await import('../lib/__tests__/fixtures/w5-routed-golden-store');
      const { deleteWorkspace } = await import('../lib/workspace-deletion');
      const closeStore = await installRoutedW5GoldenStore();
      try {
        const unlink = fsPromises.unlink;
        const interrupted = jest
          .spyOn(fsPromises, 'unlink')
          .mockImplementation((path) =>
            String(path).includes('.deleting-')
              ? Promise.reject(new Error('delete interrupted'))
              : unlink(path),
          );
        expect(await discard()).toBe(true);
        interrupted.mockRestore();
        expect(existsSync(directory)).toBe(false);
        expect(await listed()).toEqual([]);
        expect(readdirSync(archives)).toHaveLength(2);
        expect(
          await deleteWorkspace({
            workspaceId: owner.projectId,
            source: 'multi_repo_workspace_delete',
          }),
        ).toMatchObject({ removed: 'code' });
        expect(existsSync(archives)).toBe(false);
        expect(read('workspaces/index.json')).not.toContain(owner.projectId);
      } finally {
        await closeStore();
      }
    }, 60_000);
  });

  describe('whose ID also belongs to a worktree that goes first', () => {
    const shared = {
      projectId: owner.projectId,
      worktreeId: '6d3f0f0e-4c1b-4a57-9d55-0c6a3c1f7b21',
    };
    const review = buildCodeReviewScopeKey(shared.projectId, shared.worktreeId);
    const plan = 'plan-old';
    const planRegistry = 'plan-explore-chats/registry.json';
    const planWords = `app-workspaces/${PLAN_EXPLORE_CHAT_PROJECT_ID}/attachments/${plan}/old.txt`;
    const KEPT = {
      review: 'active',
      reviewChats: 1,
      plans: { version: 1, targets: { [plan]: shared } },
      planWords: 'Old plan words',
    };
    const GONE = {
      review: undefined,
      reviewChats: 0,
      plans: { version: 1, targets: {} },
      planWords: undefined,
    };
    const record = (): string =>
      getArchivedContainerManifestPath(shared.projectId, shared.worktreeId);
    const oldChats = async (): Promise<unknown> => {
      const plans: unknown = JSON.parse(read(planRegistry) ?? 'null');
      return {
        review: (await listCodeReviewTargets())[review]?.state,
        reviewChats: (await tabsOf(reviewScope(review))).length,
        plans,
        planWords: read(planWords),
      };
    };
    const removeWorktree = (failWhileChatsStay = true): Promise<string[]> =>
      cleanupPersistedWorktreeData(shared.projectId, shared.worktreeId, {
        failWhileChatsStay,
      });
    const archiveBeside = (
      restoredTo?: string,
      id = shared.worktreeId,
    ): Promise<unknown> =>
      commitArchivedContainer({
        version: 1,
        kind: 'worktree',
        projectId: shared.projectId,
        id,
        name: 'Shared ID',
        createdAt,
        archivedAt: '2026-11-16T00:00:00.000Z',
        expiresAt: '2026-11-23T00:00:00.000Z',
        retentionDays: 7,
        chatCount: 1,
        archivedChatCount: 0,
        executionCount: 0,
        restoredTo: restoredTo
          ? {
              kind: 'worktree',
              id: restoredTo,
              restoredAt: createdAt,
              createdAt,
            }
          : undefined,
      });

    beforeEach(async () => {
      expect(
        getWorktreeAttachmentsDir(PLAN_EXPLORE_CHAT_PROJECT_ID, plan),
      ).toBe(dirname(at(planWords)));
      await registerCodeReviewTarget(review, shared);
      await fixture.createChat(reviewScope(review));
      put({
        [`workspaces/${shared.projectId}/worktrees.json`]: JSON.stringify({
          version: 2,
          worktrees: [],
        }),
        [planRegistry]: JSON.stringify(KEPT.plans),
        [planWords]: KEPT.planWords,
      });
      expect(await oldChats()).toEqual(KEPT);
    });

    it.each([true, false])(
      'keeps the old review and plan chats without a failure, and takes them along when it is deleted: chats that stay count as a failure: %s',
      async (failWhileChatsStay) => {
        await archiveBeside();
        expect(await removeWorktree(failWhileChatsStay)).toEqual([]);
        expect(await oldChats()).toEqual(KEPT);
        expect(
          await purgeArchivedContainer(shared.projectId, shared.worktreeId, {
            operation: 'core.archive.container.delete',
          }),
        ).toBe(true);
        expect(await oldChats()).toEqual(GONE);
      },
    );

    it('keeps these chats when it has the older name of the worktree, also beside a marked archive with the present ID', async () => {
      const worktreeId = 'b1f6a2de-52c7-4f0e-8a3b-9d1c7e5f2a64';
      await archiveBeside();
      await archiveBeside(worktreeId, worktreeId);
      expect(
        await cleanupPersistedWorktreeData(shared.projectId, worktreeId, {
          failWhileChatsStay: true,
          captured: {
            workspaceId: shared.projectId,
            worktreeId,
            storageKey: shared.worktreeId,
            checkoutName: 'older-name',
          },
        }),
      ).toEqual([]);
      expect(await oldChats()).toEqual(KEPT);
      expect(
        await purgeArchivedContainer(shared.projectId, shared.worktreeId, {
          operation: 'core.archive.container.delete',
        }),
      ).toBe(true);
      expect(await oldChats()).toEqual(GONE);
    });

    it.each<[string, () => void]>([
      ['is missing', (): void => rmSync(record())],
      ['is damaged', (): void => writeFileSync(record(), '{ damaged')],
      [
        'is from a newer version',
        (): void => {
          const saved: unknown = JSON.parse(readFileSync(record(), 'utf8'));
          writeFileSync(
            record(),
            JSON.stringify(Object.assign({}, saved, { version: 99 })),
          );
        },
      ],
    ])('keeps these chats when its record %s', async (_, change) => {
      await archiveBeside(shared.worktreeId);
      change();
      expect(await removeWorktree()).toEqual([]);
      expect(await oldChats()).toEqual(KEPT);
    });

    it('keeps these chats when its folder cannot be looked at', async () => {
      await archiveBeside(shared.worktreeId);
      const look = fsPromises.lstat;
      jest
        .spyOn(fsPromises, 'lstat')
        .mockImplementation((...args: Parameters<typeof look>) =>
          args[0] === dirname(record())
            ? Promise.reject(
                Object.assign(new Error('EACCES'), { code: 'EACCES' }),
              )
            : look(...args),
        );
      expect(await removeWorktree()).toEqual([]);
      expect(await oldChats()).toEqual(KEPT);
    });

    it.each<[string, string | undefined]>([
      ['is marked as restored to this worktree', shared.worktreeId],
      ['is marked as restored to another worktree', 'another-worktree'],
      ['is not there', undefined],
    ])(
      'leaves these chats to the worktree when it %s',
      async (_, restoredTo) => {
        if (restoredTo) await archiveBeside(restoredTo);
        expect(existsSync(record())).toBe(restoredTo !== undefined);
        expect(await removeWorktree()).toEqual([]);
        expect(await oldChats()).toEqual(GONE);
      },
    );
  });
});

describe('a review read by the app and by the background service', () => {
  const workspace = 'review-equivalence';
  const worktreeId = '0b6ad6b6-5d1e-4b8e-9d0f-5a1f0f4e2b11';
  const params = { scope: { projectId: workspace, worktreeId } };
  let gitHost: ReturnType<typeof createGitReadHost> | undefined;
  let checkout: string;
  afterEach(async () => {
    await gitHost?.stop(new AbortController().signal);
    gitHost = undefined;
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    });
  }
  function initialize(cwd: string, files: Files): void {
    git(cwd, 'init', '--quiet', '-b', 'main');
    git(cwd, 'config', 'user.email', 'golden@example.com');
    git(cwd, 'config', 'user.name', 'Golden');
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(cwd, name), content);
    if (Object.keys(files).length === 0) return;
    git(cwd, 'add', '.');
    git(cwd, 'commit', '--quiet', '-m', 'base');
    git(cwd, 'switch', '--quiet', '-c', 'topic');
  }
  const edit = (name: string, content: string | Buffer = 'changed\n'): void =>
    writeFileSync(join(checkout, name), content);
  function script(name: string, body: string): string {
    const path = join(root, `${name}.sh`);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  }
  beforeEach(() => {
    const base = `workspaces/${workspace}`;
    checkout = at(`${base}/worktrees/task`);
    put({
      [`${base}/worktrees/task/`]: '',
      'workspaces/index.json': JSON.stringify({
        version: 1,
        workspaces: [
          {
            id: workspace,
            name: workspace,
            type: 'single-repo',
            color: '#fff',
          },
        ],
      }),
      [`${base}/workspace.json`]: JSON.stringify({
        version: 1,
        type: 'single-repo',
        repoPath: checkout,
        repos: [],
      }),
      [`${base}/worktrees.json`]: JSON.stringify({
        version: 2,
        worktrees: [
          {
            uuid: worktreeId,
            displayName: 'task',
            branchName: 'topic',
            createdAt: 'now',
            trackedBaseBranch: 'main',
          },
        ],
      }),
    });
    registerWorkspaceTypes(new Map([[workspace, 'single-repo']]));
  });
  const commitBase = (): void =>
    initialize(checkout, {
      'kept.txt': 'kept\n',
      'moved.txt': 'moved\n',
      'gone.txt': 'gone\n',
    });

  async function daemonAnswer(): Promise<unknown> {
    const host = createGitReadHost({
      os: process.platform === 'linux' ? 'linux' : 'darwin',
      environment: process.env,
      probeDirectory: root,
    });
    gitHost = host;
    const readSavedExecutablePath = (): Promise<string> => Promise.resolve('');
    const hosts = createRecordedWorkerGitHosts({
      dataRoot: realpathSync(root),
      authorityId: 'local',
      recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
      os: process.platform,
      arch: process.arch,
      git: {
        read: (request, cwd, { signal, environment }) =>
          host.repository.readRepository({
            read: request,
            cwd,
            signal,
            readSavedExecutablePath,
            ...(environment && { environment }),
          }),
        selectExecutable: (request) =>
          host.repository.selectExecutable({
            ...request,
            readSavedExecutablePath,
          }),
      },
    });
    const { queries } = createCoreReviewReadModule(hosts.review).handlers;
    return await Reflect.apply(queries['core.review.get'], undefined, [
      params,
      {
        signal: new AbortController().signal,
        execution: daemonGitRequestExecution('repository-read'),
      },
    ]);
  }
  async function sameAnswer(between = (): void => undefined): Promise<unknown> {
    const answered = (answer: Promise<unknown>): Promise<unknown> =>
      answer.then(
        (result) => ({ result }),
        (error: unknown) => ({
          refusal:
            error instanceof CanopyOperationError ? error.payload : error,
        }),
      );
    const { queries } = createCoreReviewAdapter();
    const inApp = await answered(
      Promise.resolve(
        Reflect.apply(queries['core.review.get'], undefined, [
          params,
          { signal: new AbortController().signal },
        ]),
      ),
    );
    between();
    const inDaemon = await answered(daemonAnswer());
    expect(JSON.stringify(inDaemon)).toBe(JSON.stringify(inApp));
    return inApp;
  }

  const state = (fields: object): string =>
    JSON.stringify({
      version: 1,
      armed: false,
      commentThreads: [],
      diagrams: {},
      ...fields,
    });
  it.each<[string, string | undefined, () => void]>([
    ['nothing changed or stored', undefined, commitBase],
    [
      'a requested review over every kind of change',
      state({ armed: true, armedAt: '2026-12-01T00:00:00.000Z' }),
      (): void => {
        commitBase();
        edit('kept.txt');
        edit('new.txt');
        git(checkout, 'mv', 'moved.txt', 'renamed.txt');
        git(checkout, 'rm', '--quiet', 'gone.txt');
        edit('blob.bin', Buffer.from([0, 1, 2, 255]));
      },
    ],
    [
      'a stored thread this version cannot read',
      state({ commentThreads: [{ unreadable: true }] }),
      (): void => {
        commitBase();
        edit('kept.txt');
      },
    ],
    ['a damaged review file', '{ not json', commitBase],
    [
      'a repository with no commit',
      undefined,
      (): void => {
        initialize(checkout, {});
        edit('first.txt');
      },
    ],
  ])('is the same for %s', async (_label, stored, prepare) => {
    prepare();
    const short = `workspaces/${workspace}/worktree-data/${worktreeId}/code-review.json`;
    expect(getCodeReviewStateFilePath(workspace, worktreeId)).toBe(at(short));
    expect(realpathSync(getWorktreeDir(workspace, worktreeId))).toBe(
      realpathSync(checkout),
    );
    if (stored !== undefined) put({ [short]: stored });
    const answer = JSON.stringify(await sameAnswer());
    expect(answer).toContain('"fingerprint"');
    expect(answer.includes('"armed":true')).toBe(
      stored?.includes('"armed":true') === true,
    );
  });

  it('runs no diff or text conversion program the repository configures', async () => {
    commitBase();
    const ran = join(root, 'ran');
    const program = script('driver', `echo ran >> '${ran}'\ncat "$1"`);
    git(checkout, 'config', 'diff.external', program);
    git(checkout, 'config', 'diff.golden.textconv', program);
    edit('.gitattributes', '*.txt diff=golden\n');
    edit('kept.txt');
    expect(await sameAnswer()).toHaveProperty('result.fingerprint');
    expect(existsSync(ran)).toBe(false);
  });

  async function withEnvironment(
    variables: Files,
    work: () => Promise<void>,
  ): Promise<void> {
    const globalConfig = join(root, 'empty-global-gitconfig');
    writeFileSync(globalConfig, '');
    const inherited: Files = {
      SSH_ASKPASS_REQUIRE: 'force',
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      ...variables,
    };
    const saved = Object.keys(inherited).map(
      (name) => [name, process.env[name]] as const,
    );
    Object.assign(process.env, inherited);
    try {
      await work();
    } finally {
      for (const [name, value] of saved)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  }
  async function behindSignIn(
    work: (requests: () => number) => Promise<void>,
  ): Promise<void> {
    const ran = join(root, 'askpass-ran');
    const askpass = (name: string): string =>
      script(name, `echo ${name} >> '${ran}'\necho secret`);
    git(checkout, 'config', 'core.askPass', askpass('config'));
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="golden"' });
      response.end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/r.git`;
    git(checkout, 'config', 'remote.origin.url', url);
    try {
      await withEnvironment(
        { GIT_ASKPASS: askpass('git'), SSH_ASKPASS: askpass('ssh') },
        () => work(() => requests),
      );
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
    expect(requests).toBeGreaterThan(0);
    expect(existsSync(ran)).toBe(false);
  }

  it('never opens a sign-in prompt to look up the default branch in the background', async () => {
    commitBase();
    git(checkout, 'branch', '--quiet', '-D', 'main');
    edit('kept.txt');
    await behindSignIn(async () =>
      expect(await daemonAnswer()).toHaveProperty('fingerprint'),
    );
    const seen = join(root, 'ssh-environment');
    git(
      checkout,
      'config',
      'core.sshCommand',
      script(
        'ssh-transport',
        `echo "\${SSH_ASKPASS_REQUIRE-unset} \${SSH_ASKPASS-unset} \${GIT_ASKPASS-unset}" >> '${seen}'\nexit 255`,
      ),
    );
    git(checkout, 'config', 'ssh.variant', 'simple');
    git(checkout, 'config', 'remote.origin.url', 'ssh://golden@127.0.0.1/r');
    await gitHost?.stop(new AbortController().signal);
    await withEnvironment(
      { GIT_ASKPASS: '/askpass', SSH_ASKPASS: '/askpass', DISPLAY: ':0' },
      async () => expect(await daemonAnswer()).toHaveProperty('fingerprint'),
    );
    const runs = readFileSync(seen, 'utf8').trim().split('\n');
    expect(new Set(runs)).toEqual(new Set(['never unset unset']));
  });

  it('of a partial clone fetches what it lacks, and is refused the same way without a prompt when it cannot', async () => {
    const origin = at('origin');
    mkdirSync(origin);
    initialize(origin, { 'kept.txt': 'base\n', 'other.txt': 'same\n' });
    git(origin, 'config', 'uploadpack.allowFilter', 'true');
    writeFileSync(join(origin, 'kept.txt'), 'topic\n');
    git(origin, 'commit', '--quiet', '-am', 'topic');
    const clone = (): void => {
      rmSync(checkout, { recursive: true });
      const filter = ['--filter=blob:none', '--branch', 'topic'];
      git(root, 'clone', '--quiet', ...filter, `file://${origin}`, checkout);
      edit('kept.txt');
    };
    const missing = (): number =>
      git(checkout, 'rev-list', '--objects', '--missing=print', '--all')
        .split('\n')
        .filter((line) => line.startsWith('?')).length;
    clone();
    expect(missing()).toBe(1);
    expect(await sameAnswer()).toHaveProperty('result.fingerprint');
    expect(missing()).toBe(0);
    await gitHost?.stop(new AbortController().signal);
    clone();
    await behindSignIn(async (requests) => {
      let byApp = 0;
      expect(
        await sameAnswer(() => {
          byApp = requests();
        }),
      ).toMatchObject({
        refusal: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(byApp).toBeGreaterThan(0);
      expect(requests()).toBeGreaterThan(byApp);
    });
    expect(missing()).toBe(1);
  });
});
