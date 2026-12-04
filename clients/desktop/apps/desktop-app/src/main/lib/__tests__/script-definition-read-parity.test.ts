/**
 * CAN-7973 golden: the daemon's script definition reader answers exactly as
 * the desktop's for the same sources. One shared fixture set goes through
 * both readers, compared script by script and field by field. Option-neutral:
 * whether the daemon host wraps a moved reader (P1) or a fresh one (P2), it is
 * created by `createDaemonScriptDefinitionsHost` and must give the desktop
 * host's answer, or the same refusal, for every row.
 *
 * Sidebar state feeds only `project` targets, which stay in process (the
 * route golden's A4), so it has no row here.
 *
 * C v3: the daemon host reads canopy.json through CanopyJsonSourcePort. This
 * desktop test can't import the daemon's filler (apps/core-daemon), so it
 * passes the same three desktop-shared reads; golden E pins that the daemon's
 * own filler answers exactly as these do.
 */
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { CoreScriptDefinitionsHost } from '@canopy/core-runtime/node/script/core-script-definitions';
import { createDaemonScriptDefinitionsHost } from '@canopy/core-runtime/node/script/daemon-script-definitions';
import {
  findExistingProjectConfigFile,
  getProjectConfigFileCandidates,
  readCanopyJson,
  validateCanopyJson,
} from '@canopy/desktop-shared/node/lib/canopy-json';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type { CoreScriptTarget } from '@canopy/protocol/canopy-core';
import { getRepoShadowsRootDir, getWorkspaceDir } from '../paths';
import { desktopScriptDefinitionsHost } from '../script-definition-host';

type Outcome =
  | { readonly ok: Record<string, unknown> }
  | { readonly error: string | undefined };

async function outcome(
  read: () => Promise<Record<string, unknown>>,
): Promise<Outcome> {
  try {
    return { ok: await read() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : undefined };
  }
}

const ROOT: CoreScriptTarget = { kind: 'workspace-root', workspaceId: 'multi' };
const REPO: CoreScriptTarget = {
  kind: 'workspace-repo',
  workspaceId: 'multi',
  repoId: 'api',
};
const MISSING: CoreScriptTarget = {
  kind: 'workspace-repo',
  workspaceId: 'multi',
  repoId: 'gone',
};

