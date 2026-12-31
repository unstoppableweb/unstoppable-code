import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  lstatSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type * as ArchiveIoWorker from '@canopy/core-runtime/node/archive/io/archive-io-worker';
import type * as GitExecutable from '../../lib/git-executable';
import type { ArchiveGitCaptureRepositoryInput } from '@canopy/core-runtime/node/archive/io/archive-io-protocol';

class FakeParentPort extends EventEmitter {
  public constructor(private readonly deliver: (message: unknown) => void) {
    super();
  }
  public postMessage(message: unknown): void {
    this.deliver(message);
  }
}

function mockForkArchiveWorker(): EventEmitter {
  const { startArchiveIoWorker } = jest.requireActual<typeof ArchiveIoWorker>(
    '@canopy/core-runtime/node/archive/io/archive-io-worker',
  );
  const child = new EventEmitter();
  const port = new FakeParentPort((message) => {
    const copy = structuredClone(message);
    setImmediate(() => child.emit('message', copy));
  });
  Object.assign(child, {
    pid: process.pid,
    postMessage: (message: unknown): void => {
      const copy = structuredClone(message);
      setImmediate(() => port.emit('message', { data: copy }));
    },
    kill: (): boolean => {
      setImmediate(() => child.emit('exit', 0));
      return true;
    },
  });
  startArchiveIoWorker(port, () => {
    setImmediate(() => child.emit('exit', 0));
  });
  return child;
}

const mockLogMainProcessWarn = jest.fn<void, [string, unknown?]>();
const mockCaptureInstrumentationError = jest.fn<void, unknown[]>();
jest.mock('../../lib/main-process-logging', () => ({
  ...jest.requireActual<object>('../../lib/main-process-logging'),
  logMainProcessWarn: (message: string, context?: unknown): void => {
    mockLogMainProcessWarn(message, context);
  },
}));
jest.mock('@canopy/desktop-instrumentation/node', () => ({
  ...jest.requireActual<object>('@canopy/desktop-instrumentation/node'),
  captureDesktopInstrumentationError: (...args: unknown[]): void => {
    mockCaptureInstrumentationError(...args);
  },
}));

jest.mock('../../lib/helper-process', () => ({
  forkHelperProcess: (): EventEmitter => mockForkArchiveWorker(),
}));

import { captureArchiveGit } from '@canopy/core-runtime/node/archive/io/archive-git-operations';
import {
  runArchiveIoRequest,
  shutdownArchiveIoRunner,
} from '../desktop-archive-io-runner';
import {
  assertWorktreeSnapshotSupported,
  resolveRestoreAttributeSource,
  restoreIndexAndWorkingTreeSnapshot,
} from '../../lib/desktop-git-tree-snapshot';
import { runWithGitAttributeSources } from '../../lib/git-attribute-source-scope';
import { createWorktreeFromStartPoint } from '../../lib/git';
import {
  recordArchiveGitCaptureRefusal,
  withArchiveFailureTelemetry,
} from '../../lib/archive-failure-telemetry';
import {
  isWorktreeSnapshotRefusalError,
  redactWorktreeSnapshotRefusalMessage,
  worktreeSnapshotRefusalDiagnostic,
} from '@canopy/core-runtime/node/git/worktree-snapshot-refusal';

jest.setTimeout(60_000);

let root: string;
let reference: string;
let checkout: string;

function runGit(
  cwd: string,
  args: string[],
  options: { input?: string | Buffer; env?: NodeJS.ProcessEnv } = {},
): string {
  return execFileSync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8', stdio: 'pipe', ...options },
  ).trim();
}
const git = (cwd: string, ...args: string[]): string =>
  runGit(cwd, args, {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
const withoutLfs = (cwd: string, ...args: string[]): string =>
  git(
    cwd,
    '-c',
    'filter.lfs.clean=cat',
    '-c',
    'filter.lfs.smudge=cat',
    ...args,
  );
const slashes = (path: string): string => path.replace(/\\/g, '/');
const base64 = (text: string): string => Buffer.from(text).toString('base64');

function write(cwd: string, name: string, content: string): void {
  writeFileSync(join(cwd, name), content);
}
function commit(name: string, content: string): void {
  write(checkout, name, content);
  git(checkout, 'add', name);
  git(checkout, 'commit', '-q', '-m', name);
}
function outsideAttributes(content: string): void {
  mkdirSync(join(reference, '.git', 'info'), { recursive: true });
  write(join(reference, '.git', 'info'), 'attributes', content);
}
function config(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values))
    git(reference, 'config', key, value);
}
const failLfsFilters = (): void =>
  config({
    'filter.lfs.required': 'true',
    'filter.lfs.process': 'false',
    'filter.lfs.clean': 'false',
    'filter.lfs.smudge': 'false',
  });
