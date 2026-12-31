import { mkdir, open, lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
  readWorktreeList,
} from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutPathOf } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  isValidId,
  isWorkspaceId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import {
  sessionRemote,
  type SessionRepo,
  type SessionManifest,
} from '@canopy/core-runtime/node/chat/session-transfer';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  GitRepositoryWrite,
  GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';
import {
  WORKER_GIT_PATCH_MAX_CHARS,
  isSafeWorkerGitRelativePath,
} from '@canopy/protocol/canopy-core';
import { transferRefusal } from './chat-transfer-archive';
import { LINK_MODE } from './chat-transfer-patch';

interface Repo {
  repoId: string;
  name: string;
  identityKey: string;
  remoteUrl: string;
  source: string;
  checkout?: string;
}
export interface TransferWorkspace {
  id: string;
  name: string;
  type: SessionManifest['workspaceType'];
  repos: Repo[];
  root?: string;
}
const refused = (): Error =>
  transferRefusal('The project or one of its repositories is unavailable.');
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function confined(
  root: string,
  path: string,
  dir = false,
): Promise<void> {
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..')) throw refused();
  let p = root;
  for (const part of rel.split(sep)) {
    p = join(p, part);
    const st = await lstat(p);
    if (
      st.isSymbolicLink() ||
      (p === path && !dir ? !st.isFile() || st.nlink !== 1 : !st.isDirectory())
    )
      throw refused();
  }
  if (relative(await realpath(root), await realpath(path)) !== rel)
    throw refused();
}
async function readRecord(
  root: string,
  path: string,
): Promise<{ state: 'present'; raw: string }> {
  await confined(root, path);
  return { state: 'present', raw: await readFile(path, 'utf8') };
}

export async function transferWorkspace(
  root: string,
  git: GitRepositoryWritePort,
  id: string,
  worktreeId?: string,
): Promise<TransferWorkspace> {
  if (
    !isWorkspaceId(id) ||
    (worktreeId !== undefined && !isWorkspaceId(worktreeId))
  )
    throw refused();
  const base = join(root, 'workspaces', id);
  const index = readWorkspaceIndex(
    await readRecord(root, join(root, 'workspaces', 'index.json')),
    () => undefined,
  );
  const matches = index.entries.filter((entry) => entry.id === id);
  const item = matches[0];
  if (!item || matches.length !== 1 || index.authority !== 'ok')
    throw refused();
  const manifest = readWorkspaceManifest(
    await readRecord(root, join(base, 'workspace.json')),
  );
  if (manifest.authority !== 'ok' || manifest.document.type !== item.type)
    throw refused();
  const { document } = manifest;
  const repos: Repo[] = [];
  const workspace: TransferWorkspace = {
    id,
    type: item.type,
    name: item.name || id,
    repos,
  };
  if (item.type === 'cowork') return workspace;
  let checkoutRoot: string | undefined;
  if (worktreeId) {
    const list = readWorktreeList(
      await readRecord(root, join(base, 'worktrees.json')),
      id,
    );
    if (list.authority !== 'ok' || !list.complete) throw refused();
    const row = list.worktrees.find((r) => r.uuid === worktreeId);
    if (!row || !isWorkspaceId(row.displayName)) throw refused();
    checkoutRoot = worktreeCheckoutPathOf(root, id, document, row.displayName);
    await confined(base, checkoutRoot, true);
    workspace.root = checkoutRoot;
  }
  const add = async (
    repoId: string,
    name: string,
    source: unknown,
    child: boolean,
    hint?: unknown,
  ): Promise<void> => {
    if (
      typeof source !== 'string' ||
      !isAbsolute(source) ||
      !name ||
      (child && !isValidId(repoId))
    )
      throw refused();
    const raw =
      typeof hint === 'string' && hint.trim()
        ? hint.trim()
        : (await run(git, source, { kind: 'remote-get-origin-url' })).trim();
    const identityKey = sessionRemote(raw);
    if (repos.some((r) => r.identityKey === identityKey || r.repoId === repoId))
      throw refused();
    const remoteUrl = 'https://' + identityKey.slice('remote:'.length);
    const checkout =
      checkoutRoot &&
      (child ? join(checkoutRoot, 'repos', repoId) : checkoutRoot);
    if (checkout) await confined(base, checkout, true);
    repos.push({
      repoId,
      name,
      source,
      identityKey,
      remoteUrl,
      ...(checkout && { checkout }),
    });
  };
  if (item.type === 'single-repo')
    await add(id, workspace.name, document.repoPath, false);
  else {
    if (document.sourceRepoPath)
      await add(
        '__workspace_root__',
        workspace.name,
        document.sourceRepoPath,
        false,
      );
    if (!Array.isArray(document.repos)) throw refused();
    for (const child of document.repos) {
      if (
        !record(child) ||
        typeof child.id !== 'string' ||
        typeof child.name !== 'string'
      )
        throw refused();
      if (child.id !== '__workspace_root__')
        await add(
          child.id,
          child.name,
          child.repoPath,
          true,
          child.manifestUrl,
        );
    }
  }
  if (!repos.length) throw refused();
  return workspace;
}

