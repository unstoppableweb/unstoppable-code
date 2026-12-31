import { fork, type ChildProcess, type Serializable } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type * as Esbuild from 'esbuild';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import { daemonWorkerEntry } from '../../../../../core-daemon/src/__tests__/daemon-bundle-fixture';

const MODEL = join(__dirname, 'quit-resume-service-model.ts');
const SDK = '@anthropic-ai/claude-agent-sdk';
const WORKTREE_KEY = 'wt-main';
const STOP_LIMIT_MS = 30_000;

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

export interface Service {
  readonly dataRoot: string;
  readonly dataRootHash: string;
  readonly ownerSecret: Buffer;
  readonly authorityId: string;
  readonly prompts: readonly string[];
  readonly cards: readonly string[];
  endpoint(): { readonly path: string; readonly tokenRef: string };
  start(buildVersion?: string): Promise<void>;
  stop(reason: string): Promise<void>;
  crash(): Promise<void>;
  statuses(): Promise<Readonly<Record<string, string>>>;
  wake(chatId: string): void;
  finishAnswers(): void;
  close(): Promise<void>;
}

async function seed(root: string, dataRoot: string): Promise<void> {
  const { projectId, worktreeId } = SCOPE;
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
    [join(project, 'worktrees.json')]: {
      version: 2,
      worktrees: [
        {
          uuid: worktreeId,
          storageKey: WORKTREE_KEY,
          displayName: WORKTREE_KEY,
          branchName: 'main',
          createdAt: '2026-12-29T00:00:00.000Z',
        },
      ],
    },
  };
  for (const folder of [
    join(root, 'repo'),
    join(dataRoot, project, 'worktrees', WORKTREE_KEY),
  ])
    await mkdir(folder, { recursive: true });
  for (const [file, contents] of Object.entries(files))
    await writeFile(join(dataRoot, file), JSON.stringify(contents));
}

export async function openService(): Promise<Service> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qr-')));
  const dataRoot = join(root, 'data');
  for (const folder of [dataRoot, join(root, 'secure')])
    await mkdir(folder, { mode: 0o700 });
  await seed(root, dataRoot);
  const ownerSecret = randomBytes(32);
  const { authorityId } = await deriveLocalAuthorityIdentity(
    { brandId: 'canopy', dataRoot },
    hostLocalAuthorityObservation(),
  );
  const prompts: string[] = [];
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
    finishAnswers: () => {
      finishes = true;
      if (child) tell(child.process, { kind: 'finish answers' });
    },
    close: async () => {
      await crash();
      await rm(root, { recursive: true, force: true });
    },
  };
}