const sentinel = (): string => join(root, 'filter-ran');
const markCommand = (): string => `touch '${slashes(sentinel())}' && cat`;
const markFilter = (): void =>
  config({
    'filter.mark.required': 'true',
    'filter.mark.smudge': markCommand(),
    'filter.mark.clean': 'cat',
  });
function whenRestoring(gitconfig: string): void {
  write(root, 'restored.gitconfig', gitconfig);
  config({
    'includeIf.onbranch:restored.path': slashes(
      join(root, 'restored.gitconfig'),
    ),
  });
}
function hasRef(ref: string): boolean {
  try {
    git(reference, 'rev-parse', '--verify', '--quiet', ref);
    return true;
  } catch {
    return false;
  }
}
const gitEnvironment = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, value]],
    ),
  );

function files(path: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === '.git') continue;
      const full = join(dir, name);
      if (lstatSync(full).isDirectory()) walk(full, `${prefix}${name}/`);
      else entries[`${prefix}${name}`] = readFileSync(full).toString('base64');
    }
  };
  walk(path, '');
  return entries;
}

const SNAPSHOTS = 'refs/app/archived-containers/platform/test';
const captureInput = (
  repoId: string,
  worktreeRepoPath = checkout,
): ArchiveGitCaptureRepositoryInput => ({
  repoId,
  repoName: repoId,
  relativePath: '.',
  referenceRepoPath: reference,
  worktreeRepoPath,
  snapshotRef: `${SNAPSHOTS}/${repoId}`,
});
const capture = (
  repositories: ArchiveGitCaptureRepositoryInput[],
  inherited: Record<string, string> = {},
  executable = 'git',
): ReturnType<typeof captureArchiveGit> =>
  captureArchiveGit({
    git: { executable, env: { ...gitEnvironment(), ...inherited } },
    stagedDescriptorPath: join(root, 'descriptor.json'),
    repositories,
    signal: new AbortController().signal,
    child: { started: () => undefined, exited: () => undefined },
  });
type Archived = Awaited<
  ReturnType<typeof captureArchiveGit>
>['repositories'][number];
async function archive(
  inherited?: Record<string, string>,
  executable?: string,
): Promise<Archived> {
  const { repositories } = await capture(
    [captureInput('repo')],
    inherited,
    executable,
  );
  const [archived] = repositories;
  if (!archived) throw new Error('Missing captured repository');
  return archived;
}
const archivedFile = (archived: Archived, path: string): string =>
  execFileSync(
    'git',
    [
      '-C',
      reference,
      'cat-file',
      'blob',
      `${archived.worktreeSnapshotCommit}:${path}`,
    ],
    { stdio: 'pipe' },
  ).toString('base64');

const destination = (): string => join(root, 'restored');
async function createDestination(
  archived: Archived,
  startPoint = archived.headCommit,
): Promise<(preserveDescendantHead?: boolean) => Promise<unknown>> {
  const attributeSource = await resolveRestoreAttributeSource(
    reference,
    archived,
  );
  await runWithGitAttributeSources(
    new Map([[reference, attributeSource]]),
    () =>
      createWorktreeFromStartPoint(
        reference,
        destination(),
        'restored',
        startPoint,
      ),
  );
  return (preserveDescendantHead = false) =>
    restoreIndexAndWorkingTreeSnapshot({
      repoPath: destination(),
      headCommit: archived.headCommit,
      indexSnapshotCommit: archived.indexSnapshotCommit,
      worktreeSnapshotCommit: archived.worktreeSnapshotCommit,
      preserveDescendantHead,
      attributes: { attributeSource },
    });
}
async function restore(archived: Archived): Promise<Record<string, string>> {
  await (
    await createDestination(archived)
  )();
  return files(destination());
}
const EXTERNAL = { code: 'GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE' };

