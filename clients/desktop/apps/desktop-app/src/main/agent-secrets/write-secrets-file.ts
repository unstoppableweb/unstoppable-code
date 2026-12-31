import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { appendFile, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  WRITE_SECRETS_FILE_WARNING,
  type WriteSecretsFileInput,
  type WriteSecretsFileResult,
} from '@canopy/agent-actions';
import { getResolvedGitExecutableForSpawn } from '../lib/git-executable';
import {
  getChatSecretStore,
  SecretFileFullError,
  type ChatSecretScope,
} from './chat-secret-store';
import { registerRunningSecretCommand } from '@canopy/desktop-shared/node/lib/running-secret-commands';
import { writePrivateFileAtomically } from './private-file';
import { SecretsFileFormatError, secretsFileText } from './secrets-file-format';
import {
  AgentSecretToolError,
  approveSecretUse,
  missingSecretNames,
  redeemChatSecrets,
  resolveInside,
  resolveToolRoot,
  type AgentSecretToolCallOptions,
  type AgentSecretToolHost,
} from './secret-tool-host';

const approvedPaths = new Set<string>();

function approvalKey(
  scope: ChatSecretScope,
  path: string,
  names: readonly string[],
): string {
  return [scope.projectId, scope.worktreeId, scope.chatId, path, ...names].join(
    '\0',
  );
}

export function resetWriteSecretsFileApprovalsForTests(): void {
  approvedPaths.clear();
}

async function git(
  cwd: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const executable = await getResolvedGitExecutableForSpawn();
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      {
        cwd,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
      },
      (error, stdout, stderr) => {
        const code =
          error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
        resolve({
          code,
          stdout: String(stdout).replace(/\r?\n$/, ''),
          stderr: String(stderr),
        });
      },
    );
  });
}

interface GitPlacement {
  top: string;
  repoPath: string;
  ignored: boolean;
}

async function gitPlacement(target: string): Promise<GitPlacement | null> {
  const top = await git(dirname(target), ['rev-parse', '--show-toplevel']);
  if (
    top.code === 128 &&
    /not a git repository|gitfile does not point to a valid repository/i.test(
      top.stderr,
    )
  )
    return null;
  if (top.code !== 0 || !top.stdout)
    throw new AgentSecretToolError(
      "git couldn't say whether this path is in a repository, so secrets were not written to it.",
    );
  const topReal = await realpath(top.stdout).catch(() => top.stdout);
  const repoPath = relative(topReal, target).split(sep).join('/');
  if (!repoPath || repoPath.startsWith('../') || isAbsolute(repoPath))
    throw new AgentSecretToolError(
      "git couldn't place this path in its repository, so secrets were not written to it.",
    );
  const tracked = await git(top.stdout, [
    'ls-files',
    '--error-unmatch',
    '--',
    `:(icase)${repoPath}`,
  ]);
  if (tracked.code === 0)
    throw new AgentSecretToolError(
      `${repoPath} is tracked by git, so secrets can't be written to it. Choose an untracked path, such as .env.local.`,
    );
  if (tracked.code !== 1)
    throw new AgentSecretToolError(
      `git couldn't say whether ${repoPath} is tracked, so secrets were not written to it.`,
    );
  const ignored = await git(top.stdout, [
    'check-ignore',
    '-q',
    '--no-index',
    '--',
    repoPath,
  ]);
  return { top: top.stdout, repoPath, ignored: ignored.code === 0 };
}

