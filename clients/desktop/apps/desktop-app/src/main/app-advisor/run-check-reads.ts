import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, realpath } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  buildRunCheckPlan,
  RUN_CHECK_LOCKFILE_NAMES,
  runCheckInputSchema,
  runCheckPathCandidates,
  runCheckReadList,
  type RunCheckFiles,
  type RunCheckManager,
  type RunCheckPathDirFacts,
} from '@canopy/desktop-shared/lib/bot-run-check-plan';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import { getResolvedGitExecutableForSpawn } from '../lib/git-executable';
import { getDataDir } from '../lib/paths';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LOCKFILE_BYTES = 256 * MAX_FILE_BYTES;
const GIT_TIMEOUT_MS = 10_000;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MANAGERS: readonly RunCheckManager[] = ['pnpm', 'npm'];
const ORIGIN_REFS = 'refs/remotes/origin/';

function objectId(value: string): string {
  if (!OBJECT_ID.test(value)) throw new Error('Not a Git object id.');
  return value;
}

const realpathOrNull = (path: string): Promise<string | null> =>
  new Promise((resolve) => {
    realpath.native(path, (error, resolved) =>
      resolve(error ? null : resolved),
    );
  });

export async function realEntryInside(
  root: string,
  rel: string,
  kind: 'directory' | 'any',
): Promise<string | null> {
  if (rel === '') return root;
  let current = root;
  for (const segment of rel.split('/')) {
    current = `${current}/${segment}`;
    const entry = await lstat(current).catch(() => null);
    if (entry === null || entry.isSymbolicLink()) return null;
  }
  const real = await realpathOrNull(current);
  if (real !== current) return null;
  if (kind === 'directory') {
    const info = await stat(real).catch(() => null);
    if (info === null || !info.isDirectory()) return null;
  }
  return real;
}

type ByteReader = (onChunk: (chunk: Buffer) => boolean) => Promise<boolean>;

export type RunCheckEntry =
  | { readonly kind: 'absent' }
  | { readonly kind: 'other' }
  | { readonly kind: 'file'; readonly read: ByteReader };

const ABSENT: RunCheckEntry = Object.freeze({ kind: 'absent' });
const OTHER: RunCheckEntry = Object.freeze({ kind: 'other' });

export async function classifyRunCheckEntry(
  path: string,
  entry: RunCheckEntry,
): Promise<string | null | undefined> {
  if (entry.kind === 'absent') return null;
  if (entry.kind === 'other') return undefined;
  if (RUN_CHECK_LOCKFILE_NAMES.includes(path)) {
    const hash = createHash('sha256');
    let hashed = 0;
    const complete = await entry.read((chunk) => {
      hashed += chunk.length;
      if (hashed > MAX_LOCKFILE_BYTES) return false;
      hash.update(chunk);
      return true;
    });
    return complete ? `sha256:${hash.digest('hex')}` : undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const complete = await entry.read((chunk) => {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) return false;
    chunks.push(chunk);
    return true;
  });
  if (!complete) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    return undefined;
  }
}

async function classifyAll(
  paths: readonly string[],
  entryAt: (path: string) => Promise<RunCheckEntry> | RunCheckEntry,
): Promise<RunCheckFiles> {
  const files: Record<string, string | null> = {};
  for (const path of paths) {
    const fact = await classifyRunCheckEntry(path, await entryAt(path));
    if (fact !== undefined) files[path] = fact;
  }
  return files;
}