const canopyJson: CanopyJsonSourcePort = {
  candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
  async read(dirPath) {
    const path = (await findExistingProjectConfigFile(dirPath)) ?? '';
    try {
      const file = await readCanopyJson(dirPath);
      return file === null
        ? { kind: 'missing' }
        : { kind: 'valid', path, file };
    } catch (error) {
      return {
        kind: 'invalid',
        path,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
  async readCandidate(filePath) {
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { kind: 'missing' };
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    return { kind: 'present', file: validateCanopyJson(parsed, filePath) };
  },
  repoEntry: (rootFile, repoId) =>
    rootFile.repos?.find((repo) => repo.id === repoId),
};

let source = '';
let daemonHost: CoreScriptDefinitionsHost;

/** Writes `contents` to `file` as an editor or the W5 log does: temp, then rename. */
function replaceFile(file: string, contents: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, contents);
  renameSync(temp, file);
}

function manifest(): string {
  return JSON.stringify({
    version: 1,
    type: 'multi-repo',
    sourceRepoPath: source,
    scripts: { build: 'echo root' },
    repos: [
      {
        id: 'api',
        name: 'API',
        repoPath: join(source, 'api'),
        scripts: { test: 'echo api' },
      },
    ],
  });
}

function writeManifest(contents: string): void {
  replaceFile(join(getWorkspaceDir('multi'), 'workspace.json'), contents);
}

/** A completed `repo_shadows` baseline for the source checkout. */
function writeShadow(canopyJson: Record<string, unknown>): void {
  const key = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const dir = join(getRepoShadowsRootDir(), key);
  replaceFile(join(dir, 'checkout', 'canopy.json'), JSON.stringify(canopyJson));
  replaceFile(
    join(dir, 'meta.json'),
    JSON.stringify({
      version: 1,
      repoPath: source,
      defaultBranch: 'main',
      lastSyncAt: new Date().toISOString(),
    }),
  );
}

beforeEach(() => {
  source = realpathSync(mkdtempSync(join(tmpdir(), 'c7973c-')));
  mkdirSync(join(source, 'api'), { recursive: true });
  writeManifest(manifest());
  daemonHost = createDaemonScriptDefinitionsHost({
    dataRoot: getCanopyDataDir(),
    canopyJson,
  });
});

afterEach(() => {
  rmSync(source, { recursive: true, force: true });
  rmSync(getWorkspaceDir('multi'), { recursive: true, force: true });
  rmSync(getRepoShadowsRootDir(), { recursive: true, force: true });
});

/** Script by script, field by field, so a failure names the script and field. */
function expectSameMaps(daemon: Outcome, desktop: Outcome): void {
  if (!('ok' in daemon) || !('ok' in desktop)) {
    expect(daemon).toEqual(desktop);
    return;
  }
  const names = new Set([
    ...Object.keys(daemon.ok),
    ...Object.keys(desktop.ok),
  ]);
  for (const name of [...names].sort())
    expect({ name, field: daemon.ok[name] }).toEqual({
      name,
      field: desktop.ok[name],
    });
}

async function expectSame(
  target: CoreScriptTarget,
  name: string,
): Promise<void> {
  expectSameMaps(
    await outcome(() => daemonHost.resolve(target)),
    await outcome(() => desktopScriptDefinitionsHost.resolve(target)),
  );
  expect(await outcome(() => daemonHost.inspect(target, name))).toEqual(
    await outcome(() => desktopScriptDefinitionsHost.inspect(target, name)),
  );
}

describe('script definition read parity, desktop and daemon (CAN-7973)', () => {
  it('C1 a workspace-root target from the manifest alone', async () => {
    await expectSame(ROOT, 'build');
  });

  it('C2 a workspace-repo target from the manifest alone', async () => {
    await expectSame(REPO, 'test');
  });

  it('C3 a canopy.json in the source checkout and in the repo checkout', async () => {
    replaceFile(
      join(source, 'canopy.json'),
      JSON.stringify({
        version: 1,
        scripts: { lint: 'echo lint', build: 'echo file' },
      }),
    );
    replaceFile(
      join(source, 'api', 'canopy.json'),
      JSON.stringify({ version: 1, scripts: { test: 'echo file test' } }),
    );
    await expectSame(ROOT, 'build');
    await expectSame(REPO, 'test');
  });

  it('C4 a repo the manifest does not name', async () => {
    await expectSame(MISSING, 'test');
  });

  it('C5 an unreadable manifest', async () => {
    writeManifest('{ not json');
    await expectSame(ROOT, 'build');
    await expectSame(REPO, 'test');
  });

  it('C6 an invalid canopy.json in the source checkout', async () => {
    replaceFile(join(source, 'canopy.json'), '{ "scripts": ');
    await expectSame(ROOT, 'build');
    replaceFile(
      join(source, 'canopy.json'),
      JSON.stringify({ version: 1, scripts: { build: 42 } }),
    );
    await expectSame(ROOT, 'build');
  });

  it('C7 a completed repo_shadows baseline is read instead of the source checkout', async () => {
    replaceFile(
      join(source, 'canopy.json'),
      JSON.stringify({ version: 1, scripts: { build: 'echo source' } }),
    );
    writeShadow({
      version: 1,
      scripts: { build: 'echo shadow', release: 'echo release' },
    });
    await expectSame(ROOT, 'build');
    await expectSame(ROOT, 'release');
  });

  it('C8 a conductor.json in the source checkout', async () => {
    replaceFile(
      join(source, 'conductor.json'),
      JSON.stringify({ scripts: { setup: 'echo conductor setup' } }),
    );
    await expectSame(ROOT, 'setup');
  });

  it('C9 a definition changed between reads', async () => {
    replaceFile(
      join(source, 'canopy.json'),
      JSON.stringify({ version: 1, scripts: { build: 'echo first' } }),
    );
    await expectSame(ROOT, 'build');
    replaceFile(
      join(source, 'canopy.json'),
      JSON.stringify({ version: 1, scripts: { build: 'echo second' } }),
    );
    await expectSame(ROOT, 'build');
    const second = await outcome(() => daemonHost.inspect(ROOT, 'build'));
    expect(JSON.stringify(second)).toContain('echo second');
  });
});