async function run(
  git: GitRepositoryWritePort,
  cwd: string,
  command: GitRepositoryWrite,
): Promise<string> {
  const answer = await git.run(command, cwd);
  if (
    answer.exitCode !== 0 &&
    !(command.kind === 'session-new-file' && answer.exitCode === 1)
  )
    throw refused();
  return answer.stdout;
}

const INDEX_READ_PATHS = 200;
const INDEX_READ_CHARS = 24_000;
const MAX_INDEX_READS = 100;
const MAX_INDEX_ANSWER = 2 * 1024 * 1024;

export async function readIndexFileModes(
  git: GitRepositoryWritePort,
  checkout: string,
  paths: readonly string[],
): Promise<Map<string, string> | undefined> {
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const path of paths) {
    if (
      !batch.length ||
      batch.length >= INDEX_READ_PATHS ||
      size + path.length > INDEX_READ_CHARS
    ) {
      batch = [];
      batches.push(batch);
      size = 0;
    }
    batch.push(path);
    size += path.length;
  }
  if (batches.length > MAX_INDEX_READS) return undefined;
  const modes = new Map<string, string>();
  try {
    for (const some of batches) {
      const { exitCode, stdout } = await git.run(
        { kind: 'session-index-modes', paths: some },
        checkout,
      );
      if (exitCode !== 0 || stdout.length > MAX_INDEX_ANSWER) return undefined;
      for (const entry of stdout.split('\0')) {
        const tab = entry.indexOf('\t');
        const name = entry.slice(tab + 1);
        if (tab > 0 && modes.get(name) !== LINK_MODE)
          modes.set(name, entry.slice(0, 6));
      }
    }
  } catch {
    return undefined;
  }
  return modes;
}