async function refusalThroughWorker(): Promise<unknown> {
  return runArchiveIoRequest({
    version: 1,
    type: 'capture-git',
    requestId: 'request',
    operationId: `archive:platform:${root}:capture-git`,
    projectId: 'platform',
    containerId: 'test',
    expectedCreatedAt: new Date(0).toISOString(),
    input: {
      git: { executable: 'git', env: gitEnvironment() },
      stagedDescriptorPath: join(root, 'descriptor.json'),
      repositories: [captureInput('repo')],
    },
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'archive-attributes-')));
  reference = join(root, 'reference');
  checkout = join(root, 'checkout');
  write(root, 'empty.gitconfig', '');
  mkdirSync(reference);
  git(reference, 'init', '-q', '-b', 'main');
  config({ 'core.autocrlf': 'false' });
  write(
    reference,
    '.gitattributes',
    '* text=auto eol=lf\n*.bin filter=lfs diff=lfs merge=lfs -text\n',
  );
  write(reference, 'crlf.txt', 'one\r\ntwo\r\n');
  write(reference, 'asset.bin', 'payload-1');
  withoutLfs(reference, 'add', '-A');
  withoutLfs(reference, 'commit', '-q', '-m', 'base');
  withoutLfs(
    reference,
    'worktree',
    'add',
    '-q',
    '-b',
    'feature',
    checkout,
    'main',
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
beforeAll(() => {
  if (process.platform !== 'win32') return;
  const [found] = execFileSync('where', ['git'], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  if (found) process.env.CANOPY_GIT_EXECUTABLE = found;
});
afterAll(async () => {
  await shutdownArchiveIoRunner();
});

describe('archiving and restoring a worktree byte for byte', () => {
  it.each(['false', 'true'])(
    'keeps line endings, staged and unstaged edits and deletions, and runs no filter (core.autocrlf=%s)',
    async (autocrlf) => {
      write(checkout, 'deleted.txt', 'gone\n');
      withoutLfs(checkout, 'add', 'deleted.txt');
      withoutLfs(checkout, 'commit', '-q', '-m', 'deleted');
      write(checkout, 'crlf.txt', 'one\r\ntwo\r\n');
      withoutLfs(checkout, 'add', 'crlf.txt');
      const past = new Date('2020-01-01T00:00:00Z');
      utimesSync(join(checkout, 'crlf.txt'), past, past);
      withoutLfs(checkout, 'update-index', '--refresh');
      expect(git(checkout, 'diff-files', '--name-only')).toBe('');
      rmSync(join(checkout, 'deleted.txt'));
      write(checkout, 'staged.txt', 'staged\r\n');
      withoutLfs(checkout, 'add', 'staged.txt');
      write(checkout, 'staged.txt', 'staged edit\r\n');
      write(checkout, 'asset.bin', 'payload-2');
      write(checkout, 'notes.txt', 'notes\r\n');
      failLfsFilters();
      config({ 'core.autocrlf': autocrlf });
      const before = files(checkout);
      const index = git(checkout, 'ls-files', '-s');
      const emptyTree = runGit(
        reference,
        ['hash-object', '-t', 'tree', '--stdin'],
        { input: '' },
      );
      const archived = await archive({ GIT_ATTR_SOURCE: emptyTree });
      expect(archived.attributePolicy).toBe('ignore-in-tree-attributes');
      expect(archivedFile(archived, 'crlf.txt')).toBe(base64('one\r\ntwo\r\n'));

      const filterAll = runGit(reference, ['hash-object', '-w', '--stdin'], {
        input: '* filter=lfs\n',
      });
      const inherited = process.env.GIT_ATTR_SOURCE;
      process.env.GIT_ATTR_SOURCE = runGit(reference, ['mktree'], {
        input: `100644 blob ${filterAll}\t.gitattributes\n`,
      });
      try {
        await expect(restore(archived)).resolves.toEqual(before);
      } finally {
        if (inherited === undefined) delete process.env.GIT_ATTR_SOURCE;
        else process.env.GIT_ATTR_SOURCE = inherited;
      }
      expect(git(destination(), 'ls-files', '-s')).toBe(index);
    },
  );

  it.each([
    ['unset', undefined],
    ['unspecified', undefined],
    ['unset', 'empty.gitconfig'],
  ])(
    'does not run a filter driver that is really named %s (GIT_CONFIG: %s)',
    async (driver, hiddenBy) => {
      commit('.gitattributes', `* filter=${driver}\n`);
      config({ [`filter.${driver}.clean`]: 'cat >/dev/null' });
      write(checkout, 'crlf.txt', 'edited\r\n');
      const before = files(checkout);
      const archived = await archive(
        hiddenBy === undefined ? {} : { GIT_CONFIG: join(root, hiddenBy) },
      );
      expect(archived.attributePolicy).toBe('ignore-in-tree-attributes');
      expect(files(checkout)).toEqual(before);
      await expect(restore(archived)).resolves.toEqual(before);
    },
  );

  it('needs no policy, so older versions can restore it, when nothing transforms the files', async () => {
    commit('.gitattributes', '* -filter\n');
    write(checkout, 'crlf.txt', 'edited\r\n');
    const archived = await archive();
    expect(archived.attributePolicy).toBeUndefined();
    expect(archivedFile(archived, 'crlf.txt')).toBe(base64('edited\r\n'));
  });

  it('still shows an edit that only its clean filter reveals', async () => {
    const rot13 = 'tr A-Za-z N-ZA-Mn-za-m';
    config({ 'filter.rot13.clean': rot13, 'filter.rot13.smudge': rot13 });
    write(checkout, 'secret.rot', 'hello\n');
    git(checkout, 'add', 'secret.rot');
    commit('.gitattributes', 'secret.rot filter=rot13\n');
    withoutLfs(checkout, 'rm', '-q', '--cached', 'secret.rot');
    git(checkout, 'add', 'secret.rot');
    git(checkout, 'commit', '-q', '-m', 'rot13');
    write(checkout, 'secret.rot', 'uryyb\n');
    const edited = /^1 \.M N\.\.\. .* secret\.rot$/m;
    expect(git(checkout, 'status', '--porcelain=v2')).toMatch(edited);
    const archived = await archive();
    expect(archived.worktreeSnapshotCommit).toBe(archived.headCommit);
    await expect(restore(archived)).resolves.toMatchObject({
      'secret.rot': base64('uryyb\n'),
    });
    const index = git(destination(), 'rev-parse', '--git-path', 'index');
    const later = new Date(Date.now() + 2_000);
    utimesSync(resolve(destination(), index), later, later);
    expect(git(destination(), 'status', '--porcelain=v2')).toMatch(edited);
  });

  it('checks out the archived commit itself, not a git replacement of it', async () => {
    write(checkout, 'lf.txt', 'one\ntwo\n');
    const before = files(checkout);
    const archived = await archive();
    outsideAttributes('replaced.dat filter=mark\n');
    markFilter();
    const blob = runGit(reference, ['hash-object', '-w', '--stdin'], {
      input: 'replaced\n',
    });
    const tree = runGit(reference, ['mktree'], {
      input: `${git(reference, 'ls-tree', archived.headCommit)}\n100644 blob ${blob}\treplaced.dat\n`,
    });
    const replacement = git(reference, 'commit-tree', tree, '-m', 'other');
    git(reference, 'replace', archived.headCommit, replacement);
    await expect(restore(archived)).resolves.toEqual(before);
    expect(existsSync(sentinel())).toBe(false);
  });
});

describe('refusing a restore that a filter would change', () => {
  it.each([
    [
      'line endings are now converted from outside the tree',
      (): void => write(checkout, 'crlf.txt', 'one\r\ntwo\r\nthree\r\n'),
      (): void => outsideAttributes('* eol=crlf\n'),
    ],
    [
      'an outside filter now applies to a file deleted before archiving',
      (): void => rmSync(join(checkout, 'crlf.txt')),
      (): void => {
        outsideAttributes('crlf.txt filter=lfs\n');
        failLfsFilters();
      },
    ],
  ])('when %s', async (_name, edit, change) => {
    edit();
    const archived = await archive();
    change();
    await expect(
      resolveRestoreAttributeSource(reference, archived),
    ).rejects.toMatchObject(EXTERNAL);
  });

  it.each([
    [
      'a file its start point adds would be filtered',
      (): string => {
        git(reference, 'checkout', '-q', '-b', 'base', 'main');
        write(reference, 'later.dat', 'later');
        git(reference, 'add', 'later.dat');
        git(reference, 'commit', '-q', '-m', 'later');
        git(reference, 'checkout', '-q', 'main');
        outsideAttributes('later.dat filter=lfs\n');
        failLfsFilters();
        return 'base';
      },
    ],
    [
      'only the user’s own attributes macro cancels the filter',
      (): undefined => {
        write(root, 'macro.attributes', '[attr]nofilter -filter\n');
        config({
          'core.attributesFile': slashes(join(root, 'macro.attributes')),
        });
        outsideAttributes('crlf.txt filter=mark nofilter\n');
        markFilter();
        return undefined;
      },
    ],
  ])('before creating anything, when %s', async (_name, arrange) => {
    write(checkout, 'crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    const archived = await archive();
    const startPoint = arrange();
    await expect(createDestination(archived, startPoint)).rejects.toMatchObject(
      EXTERNAL,
    );
    expect(existsSync(destination())).toBe(false);
    expect(hasRef('refs/heads/restored')).toBe(false);
    expect(existsSync(sentinel())).toBe(false);
  });

  it.each([
    [
      'a filter',
      (): void => {
        write(root, 'restored.attributes', '* filter=mark\n');
        whenRestoring(
          `[core]\n\tattributesFile = ${slashes(join(root, 'restored.attributes'))}\n`,
        );
        markFilter();
      },
    ],
    [
      'a driver named unset',
      (): void => {
        outsideAttributes('* filter=unset\n');
        whenRestoring(
          `[filter "unset"]\n\tsmudge = ${markCommand()}\n\trequired = true\n`,
        );
      },
    ],
  ])(
    'when only the restored branch’s configuration selects %s, without ever running it',
    async (_name, arrange) => {
      write(checkout, 'lf.txt', 'one\ntwo\n');
      const archived = await archive();
      arrange();
      const replay = await createDestination(archived);
      await expect(replay()).rejects.toMatchObject(EXTERNAL);
      expect(existsSync(sentinel())).toBe(false);
    },
  );

  it('onto a branch that has moved past the archived commit, leaving it as it was', async () => {
    commit('.gitattributes', '* text=auto eol=lf\n*.txt filter=mark\n');
    write(checkout, 'new.txt', 'new\r\n');
    const replay = await createDestination(await archive());
    write(destination(), 'later.md', 'later\n');
    git(destination(), 'add', 'later.md');
    git(destination(), 'commit', '-q', '-m', 'later');
    const head = git(destination(), 'rev-parse', 'HEAD');
    const before = files(destination());
    markFilter();
    await expect(replay(true)).rejects.toMatchObject({
      code: 'GIT_CAPTURE_TRANSFORMING_ATTRIBUTE',
    });
    expect(existsSync(sentinel())).toBe(false);
    expect(files(destination())).toEqual(before);
    expect(git(destination(), 'rev-parse', 'HEAD')).toBe(head);
  });
});

describe('refusing to archive what a snapshot would lose', () => {
  const intendToAdd = (): void => {
    write(checkout, 'private-name.txt', 'later\n');
    git(checkout, 'add', '-N', 'private-name.txt');
  };
  it.each([
    [
      'line endings converted from outside the tree',
      EXTERNAL.code,
      (): void => {
        write(checkout, 'private-name.txt', 'external\r\n');
        outsideAttributes('* text\n');
      },
    ],
    [
      'an outside attribute on a path staged for deletion',
      EXTERNAL.code,
      (): void => {
        git(checkout, 'rm', '-q', 'crlf.txt');
        outsideAttributes('crlf.txt eol=crlf\n');
      },
    ],
    [
      'an outside filter driver named unset',
      EXTERNAL.code,
      (): void => {
        write(checkout, 'private-name.txt', 'external\n');
        config({ 'filter.unset.clean': 'cat >/dev/null' });
        outsideAttributes('* filter=unset\n');
      },
    ],
    [
      'an edit of the same size under a failing outside filter',
      EXTERNAL.code,
      (): void => {
        git(checkout, 'rm', '-q', '.gitattributes');
        commit('private-name.bin', 'size-1');
        write(checkout, 'private-name.bin', 'size-2');
        outsideAttributes('*.bin filter=lfs\n');
        failLfsFilters();
      },
    ],
    [
      'a file marked to be added later',
      'GIT_CAPTURE_INTENT_TO_ADD',
      intendToAdd,
    ],
    [
      'an untracked repository inside it',
      'GIT_CAPTURE_NESTED_REPOSITORY',
      (): void => {
        mkdirSync(join(checkout, 'private-name'));
        git(join(checkout, 'private-name'), 'init', '-q');
      },
    ],
  ])(
    'for %s, saying why without naming the files',
    async (_name, code, arrange) => {
      arrange();
      const failure = await refusalThroughWorker();
      expect(failure).toMatchObject({ code });
      const diagnostic = worktreeSnapshotRefusalDiagnostic(failure);
      expect(diagnostic?.code).toBe(code);
      expect(diagnostic?.message).not.toContain('private-name');
      expect(diagnostic?.message).not.toContain(root);
    },
  );

  it('removes the snapshots already taken, and reports a real failure ahead of a refusal', async () => {
    intendToAdd();
    const clean = join(root, 'clean');
    git(reference, 'worktree', 'add', '-q', '-b', 'clean', clean, 'main');
    const repositories = [
      captureInput('clean', clean),
      captureInput('refused'),
    ];
    await expect(capture(repositories)).rejects.toMatchObject({
      code: 'GIT_CAPTURE_INTENT_TO_ADD',
    });
    expect(hasRef(`${SNAPSHOTS}/clean`)).toBe(false);

    const unregistered = join(root, 'unregistered');
    mkdirSync(unregistered);
    const mixed: unknown = await capture([
      captureInput('refused'),
      captureInput('unregistered', unregistered),
    ]).catch((error: unknown) => error);
    expect(String(mixed)).toContain('no unique Git registration');
    expect(isWorktreeSnapshotRefusalError(mixed)).toBe(false);

    const hooks = join(reference, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'reference-transaction'),
      [
        '#!/bin/sh',
        'test "$1" = prepared || exit 0',
        'while read -r old new ref; do',
        '  case "$new" in *[!0]*) continue ;; esac',
        '  case "$ref" in refs/app/*) exit 1 ;; esac',
        'done',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const stuck: unknown = await capture(repositories).catch(
      (error: unknown) => error,
    );
    expect(stuck).toBeInstanceOf(Error);
    expect(isWorktreeSnapshotRefusalError(stuck)).toBe(false);
    expect(hasRef(`${SNAPSHOTS}/clean`)).toBe(true);
  });

  it('logs the reason on this computer only, never in reports sent to us', async () => {
    intendToAdd();
    const refusal = worktreeSnapshotRefusalDiagnostic(
      await refusalThroughWorker(),
    );
    if (!refusal) throw new Error('The capture was not refused');
    mockLogMainProcessWarn.mockClear();
    mockCaptureInstrumentationError.mockClear();
    await expect(
      withArchiveFailureTelemetry({}, () => {
        recordArchiveGitCaptureRefusal({
          message: refusal.message,
          gitExecutable: '/opt/git/bin/git',
        });
        return Promise.reject(new Error('Files-only recovery failed.'));
      }),
    ).rejects.toThrow('Files-only recovery failed.');
    expect(
      mockLogMainProcessWarn.mock.calls.filter(
        ([message]) => message === 'Worktree archive failed',
      ),
    ).toMatchObject([
      [
        'Worktree archive failed',
        {
          git_capture_refusal_message: refusal.message,
          git_executable: '/opt/git/bin/git',
        },
      ],
    ]);
    expect(refusal.message).toMatch(/intent-to-add/i);
    expect(mockCaptureInstrumentationError).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify(mockCaptureInstrumentationError.mock.calls),
    ).not.toMatch(/git_capture_refusal_message|git_executable|\/opt\/git/);
  });

  it.each([
    [
      'Cannot archive an untracked nested Git repository: private-name/a b/',
      'Cannot archive an untracked nested Git repository: <path>',
    ],
    [
      'Cannot archive a worktree with a transforming Git attribute "text": C:\\private-name\\crlf.txt',
      'Cannot archive a worktree with a transforming Git attribute "text": <path>',
    ],
    [
      'Cannot restore a worktree with a transforming Git attribute "text": private-name/crlf.txt',
      'Cannot restore a worktree with a transforming Git attribute "text": <path>',
    ],
    [
      'Cannot archive files marked intent-to-add. Stage or unstage them first.',
      'Cannot archive files marked intent-to-add. Stage or unstage them first.',
    ],
    ['Git failed in /Users/private-name/repo.', 'Git failed in <path>'],
    ["Git failed in '~/private-name/repo'.", "Git failed in '<path>'."],
    [
      'Git failed in C:\\Users\\private-name\\repo and D:/private-name/repo',
      'Git failed in <path> and <path>',
    ],
    ['Git failed in \\\\server\\private-name\\repo', 'Git failed in <path>'],
  ])('removes paths from %j', (message, redacted) => {
    expect(redactWorktreeSnapshotRefusalMessage(message)).toBe(redacted);
  });

  it.each([
    ['sub', 'sub'],
    ['parent/sub', 'parent'],
  ])(
    'for a submodule at %s reached through a link, running nothing in its target',
    async (submodulePath, linkedPath) => {
      const fsmonitor = `touch '${slashes(sentinel())}'; false`;
      const origin = join(root, 'sub-origin');
      mkdirSync(origin);
      git(origin, 'init', '-q', '-b', 'main');
      write(origin, 'tracked.txt', 'sub\n');
      git(origin, 'add', 'tracked.txt');
      git(origin, 'commit', '-q', '-m', 'sub');
      const add = ['submodule', 'add', '-q', origin, submodulePath];
      git(checkout, '-c', 'protocol.file.allow=always', ...add);
      git(checkout, 'commit', '-q', '-m', 'submodule');
      git(join(checkout, submodulePath), 'config', 'core.fsmonitor', fsmonitor);
      await expect(
        assertWorktreeSnapshotSupported(checkout, 'negotiate'),
      ).resolves.toMatchObject({
        attributePolicy: 'ignore-in-tree-attributes',
      });

      const elsewhere = join(root, 'elsewhere');
      const target = join(elsewhere, submodulePath.slice(linkedPath.length));
      mkdirSync(target, { recursive: true });
      git(target, 'init', '-q', '-b', 'main');
      git(target, 'config', 'core.fsmonitor', fsmonitor);
      rmSync(join(checkout, linkedPath), { recursive: true, force: true });
      symlinkSync(elsewhere, join(checkout, linkedPath), 'junction');
      await expect(
        assertWorktreeSnapshotSupported(checkout, 'negotiate'),
      ).rejects.toMatchObject({ code: 'GIT_CAPTURE_DIRTY_SUBMODULE' });
      expect(existsSync(sentinel())).toBe(false);
    },
  );
});

const linuxTest = process.platform === 'linux' ? it : it.skip;
linuxTest.each([true, false])(
  'refuses a dirty submodule whose path is not UTF-8 across the archive worker transport (in-tree attributes: %s)',
  async (inTreeAttributes) => {
    if (!inTreeAttributes) {
      git(checkout, 'rm', '-q', '.gitattributes');
      git(checkout, 'commit', '-q', '-m', 'no attributes');
    }
    const submodule = join(checkout, 'sub');
    mkdirSync(submodule);
    git(submodule, 'init', '-q', '-b', 'main');
    writeFileSync(join(submodule, 'tracked.txt'), 'sub\n');
    git(submodule, 'add', 'tracked.txt');
    git(submodule, 'commit', '-q', '-m', 'sub');
    const commit = git(submodule, 'rev-parse', 'HEAD');
    writeFileSync(join(submodule, 'tracked.txt'), 'edited\n');
    const rawName = Buffer.from([0x73, 0xff]);
    renameSync(
      submodule,
      Buffer.concat([Buffer.from(`${checkout}/`), rawName]),
    );
    execFileSync(
      'git',
      ['-C', checkout, 'update-index', '--add', '-z', '--index-info'],
      {
        input: Buffer.concat([
          Buffer.from(`160000 ${commit}\t`),
          rawName,
          Buffer.from([0]),
        ]),
      },
    );

    const failure = await runArchiveIoRequest({
      version: 1,
      type: 'capture-git',
      requestId: `request-raw-submodule-${String(inTreeAttributes)}`,
      operationId: `archive:platform:raw-submodule:${String(inTreeAttributes)}:capture-git`,
      projectId: 'platform',
      containerId: 'test',
      expectedCreatedAt: new Date(0).toISOString(),
      input: {
        git: { executable: 'git', env: gitEnvironment() },
        stagedDescriptorPath: join(root, 'descriptor.json'),
        repositories: [captureInput('repo', checkout)],
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'GIT_CAPTURE_DIRTY_SUBMODULE' });
    expect(isWorktreeSnapshotRefusalError(failure)).toBe(true);
  },
);

linuxTest(
  'looks up nested repositories by the bytes of a path that is not UTF-8',
  async () => {
    const rawName = Buffer.from([0x64, 0xff]);
    const rawDirectory = Buffer.concat([Buffer.from(`${checkout}/`), rawName]);
    const moveGitDirectoryIn = (): void => {
      const scratch = join(root, 'nested-scratch');
      mkdirSync(scratch);
      git(scratch, 'init', '-q');
      renameSync(
        join(scratch, '.git'),
        Buffer.concat([rawDirectory, Buffer.from('/.git')]),
      );
      rmSync(scratch, { recursive: true });
    };
    mkdirSync(rawDirectory);
    writeFileSync(Buffer.concat([rawDirectory, Buffer.from('/f.txt')]), 'f\n');

    moveGitDirectoryIn();
    await expect(
      assertWorktreeSnapshotSupported(checkout, 'negotiate'),
    ).rejects.toMatchObject({ code: 'GIT_CAPTURE_NESTED_REPOSITORY' });

    rmSync(Buffer.concat([rawDirectory, Buffer.from('/.git')]), {
      recursive: true,
    });
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-q', '-m', 'raw directory');
    await expect(
      assertWorktreeSnapshotSupported(checkout, 'negotiate'),
    ).resolves.toMatchObject({ attributePolicy: 'ignore-in-tree-attributes' });
    moveGitDirectoryIn();
    await expect(
      assertWorktreeSnapshotSupported(checkout, 'negotiate'),
    ).rejects.toMatchObject({ code: 'GIT_CAPTURE_NESTED_REPOSITORY' });
  },
);

(process.platform === 'darwin' ? it : it.skip)(
  'archives byte for byte with a newer Git when the saved one is too old to do so',
  async () => {
    write(checkout, 'generated.json', '{"a":1}\n');
    git(checkout, 'add', 'generated.json');
    commit('.gitattributes', 'generated.json text eol=lf\n');
    write(checkout, 'generated.json', '{"a":2}\r\n');
    const realGit = execFileSync('/usr/bin/which', ['git'], {
      encoding: 'utf8',
    }).trim();
    const install = (name: string, script: string): string => {
      mkdirSync(join(root, name));
      const path = join(root, name, 'git');
      writeFileSync(path, `#!/bin/sh\n${script}exec '${realGit}' "$@"\n`, {
        mode: 0o755,
      });
      return path;
    };
    const preferences = {
      gitExecutablePath: install(
        'stale',
        'if [ "$1" = "--version" ]; then echo "git version 2.36.1"; exit 0; fi\n',
      ),
    };
    const current = realpathSync(install('current', ''));
    const published = process.env.CANOPY_GIT_EXECUTABLE;
    delete process.env.CANOPY_GIT_EXECUTABLE;
    const store = '../../lib/preferences-store';
    const paths = '@canopy/execution-engine/pipelines/config-paths';
    let executable = '';
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock(store, () => ({
          readPreferencesFile: (): Promise<{ gitExecutablePath: string }> =>
            Promise.resolve({ ...preferences }),
          updatePreferencesFile: (
            update: (
              previous: typeof preferences,
            ) => Partial<typeof preferences> | null,
          ): Promise<{ gitExecutablePath: string }> => {
            Object.assign(preferences, update({ ...preferences }));
            return Promise.resolve({ ...preferences });
          },
        }));
        jest.doMock(paths, () => ({
          ...jest.requireActual<object>(paths),
          getLoginShellPath: (): string => join(root, 'current'),
        }));
        const selection = jest.requireActual<typeof GitExecutable>(
          '../../lib/git-executable',
        );
        await selection.detectGitExecutable({ force: true });
        executable = await selection.getResolvedGitExecutableForSpawn(
          process.env,
        );
      });
    } finally {
      jest.dontMock(store);
      jest.dontMock(paths);
      if (published === undefined) delete process.env.CANOPY_GIT_EXECUTABLE;
      else process.env.CANOPY_GIT_EXECUTABLE = published;
    }
    expect([executable, preferences.gitExecutablePath]).toEqual([
      current,
      current,
    ]);
    const archived = await archive({}, executable);
    expect(archivedFile(archived, 'generated.json')).toBe(
      base64('{"a":2}\r\n'),
    );
  },
);