async function excludeFromGit(
  placement: GitPlacement,
  options: { file: boolean },
): Promise<void> {
  const exclude = await git(placement.top, [
    'rev-parse',
    '--git-path',
    'info/exclude',
  ]);
  if (exclude.code !== 0 || !exclude.stdout)
    throw new AgentSecretToolError(
      "This repository's exclude file couldn't be found, so the secrets file was not written.",
    );
  const excludePath = isAbsolute(exclude.stdout)
    ? exclude.stdout
    : join(placement.top, exclude.stdout);
  await mkdir(dirname(excludePath), { recursive: true });
  const current = await readFile(excludePath, 'utf8').catch(() => '');
  const escaped = (text: string): string =>
    text.replace(/([*?[\]\\!#])/g, '\\$1');
  const folder = dirname(placement.repoPath);
  const patterns = [
    ...(options.file ? [`/${escaped(placement.repoPath)}`] : []),
    `/${folder === '.' ? '' : `${escaped(folder)}/`}.${escaped(basename(placement.repoPath))}.*.tmp`,
  ];
  const lines = current.split(/\r?\n/);
  const missing = patterns.filter((pattern) => !lines.includes(pattern));
  if (missing.length)
    await appendFile(
      excludePath,
      `${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`,
      'utf8',
    );
}

const writesByPath = new Map<string, Promise<unknown>>();

export function secretsFileWriteQueue(target: string): string {
  return dirname(target);
}

function serialized<T>(path: string, work: () => Promise<T>): Promise<T> {
  const previous = writesByPath.get(path) ?? Promise.resolve();
  const result = previous.then(work, work);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  writesByPath.set(path, tail);
  void tail.then(() => {
    if (writesByPath.get(path) === tail) writesByPath.delete(path);
  });
  return result;
}

export async function writeSecretsFile(
  host: AgentSecretToolHost,
  input: WriteSecretsFileInput,
  options: AgentSecretToolCallOptions = {},
): Promise<WriteSecretsFileResult> {
  const stopped = new AbortController();
  const unregister = registerRunningSecretCommand(host.scope, () =>
    stopped.abort(),
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, stopped.signal])
    : stopped.signal;
  try {
    return await writeSecretsFileOnce(host, input, { ...options, signal });
  } finally {
    unregister();
  }
}

async function writeSecretsFileOnce(
  host: AgentSecretToolHost,
  input: WriteSecretsFileInput,
  options: AgentSecretToolCallOptions & { signal: AbortSignal },
): Promise<WriteSecretsFileResult> {
  if (getChatSecretStore().storageMode() !== 'encrypted')
    throw new AgentSecretToolError(
      "Secure storage isn't available on this computer, so secrets stay in memory for this session and aren't written to files. Use RunWithSecrets instead.",
    );
  const keys = Object.keys(input.entries);
  const names = [...new Set(Object.values(input.entries))].sort();
  const missing = await missingSecretNames(host.scope, names);
  const sessionOnly = await getChatSecretStore().sessionOnlyNames(
    host.scope,
    names,
  );
  if (sessionOnly.length)
    throw new AgentSecretToolError(
      `These secrets are kept in memory for this session only, so they aren't written to files: ${sessionOnly.join(', ')}. Use RunWithSecrets instead.`,
    );
  if (missing.length)
    throw new AgentSecretToolError(
      `This chat doesn't hold ${missing.join(', ')}, so nothing was written. Ask for ${missing.length === 1 ? 'it' : 'them'} with RequestSecrets first.`,
    );
  const root = await resolveToolRoot(host.root);
  const parent = dirname(input.path);
  if (parent !== '.') {
    const nearest = await nearestExistingFolder(root, parent);
    await resolveInside(root, nearest);
    await mkdir(join(root, parent), { recursive: true });
  }
  const folder = await resolveInside(root, parent);
  const target = join(folder, basename(input.path));
  return serialized(secretsFileWriteQueue(target), () =>
    writeResolvedSecretsFile(host, input, options, { names, keys, target }),
  );
}

async function writeResolvedSecretsFile(
  host: AgentSecretToolHost,
  input: WriteSecretsFileInput,
  options: AgentSecretToolCallOptions & { signal: AbortSignal },
  resolved: { names: string[]; keys: string[]; target: string },
): Promise<WriteSecretsFileResult> {
  const { names, keys, target } = resolved;
  const existing = await lstat(target).catch(() => null);
  if (existing && !existing.isFile())
    throw new AgentSecretToolError(
      `${input.path} is not a regular file, so secrets can't be written to it.`,
    );
  let placement = await gitPlacement(target);
  const key = approvalKey(host.scope, target, names);
  if (!approvedPaths.has(key)) {
    const asked = await approveSecretUse(
      host,
      {
        kind: 'agent-secret-use',
        tool: 'WriteSecretsFile',
        path: input.path,
        secretNames: names,
      },
      options,
    );
    if (asked) approvedPaths.add(key);
  }
  await assertFolderUnchanged(target, host.root, input.path);
  placement = await gitPlacement(target);
  const present = await lstat(target).catch(() => null);
  if (present && !present.isFile())
    throw new AgentSecretToolError(
      `${input.path} is not a regular file, so secrets can't be written to it.`,
    );
  const gitExcluded = placement !== null && !placement.ignored;
  if (placement) {
    await excludeFromGit(placement, { file: gitExcluded });
    const folder = dirname(placement.repoPath);
    const staging = `${folder === '.' ? '' : `${folder}/`}.${basename(placement.repoPath)}.${randomUUID()}.tmp`;
    for (const path of [placement.repoPath, staging]) {
      const ignored = await git(placement.top, [
        'check-ignore',
        '-q',
        '--no-index',
        '--',
        path,
      ]);
      if (ignored.code !== 0)
        throw new AgentSecretToolError(
          `${input.path} could not be excluded from git, so secrets were not written to it. Choose a simpler file name.`,
        );
    }
  }
  const merge =
    (input.mode ?? (input.format === 'raw' ? 'replace' : 'merge')) === 'merge';
  let current: string | null = null;
  if (merge && present) {
    try {
      current = await readFile(target, 'utf8');
    } catch {
      throw new AgentSecretToolError(
        `${input.path} couldn't be read to merge into, so nothing was written. Use mode replace to overwrite it.`,
      );
    }
  }
  const stopped = (): void => {
    if (options.signal.aborted)
      throw new AgentSecretToolError('The call was stopped before it wrote.');
  };
  stopped();
  const values = await redeemChatSecrets(host.scope, names, options.signal);
  const entries = keys.map((entryKey): [string, string] => {
    const value = values.get(input.entries[entryKey] ?? '');
    if (value === undefined)
      throw new AgentSecretToolError(
        "This chat's secrets couldn't be read. Ask for them again with RequestSecrets.",
      );
    return [entryKey, value];
  });
  if (
    !(await getChatSecretStore().holdsEncrypted(
      host.scope,
      entries.map(([entryKey, value]) => ({
        name: input.entries[entryKey] ?? entryKey,
        value,
      })),
    ))
  )
    throw new AgentSecretToolError(
      'These secrets changed or are kept in memory for this session only, so nothing was written. Use RunWithSecrets instead, or ask for them again.',
    );
  let text: string;
  try {
    text = secretsFileText(input.format, entries, current);
  } catch (error) {
    if (error instanceof SecretsFileFormatError)
      throw new AgentSecretToolError(error.message);
    throw error;
  }
  stopped();
  const store = getChatSecretStore();
  store.beginSecretFileWrite(target);
  try {
    return await recordAndWrite(host, input, store, {
      target,
      text,
      entries,
      merge,
      names,
      keys,
      gitExcluded,
      stopped,
      signal: options.signal,
    });
  } finally {
    store.finishSecretFileWrite(target);
  }
}

async function recordAndWrite(
  host: AgentSecretToolHost,
  input: WriteSecretsFileInput,
  store: ReturnType<typeof getChatSecretStore>,
  plan: {
    target: string;
    text: string;
    entries: Array<[string, string]>;
    merge: boolean;
    names: string[];
    keys: string[];
    gitExcluded: boolean;
    stopped: () => void;
    signal: AbortSignal;
  },
): Promise<WriteSecretsFileResult> {
  const { target, text, entries, merge, names, keys, gitExcluded, stopped } =
    plan;
  const written = entries.map(([entryKey, value]) => ({
    name: input.entries[entryKey] ?? entryKey,
    value,
  }));
  try {
    await store.registerSecretFile(host.scope, target, written, {
      replace: !merge,
    });
  } catch (error) {
    if (error instanceof SecretFileFullError)
      throw new AgentSecretToolError(
        `${input.path} has been given too many different secret values to keep hiding them. Write it with mode replace, or choose another path.`,
      );
    throw error;
  }
  stopped();
  await assertFolderUnchanged(target, host.root, input.path);
  let installed: boolean;
  try {
    installed = await writePrivateFileAtomically(target, text, plan.signal);
  } catch (error) {
    if (plan.signal.aborted) stopped();
    throw error;
  }
  if (!installed)
    throw new AgentSecretToolError(
      `${input.path} couldn't be made readable by you alone here, so secrets were not written to it.`,
    );
  if (!merge)
    await store
      .keepOnlySecretFileValues(target, written)
      .catch(() => undefined);
  await store.audit({
    event: 'used',
    scope: host.scope,
    names,
    tool: 'WriteSecretsFile',
    path: input.path,
  });
  return {
    path: input.path,
    written: keys,
    gitExcluded,
    warning: WRITE_SECRETS_FILE_WARNING,
  };
}

async function assertFolderUnchanged(
  target: string,
  root: string,
  displayPath: string,
): Promise<void> {
  const folder = dirname(target);
  const [now, rootNow] = await Promise.all([
    realpath(folder).catch(() => null),
    resolveToolRoot(root),
  ]);
  const rest = now === null ? null : relative(rootNow, now);
  if (
    now !== folder ||
    rest === null ||
    rest === '..' ||
    rest.startsWith(`..${sep}`) ||
    isAbsolute(rest)
  )
    throw new AgentSecretToolError(
      `The folder of ${displayPath} changed while you decided, so secrets were not written to it.`,
    );
}

async function nearestExistingFolder(
  root: string,
  relativeFolder: string,
): Promise<string> {
  let folder = relativeFolder;
  while (folder !== '.' && folder !== '') {
    const info = await lstat(join(root, folder)).catch(() => null);
    if (info) return folder;
    folder = dirname(folder);
  }
  return '.';
}