export async function captureRepos(
  workspace: TransferWorkspace,
  git: GitRepositoryWritePort,
  files: Map<string, Buffer>,
  warnings: string[],
): Promise<SessionRepo[]> {
  const repos: SessionRepo[] = [];
  for (const repo of workspace.repos) {
    const { repoId, name, remoteUrl, identityKey, checkout } = repo;
    if (!checkout) throw refused();
    const read = (command: GitRepositoryWrite): Promise<string> =>
      run(git, checkout, command);
    const branchName = (await read({ kind: 'symbolic-head' }))
      .trim()
      .replace(/^refs\/heads\//, '');
    const headSha = (await read({ kind: 'head-sha' })).trim();
    const ahead = await git.run({ kind: 'session-ahead' }, checkout);
    if (ahead.exitCode !== 0 || Number(ahead.stdout) > 0)
      warnings.push('Unpushed commits are not included in this session.');
    let patch = await read({ kind: 'session-diff' });
    const paths = (await read({ kind: 'session-untracked' }))
      .split('\0')
      .filter(Boolean);
    if (paths.length > 10000) throw refused();
    for (const path of paths) {
      if (!isSafeWorkerGitRelativePath(path)) throw refused();
      await confined(checkout, join(checkout, path));
      patch += await read({ kind: 'session-new-file', path });
      if (patch.length > WORKER_GIT_PATCH_MAX_CHARS) throw refused();
    }
    const diffFile = 'diffs/' + repoId + '.patch';
    if (patch) {
      if (/^GIT binary patch$/m.test(patch))
        throw transferRefusal(
          'Remove binary changes before exporting this session.',
        );
      validatePatch(patch);
      files.set(diffFile, Buffer.from(patch));
    }
    repos.push({
      repoId,
      name,
      remoteUrl,
      identityKey,
      branchName,
      headSha,
      ...(patch && { diffFile }),
    });
  }
  return repos;
}

export function validatePatch(patch: string): void {
  if (
    !patch.startsWith('diff --git ') ||
    patch.length > WORKER_GIT_PATCH_MAX_CHARS ||
    patch.includes('\0')
  )
    throw refused();
  const pathAllowed = (path: string): void => {
    if (
      !isSafeWorkerGitRelativePath(path) ||
      Array.from(path).some((char) => char.charCodeAt(0) < 32) ||
      /[\\:"<>|?*]/.test(path) ||
      path
        .split('/')
        .some((part) => isWindowsDeviceName(part) || /[ .]$/.test(part)) ||
      /(?:^|\/)(?:\.env(?:\..*)?|id_rsa|id_ed25519|\.npmrc|\.netrc|\.git-credentials|credentials\.json|.*\.(?:pem|key|pfx))(?:\/|$)/i.test(
        path,
      )
    )
      throw transferRefusal('The session contains an unsafe patch path.');
  };
  let removed = 0;
  let added = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (removed || added) throw refused();
      const split = line.indexOf(' b/', 13);
      if (!line.startsWith('diff --git a/') || split < 0) throw refused();
      pathAllowed(line.slice(13, split));
      pathAllowed(line.slice(split + 3));
      continue;
    }
    if (!line || line === '\\ No newline at end of file') continue;
    if (removed || added) {
      if (!/^[ +-]/.test(line)) throw refused();
      if (!line.startsWith('+')) removed--;
      if (!line.startsWith('-')) added--;
      if (removed < 0 || added < 0) throw refused();
      continue;
    }
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (header) {
      removed = Number(header[1] ?? 1);
      added = Number(header[2] ?? 1);
      continue;
    }
    if (
      /^(?:(?:new file|deleted file|old|new) mode 100(?:644|755)|index [0-9a-f]+\.\.[0-9a-f]+(?: 100(?:644|755))?|(?:dis)?similarity index \d+%)$/.test(
        line,
      )
    )
      continue;
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const path = line.slice(4).split('\t')[0];
      if (path === '/dev/null') continue;
      if (!path || !/^([ab])\//.test(path)) throw refused();
      pathAllowed(path.slice(2));
    } else if (/^(?:rename|copy) (?:from|to) /.test(line)) {
      pathAllowed(line.replace(/^(?:rename|copy) (?:from|to) /, ''));
    } else throw refused();
  }
  if (removed || added) throw refused();
}

const BRANCH_FALLBACK =
  'The new worktree starts from the default base, so committed changes on the session branch may be missing.';

async function refreshOrigin(
  git: GitRepositoryWritePort,
  source: string,
  context: CanopyHandlerContext,
): Promise<boolean> {
  try {
    const { exitCode } = await git.run(
      { kind: 'fetch-origin-bounded' },
      source,
      context.execution?.childEnvironment,
      context.signal,
    );
    return exitCode === 0;
  } catch {
    context.signal.throwIfAborted();
    return false;
  }
}

