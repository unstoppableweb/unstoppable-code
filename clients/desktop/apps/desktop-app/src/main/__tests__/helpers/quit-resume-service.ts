import {
  execFile,
  fork,
  type ChildProcess,
  type Serializable,
} from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type * as Esbuild from 'esbuild';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import { daemonWorkerEntry } from '../../../../../core-daemon/src/__tests__/daemon-bundle-fixture';

const MODEL = join(__dirname, 'quit-resume-service-model.ts');
const SDK = '@anthropic-ai/claude-agent-sdk';
export const WORKTREE_KEY = 'wt-main';
const STOP_LIMIT_MS = 30_000;
const GATE = 'files-may-arrive';
const LAST_FILE = 'z-last.txt';

export const SCOPE = {
  projectId: 'quit-resume',
  worktreeId: '00000000-0000-4000-8000-000000009909',
};

export async function until<T>(
  what: string,
  read: () => Promise<T | undefined | false> | T | undefined | false,
): Promise<T> {
  for (let tries = 0; tries < 1_000; tries += 1) {
    const found = await read();
    if (found) return found;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

let bundle: Promise<string> | undefined;

async function buildService(): Promise<string> {
  const outfile = join(dirname(daemonWorkerEntry()), 'quit-resume.cjs');
  await jest.requireActual<typeof Esbuild>('esbuild').build({
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    external: ['node:*'],
    logLevel: 'silent',
    banner: {
      js: "const moduleUrl = require('node:url').pathToFileURL(__filename).href;",
    },
    define: {
      'import.meta.url': 'moduleUrl',
      __CANOPY_E2E__: 'false',
      __CANOPY_LOCAL_ONLY__: 'false',
      __CANOPY_SELF_HOST__: 'false',
      __CANOPY_MOCK_LLM_BASE_URL__: 'undefined',
      __CANOPY_LINEAR_API_BASE_URL__: 'undefined',
      __CANOPY_JIRA_API_BASE_URL__: 'undefined',
    },
    entryPoints: [join(__dirname, 'quit-resume-service-entry.ts')],
    outfile,
    plugins: [
      {
        name: 'stand-in-model',
        setup: (build): void => {
          build.onResolve({ filter: new RegExp(`^${SDK}$`) }, ({ importer }) =>
            importer === MODEL ? undefined : { path: MODEL },
          );
        },
      },
    ],
  });
  return outfile;
}

export const serviceBundle = (): Promise<string> => (bundle ??= buildService());

interface Ending {
  readonly code: number | null;
  readonly error: Error;
}

interface Running {
  readonly process: ChildProcess;
  readonly ended: Promise<Ending>;
}

const tell = (process: ChildProcess, message: Serializable): void => {
  process.send(message, () => undefined);
};

async function endingOf(process: ChildProcess): Promise<Ending> {
  let stderr = '';
  process.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4_000);
  });
  const read = process.stderr && once(process.stderr, 'close');
  await once(process, 'exit');
  await Promise.race([read, delay(1_000, undefined, { ref: false })]);
  const { exitCode: code, signalCode } = process;
  const how = String(code ?? signalCode);
  return { code, error: new Error(`The service ended (${how}): ${stderr}`) };
}

export type Checkout =
  | 'ready'
  | 'creating'
  | 'failed'
  | 'removed'
  | 'unreadable';

export interface WaitingMessage {
  readonly id: string;
  readonly messageId: string;
  readonly text: string;
  readonly reason: string | undefined;
  readonly files: readonly string[];
}

interface WorktreeRow {
  readonly uuid: string;
  readonly displayName?: string;
  readonly branchName: string;
  readonly setupPhase: string;
  readonly creation?: {
    readonly state: string;
    readonly phase: string;
    readonly checkouts?: readonly { readonly checkoutPath: string }[];
  };
}

export interface Service {
  readonly dataRoot: string;
  readonly dataRootHash: string;
  readonly ownerSecret: Buffer;
  readonly authorityId: string;
  readonly prompts: readonly string[];
  readonly modes: readonly string[];
  readonly hadFiles: readonly boolean[];
  readonly cards: readonly string[];
  endpoint(): { readonly path: string; readonly tokenRef: string };
  start(buildVersion?: string): Promise<void>;
  stop(reason: string): Promise<void>;
  crash(): Promise<void>;
  checkout(state: Checkout): Promise<void>;
  holdFiles(): Promise<void>;
  releaseFiles(): Promise<void>;
  filesOf(worktreeId: string): Promise<'no folder' | 'arriving' | 'there'>;
  worktree(worktreeId: string): Promise<WorktreeRow>;
  completeFolder(worktreeId: string): Promise<void>;
  statuses(): Promise<Readonly<Record<string, string>>>;
  wake(chatId: string): void;
  finishAnswers(): void;
  holdAnswers(): void;
  close(): Promise<void>;
}