const fileBytes =
  (full: string): ByteReader =>
  async (onChunk) => {
    const handle = await open(
      full,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(() => null);
    if (handle === null) return false;
    try {
      if (!(await handle.stat()).isFile()) return false;
      for await (const chunk of handle.createReadStream({ autoClose: false }))
        if (!Buffer.isBuffer(chunk) || !onChunk(chunk)) return false;
      return true;
    } catch {
      return false;
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

async function workingEntry(full: string): Promise<RunCheckEntry> {
  const info = await lstat(full).catch((error: unknown) =>
    isMissing(error) ? null : undefined,
  );
  if (info === null) return ABSENT;
  if (info === undefined || !info.isFile()) return OTHER;
  if ((await realpathOrNull(full)) !== full) return OTHER;
  return { kind: 'file', read: fileBytes(full) };
}

export function readRunCheckWorkingFiles(
  checkout: string,
  paths: readonly string[],
): Promise<RunCheckFiles> {
  return classifyAll(paths, (path) => workingEntry(`${checkout}/${path}`));
}

function isMissing(error: unknown): boolean {
  const code =
    error !== null && typeof error === 'object' && 'code' in error
      ? error.code
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export type RunCheckGit = {
  readonly read: (args: readonly string[]) => Promise<Buffer | null>;
  readonly stream: (
    args: readonly string[],
    onChunk: (chunk: Buffer) => boolean,
  ) => Promise<boolean>;
};

export async function createRunCheckGit(cwd: string): Promise<RunCheckGit> {
  const executable = await getResolvedGitExecutableForSpawn();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(
    getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
  ))
    if (value !== undefined && !name.startsWith('GIT_')) env[name] = value;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_NO_LAZY_FETCH = '1';
  const stream: RunCheckGit['stream'] = (args, onChunk) =>
    new Promise((resolve) => {
      const child = spawn(
        executable,
        [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'protocol.allow=never',
          '--no-replace-objects',
          '--literal-pathspecs',
          ...args,
        ],
        {
          cwd,
          env,
          shell: false,
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: GIT_TIMEOUT_MS,
          windowsHide: true,
        },
      );
      let complete = true;
      child.stdout.on('data', (chunk: unknown) => {
        if (!complete) return;
        if (!Buffer.isBuffer(chunk) || !onChunk(chunk)) {
          complete = false;
          child.kill();
        }
      });
      child.on('error', () => {
        child.kill();
        resolve(false);
      });
      child.on('close', (code) => resolve(complete && code === 0));
    });
  return {
    stream,
    read: async (args) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const ok = await stream(args, (chunk) => {
        size += chunk.length;
        chunks.push(chunk);
        return size <= 4 * MAX_FILE_BYTES;
      });
      return ok ? Buffer.concat(chunks) : null;
    },
  };
}

const line = (out: Buffer | null): string | null =>
  out === null ? null : out.toString('utf8').trim();

export async function readRunCheckBaseFiles(
  git: RunCheckGit,
  checkout: string,
  expectedCommonDir: string,
  paths: readonly string[],
): Promise<RunCheckFiles | null> {
  if (
    expectedCommonDir === checkout ||
    expectedCommonDir.startsWith(`${checkout}/`)
  )
    return null;
  const commonDir = line(
    await git.read(['rev-parse', '--path-format=absolute', '--git-common-dir']),
  );
  if (
    commonDir === null ||
    commonDir === '' ||
    (await realpathOrNull(commonDir)) !== expectedCommonDir
  )
    return null;
  const target = line(
    await git.read(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']),
  );
  if (target === null || !target.startsWith(ORIGIN_REFS)) return null;
  const branch = target.slice(ORIGIN_REFS.length);
  const head = line(
    await git.read(['rev-parse', '--verify', '-q', 'HEAD^{commit}']),
  );
  const tip = line(
    await git.read([
      'rev-parse',
      '--verify',
      '-q',
      `refs/remotes/origin/${branch}^{commit}`,
    ]),
  );
  if (
    head === null ||
    tip === null ||
    !OBJECT_ID.test(head) ||
    !OBJECT_ID.test(tip)
  )
    return null;
  const base = line(
    await git.read(['merge-base', objectId(head), objectId(tip)]),
  );
  if (base === null || !OBJECT_ID.test(base)) return null;
  const listing = await git.read([
    'ls-tree',
    '-r',
    '-t',
    '-z',
    '--full-tree',
    objectId(base),
    '--',
    ...paths,
  ]);
  if (listing === null) return null;
  const entries = new Map<string, RunCheckEntry>();
  for (const record of listing.toString('utf8').split('\0')) {
    const match = /^(\d{6}) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(record);
    if (match === null) continue;
    const [, mode, type, id, path] = match;
    if (path === undefined || !paths.includes(path)) continue;
    const regular =
      type === 'blob' &&
      (mode === '100644' || mode === '100755') &&
      id !== undefined &&
      OBJECT_ID.test(id);
    entries.set(
      path,
      regular
        ? {
            kind: 'file',
            read: (onChunk): Promise<boolean> =>
              git.stream(['cat-file', 'blob', objectId(id)], onChunk),
          }
        : OTHER,
    );
  }
  return classifyAll(paths, (path) => entries.get(path) ?? ABSENT);
}

export async function readRunCheckPathFacts(
  rawPath: string,
): Promise<RunCheckPathDirFacts[]> {
  const facts: RunCheckPathDirFacts[] = [];
  for (const entry of runCheckPathCandidates(rawPath)) {
    const realDir = await realpathOrNull(entry);
    const binaries: Partial<
      Record<RunCheckManager, { realPath: string; regularExecutable: boolean }>
    > = {};
    if (realDir !== null)
      for (const manager of MANAGERS) {
        const file = `${realDir}/${manager}`;
        const info = await stat(file).catch(() => null);
        const realPath = info === null ? null : await realpathOrNull(file);
        if (info !== null && realPath !== null)
          binaries[manager] = {
            realPath,
            regularExecutable: info.isFile() && (info.mode & 0o111) !== 0,
          };
      }
    facts.push({ entry, realDir, binaries });
  }
  return facts;
}

export type RunCheckPlanRequest = {
  readonly rawInput: unknown;
  readonly checkoutPath: string;
  readonly gitCommonDir: string;
};

export async function resolveRunCheckPlan(
  request: RunCheckPlanRequest,
  deps: {
    readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<ReturnType<typeof buildRunCheckPlan>> {
  const platform = hostOperatingSystem() ?? 'unsupported';
  if (platform === 'win32')
    return { ok: false, reason: 'platform_unavailable' };
  const parsed = runCheckInputSchema.safeParse(request.rawInput);
  if (!parsed.success) return { ok: false, reason: 'invalid_arguments' };
  const input = parsed.data;
  const checkout = await realpathOrNull(request.checkoutPath);
  if (checkout === null) return { ok: false, reason: 'not_a_package' };
  const cwd = await realEntryInside(
    checkout,
    input.packageDir ?? '',
    'directory',
  );
  if (cwd === null) return { ok: false, reason: 'not_a_package' };
  for (const path of input.paths ?? [])
    if ((await realEntryInside(cwd, path, 'any')) === null)
      return { ok: false, reason: 'invalid_arguments' };
  const readList = runCheckReadList(input);
  const baseEnv =
    deps.baseEnv ??
    getEnhancedEnv({ includeCanopySecrets: false, environment: false });
  const repoRoot =
    basename(request.gitCommonDir) === '.git'
      ? [dirname(request.gitCommonDir)]
      : [];
  const excluded = await Promise.all(
    [getDataDir(), tmpdir(), ...repoRoot].map(realpathOrNull),
  );
  return buildRunCheckPlan(request.rawInput, {
    platform,
    checkoutRealPath: checkout,
    cwdRealPath: cwd,
    working: await readRunCheckWorkingFiles(checkout, readList),
    base: await readRunCheckBaseFiles(
      await createRunCheckGit(checkout),
      checkout,
      request.gitCommonDir,
      readList,
    ),
    pathFacts: await readRunCheckPathFacts(baseEnv.PATH ?? ''),
    excludedRoots: excluded.filter((root): root is string => root !== null),
    baseEnv,
  });
}
