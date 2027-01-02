import { fork, type ChildProcess } from 'node:child_process';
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

const MODEL = join(__dirname, 'queued-messages-model.ts');
const SDK = '@anthropic-ai/claude-agent-sdk';
const WORKTREE_KEY = 'wt-main';

export const SCOPE = {
  projectId: 'queued-messages',
  worktreeId: '00000000-0000-4000-8000-000000003166',
};

export async function until<T>(
  what: string,
  read: () => Promise<T | undefined | false> | T | undefined | false,
): Promise<T> {
  for (let tries = 0; tries < 3_000; tries += 1) {
    const found = await read();
    if (found) return found;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

let bundle: Promise<string> | undefined;

async function buildDaemon(): Promise<string> {
  const outfile = join(dirname(daemonWorkerEntry()), 'queued-messages.cjs');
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
    entryPoints: [join(__dirname, 'queued-messages-daemon-entry.ts')],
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

export const daemonBundle = (): Promise<string> => (bundle ??= buildDaemon());

export interface Daemon {
  readonly dataRoot: string;
  readonly dataRootHash: string;
  readonly ownerSecret: Buffer;
  readonly authorityId: string;
  endpoint(): { readonly path: string; readonly tokenRef: string };
  start(): Promise<void>;
  statuses(): Promise<Readonly<Record<string, string>>>;
  holdStarts(): void;
  releaseStarts(): void;
  freeze(): void;
  thaw(): void;
  close(): Promise<void>;
}

async function seed(root: string, dataRoot: string): Promise<void> {
  const { projectId, worktreeId } = SCOPE;
  const project = join('workspaces', projectId);
  const workspace = { id: projectId, type: 'single-repo' };
  const files: Readonly<Record<string, object>> = {
    [join('workspaces', 'index.json')]: {
      version: 1,
      workspaces: [{ ...workspace, name: 'Queued messages', color: '#fff' }],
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

export async function openDaemon(): Promise<Daemon> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qm-')));
  const dataRoot = join(root, 'data');
  for (const folder of [dataRoot, join(root, 'secure')])
    await mkdir(folder, { mode: 0o700 });
  await seed(root, dataRoot);
  const ownerSecret = randomBytes(32);
  const { authorityId } = await deriveLocalAuthorityIdentity(
    { brandId: 'canopy', dataRoot },
    hostLocalAuthorityObservation(),
  );
  let child: ChildProcess | undefined;
  let endpoint: ReturnType<Daemon['endpoint']> | undefined;

  const running = (): ChildProcess => {
    if (!child) throw new Error('core-daemon is not running');
    return child;
  };
  return {
    dataRoot,
    dataRootHash: createHash('sha256').update(dataRoot).digest('hex'),
    ownerSecret,
    authorityId,
    endpoint: () => {
      if (!endpoint) throw new Error('core-daemon is not running');
      return endpoint;
    },
    start: async () => {
      const started = fork(await daemonBundle(), [], {
        env: {
          HOME: root,
          PATH: process.env.PATH,
          TMPDIR: tmpdir(),
          QUEUED_MESSAGES_ROOT: root,
          QUEUED_MESSAGES_SCOPE: JSON.stringify(SCOPE),
          QUEUED_MESSAGES_SECRET: ownerSecret.toString('hex'),
        },
        execArgv: [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      child = started;
      let stderr = '';
      started.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4_000);
      });
      const failed = Promise.withResolvers<never>();
      started.once('exit', (code, signal) =>
        failed.reject(
          new Error(
            `core-daemon ended (${String(code ?? signal)}) before it was ready: ${stderr}`,
          ),
        ),
      );
      failed.promise.catch(() => undefined);
      const ready = Promise.withResolvers<void>();
      started.on('message', (message: Record<string, unknown>) => {
        if (message.kind === 'ready') {
          endpoint = {
            path: String(message.path),
            tokenRef: String(message.tokenRef),
          };
          ready.resolve();
        }
      });
      await Promise.race([ready.promise, failed.promise]);
    },
    statuses: async () => {
      const process = running();
      const answer = new Promise<Readonly<Record<string, string>>>(
        (resolve) => {
          const hear = (message: {
            readonly kind: string;
            readonly value?: Readonly<Record<string, string>>;
          }): void => {
            if (message.kind !== 'statuses') return;
            process.off('message', hear);
            resolve(message.value ?? {});
          };
          process.on('message', hear);
        },
      );
      process.send({ kind: 'statuses' });
      return answer;
    },
    holdStarts: () => void running().send({ kind: 'hold starts' }),
    releaseStarts: () => void running().send({ kind: 'release starts' }),
    freeze: () => void running().kill('SIGSTOP'),
    thaw: () => void running().kill('SIGCONT'),
    close: async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}