function worktreesFile(state: Checkout | 'untouched'): object {
  const setup = state === 'creating' || state === 'failed';
  return {
    version: 2,
    worktrees:
      state === 'removed'
        ? []
        : [
            {
              uuid: SCOPE.worktreeId,
              storageKey: WORKTREE_KEY,
              displayName: WORKTREE_KEY,
              branchName: 'main',
              createdAt: '2026-12-29T00:00:00.000Z',
              ...(state !== 'untouched' && {
                setupPhase: setup ? 'git-pending' : 'git-ready',
                creation: {
                  operationId: 'create-worktree',
                  state:
                    state === 'failed'
                      ? 'recovery-required'
                      : setup
                        ? 'pending'
                        : 'complete',
                  phase: setup ? 'reserved' : 'git-ready',
                  checkouts: [],
                },
              }),
            },
          ],
  };
}

async function seed(root: string, dataRoot: string): Promise<void> {
  const { projectId } = SCOPE;
  const project = join('workspaces', projectId);
  const workspace = { id: projectId, type: 'single-repo' };
  const files: Readonly<Record<string, object>> = {
    [join('workspaces', 'index.json')]: {
      version: 1,
      workspaces: [{ ...workspace, name: 'Quit and resume', color: '#fff' }],
    },
    [join(project, 'workspace.json')]: {
      ...workspace,
      version: 1,
      repoPath: join(root, 'repo'),
      repos: [],
    },
    [join(project, 'worktrees.json')]: worktreesFile('untouched'),
  };
  for (const folder of [
    join(root, 'repo'),
    join(dataRoot, project, 'worktrees', WORKTREE_KEY),
  ])
    await mkdir(folder, { recursive: true });
  for (const [file, contents] of Object.entries(files))
    await writeFile(join(dataRoot, file), JSON.stringify(contents));
}

function gitIn(root: string): (...args: string[]) => Promise<unknown> {
  const git = promisify(execFile);
  return (...args) =>
    git('git', args, {
      cwd: join(root, 'repo'),
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: devNull,
      },
    });
}

async function commitSlowFile(root: string): Promise<void> {
  const repo = join(root, 'repo');
  const run = gitIn(root);
  await writeFile(join(root, GATE), '');
  await run('init', '--quiet', '--initial-branch=main');
  for (const [key, value] of Object.entries({
    'user.email': 'golden@example.com',
    'user.name': 'Golden',
    'filter.slow.clean': 'cat',
    'filter.slow.smudge': `i=0; while [ ! -e '${join(root, GATE)}' ] && [ $i -lt 1200 ]; do i=$((i+1)); sleep 0.05; done; cat`,
  }))
    await run('config', key, value);
  await writeFile(join(repo, '.gitattributes'), `${LAST_FILE} filter=slow\n`);
  await writeFile(join(repo, 'README.md'), 'first\n');
  await writeFile(join(repo, LAST_FILE), 'last\n');
  await run('add', '.');
  await run('commit', '--quiet', '-m', 'init');
}