export async function existingBranch(
  workspace: TransferWorkspace,
  manifest: SessionManifest,
  git: GitRepositoryWritePort,
  context: CanopyHandlerContext,
  warnings: string[],
): Promise<string | undefined> {
  const branch = manifest.repos[0]?.branchName;
  if (!branch) return undefined;
  const fallback = (reason: string): undefined => {
    warnings.push(reason + ' ' + BRANCH_FALLBACK);
    return undefined;
  };
  if (manifest.repos.some((repo) => repo.branchName !== branch))
    return fallback('The session repositories use different branches.');
  const quoted = '"' + branch + '"';
  if (
    workspace.type === 'multi-repo' &&
    !workspace.repos.some((r) => r.repoId === '__workspace_root__')
  )
    return fallback(
      'Branch ' +
        quoted +
        ' cannot be reused in a project without a source repository.',
    );
  const facts = await Promise.all(
    workspace.repos.map(async ({ source }) => {
      const named = await git.run(
        { kind: 'check-branch-name', name: branch },
        source,
      );
      if (named.exitCode !== 0)
        return { found: false, checkedOut: false, refreshed: true };
      const refreshed = await refreshOrigin(git, source, context);
      const [local, remote, list] = await Promise.all([
        git.run({ kind: 'local-branch', branch }, source),
        git.run({ kind: 'remote-branch', branch }, source),
        run(git, source, { kind: 'merge-worktree-list' }),
      ]);
      return {
        found: local.exitCode === 0 || remote.exitCode === 0,
        checkedOut: list.split(/\r?\n/).includes('branch refs/heads/' + branch),
        refreshed,
      };
    }),
  );
  const refreshed = facts.every((fact) => fact.refreshed);
  if (facts.some((fact) => !fact.found))
    return fallback(
      'Branch ' +
        quoted +
        (facts.some((fact) => fact.found)
          ? ' is missing from some repositories in this project'
          : ' was not found in this project') +
        (refreshed ? '.' : ', and origin could not be refreshed.'),
    );
  if (facts.some((fact) => fact.checkedOut))
    return fallback(
      'Branch ' + quoted + ' is already checked out in another worktree.',
    );
  if (!refreshed)
    warnings.push(
      'Origin could not be refreshed, so branch ' +
        quoted +
        ' may be missing its newest commits.',
    );
  return branch;
}

export async function reposAtOtherCommits(
  workspace: TransferWorkspace,
  manifest: SessionManifest,
  git: GitRepositoryWritePort,
): Promise<string[]> {
  const names = await Promise.all(
    manifest.repos.map(async ({ identityKey, headSha }) => {
      const repo = workspace.repos.find((r) => r.identityKey === identityKey);
      if (!headSha || !repo?.checkout) return undefined;
      const head = await git.run({ kind: 'head-sha' }, repo.checkout);
      return head.stdout.trim().toLowerCase() === headSha.toLowerCase()
        ? undefined
        : repo.name;
    }),
  );
  return names.filter((name) => name !== undefined);
}

interface CreatedBranch {
  source: string;
  branch: string;
  tip: string;
}
export async function createdBranches(
  workspace: TransferWorkspace,
  git: GitRepositoryWritePort,
): Promise<CreatedBranch[]> {
  return Promise.all(
    workspace.repos.map(async ({ source, checkout }) => {
      if (!checkout) throw refused();
      const [head, tip] = await Promise.all([
        run(git, checkout, { kind: 'symbolic-head' }),
        run(git, checkout, { kind: 'head-sha' }),
      ]);
      return {
        source,
        branch: head.trim().replace(/^refs\/heads\//, ''),
        tip: tip.trim(),
      };
    }),
  );
}
export async function deleteCreatedBranches(
  branches: readonly CreatedBranch[],
  git: GitRepositoryWritePort,
): Promise<void> {
  for (const { source, branch, tip } of branches)
    try {
      const list = await run(git, source, { kind: 'merge-worktree-list' });
      if (!list.split(/\r?\n/).includes('branch refs/heads/' + branch))
        await git.run({ kind: 'delete-branch-ref', branch, tip }, source);
    } catch {}
}

export async function ensureDirectory(
  root: string,
  path: string,
): Promise<void> {
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..')) throw refused();
  const parent = await lstat(root);
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw refused();
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if (!record(error) || error.code !== 'EEXIST') throw error;
    }
    await confined(root, current, true);
  }
}
export async function readBounded(
  root: string,
  path: string,
  limit: number,
): Promise<Buffer> {
  await confined(root, path);
  const before = await lstat(path);
  if (!before.isFile() || before.size > limit) throw refused();
  const handle = await open(path, 'r');
  try {
    const actual = await handle.stat();
    if (
      !actual.isFile() ||
      actual.nlink !== 1 ||
      actual.ino !== before.ino ||
      actual.dev !== before.dev ||
      actual.size !== before.size
    )
      throw refused();
    await confined(root, path);
    const data = Buffer.alloc(actual.size);
    let offset = 0;
    while (offset < data.length) {
      const chunk = await handle.read(
        data,
        offset,
        data.length - offset,
        offset,
      );
      if (!chunk.bytesRead) throw refused();
      offset += chunk.bytesRead;
    }
    return data;
  } finally {
    await handle.close();
  }
}