export async function openService({
  realGit = false,
}: { readonly realGit?: boolean } = {}): Promise<Service> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qr-')));
  const dataRoot = join(root, 'data');
  for (const folder of [dataRoot, join(root, 'secure')])
    await mkdir(folder, { mode: 0o700 });
  await seed(root, dataRoot);
  if (realGit) await commitSlowFile(root);
  const ownerSecret = randomBytes(32);
  const { authorityId } = await deriveLocalAuthorityIdentity(
    { brandId: 'canopy', dataRoot },
    hostLocalAuthorityObservation(),
  );
  const prompts: string[] = [];
  const modes: string[] = [];
  const hadFiles: boolean[] = [];
  const cards: string[] = [];
  const chats = new Map<string, string>();
  let child: Running | undefined;
  let lastEnding: Error | undefined;
  let endpoint: ReturnType<Service['endpoint']> | undefined;
  let finishes = false;

  const running = (): Running => {
    if (!child) throw lastEnding ?? new Error('The service is not running');
    return child;
  };
  const worktree: Service['worktree'] = async (worktreeId) => {
    const list = join(
      dataRoot,
      'workspaces',
      SCOPE.projectId,
      'worktrees.json',
    );
    const { worktrees } = JSON.parse(await readFile(list, 'utf8')) as {
      worktrees: WorktreeRow[];
    };
    const row = worktrees.find(({ uuid }) => uuid === worktreeId);
    if (!row) throw new Error('The worktree is gone');
    return row;
  };
  const folderOf = async (worktreeId: string): Promise<string> => {
    const { creation, displayName } = await worktree(worktreeId);
    return (
      creation?.checkouts?.[0]?.checkoutPath ??
      join(
        dataRoot,
        'workspaces',
        SCOPE.projectId,
        'worktrees',
        displayName ?? worktreeId,
      )
    );
  };
  const crash = async (): Promise<void> => {
    endpoint = undefined;
    child?.process.kill('SIGKILL');
    await child?.ended;
  };

  return {
    dataRoot,
    dataRootHash: createHash('sha256').update(dataRoot).digest('hex'),
    ownerSecret,
    authorityId,
    prompts,
    modes,
    hadFiles,
    cards,
    endpoint: () => {
      if (!endpoint) throw new Error('The service is not running');
      return endpoint;
    },
    start: async (buildVersion = 'test') => {
      const started = fork(await serviceBundle(), [], {
        env: {
          HOME: root,
          PATH: process.env.PATH,
          TMPDIR: tmpdir(),
          QUIT_RESUME_ROOT: root,
          QUIT_RESUME_SCOPE: JSON.stringify(SCOPE),
          QUIT_RESUME_CHATS: JSON.stringify(Array.from(chats)),
          QUIT_RESUME_BUILD: buildVersion,
          QUIT_RESUME_SECRET: ownerSecret.toString('hex'),
        },
        execArgv: [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      const ended = endingOf(started);
      child = { process: started, ended };
      void ended.then(({ error }) => {
        child = undefined;
        endpoint = undefined;
        lastEnding = error;
      });
      const ready = Promise.withResolvers<void>();
      started.on('message', (message: Record<string, unknown>) => {
        if (message.kind === 'ready') {
          endpoint = {
            path: String(message.path),
            tokenRef: String(message.tokenRef),
          };
          ready.resolve();
        } else if (message.kind === 'prompt') {
          prompts.push(String(message.chatId));
          modes.push(String(message.mode));
          hadFiles.push(message.hadFiles === true);
          chats.set(String(message.session), String(message.chatId));
        } else if (message.kind === 'card') cards.push(String(message.chatId));
      });
      await Promise.race([
        ready.promise,
        ended.then(({ error }) => Promise.reject(error)),
      ]);
      if (finishes) tell(started, { kind: 'finish answers' });
    },
    stop: async (reason) => {
      const { process, ended } = running();
      endpoint = undefined;
      tell(process, { kind: 'stop', value: reason });
      const limit = setTimeout(() => process.kill('SIGKILL'), STOP_LIMIT_MS);
      const { code, error } = await ended;
      clearTimeout(limit);
      if (code !== 0)
        throw new Error(`The service did not stop cleanly: ${error.message}`);
    },
    crash,
    checkout: async (state) => {
      const project = join(dataRoot, 'workspaces', SCOPE.projectId);
      const folder = join(project, 'worktrees', WORKTREE_KEY);
      if (state === 'ready') await mkdir(folder, { recursive: true });
      else if (state !== 'unreadable')
        await rm(folder, { recursive: true, force: true });
      const list = join(project, 'worktrees.json');
      await writeFile(
        `${list}.next`,
        state === 'unreadable' ? '{' : JSON.stringify(worktreesFile(state)),
      );
      await rename(`${list}.next`, list);
    },
    holdFiles: () => rm(join(root, GATE), { force: true }),
    releaseFiles: () => writeFile(join(root, GATE), ''),
    worktree,
    completeFolder: async (worktreeId) => {
      const folder = await folderOf(worktreeId);
      const { branchName } = await worktree(worktreeId);
      const run = gitIn(root);
      await rm(folder, { recursive: true, force: true });
      await run('worktree', 'prune');
      await run('worktree', 'add', '--force', '-B', branchName, folder);
    },
    filesOf: async (worktreeId) => {
      const folder = await folderOf(worktreeId);
      if (!existsSync(folder)) return 'no folder';
      return existsSync(join(folder, LAST_FILE)) ? 'there' : 'arriving';
    },
    statuses: async () => {
      const { process, ended } = running();
      const answer = Promise.withResolvers<Readonly<Record<string, string>>>();
      const hear = (message: {
        readonly kind: string;
        readonly value?: Readonly<Record<string, string>>;
      }): void => {
        if (message.kind === 'statuses') answer.resolve(message.value ?? {});
      };
      process.on('message', hear);
      try {
        tell(process, { kind: 'statuses' });
        return await Promise.race([
          answer.promise,
          ended.then(({ error }) => Promise.reject(error)),
        ]);
      } finally {
        process.off('message', hear);
      }
    },
    wake: (chatId) => tell(running().process, { kind: 'wake', value: chatId }),
    holdAnswers: () => {
      finishes = false;
      if (child) tell(child.process, { kind: 'hold answers' });
    },
    finishAnswers: () => {
      finishes = true;
      if (child) tell(child.process, { kind: 'finish answers' });
    },
    close: async () => {
      await writeFile(join(root, GATE), '');
      await crash();
      await rm(root, { recursive: true, force: true, maxRetries: 10 });
    },
  };
}
