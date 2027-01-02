import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SANDBOX_EXEC_FILE,
  SANDBOX_EXEC_DIGEST,
  sandboxExecMembers,
  verifyPackagedSandboxExecFresh,
} from '../packages/core-platform/src/execution-host/daemon-payload.ts';
import { writeSandboxExecDigest } from './lib/sandbox-exec-digest.cjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sourceDir = join(
  root,
  'packages/core-platform/native/local-sandbox-exec/src',
);
const sources = [
  'sandbox_exec.c',
  'view_check.c',
  'exec_env.c',
  'seccomp_filter.c',
].map((file) => join(sourceDir, file));
const headers = [
  'sandbox_protocol.h',
  'view_check.h',
  'exec_env.h',
  'seccomp_filter.h',
].map((file) => join(sourceDir, file));
const host = `${process.platform}-${process.arch}`;

async function buildSandboxExec(target, optional = false) {
  if (!sandboxExecMembers(target).length || target !== host)
    throw new Error(
      `Build the sandbox helper for ${target} on a matching host`,
    );

  const directory = join(root, '.cache', 'bin', target);
  const binary = join(directory, SANDBOX_EXEC_FILE);
  const record = join(directory, SANDBOX_EXEC_DIGEST);
  const marker = join(directory, '.local-sandbox-exec-source');
  const hash = createHash('sha256').update(target);
  for (const file of [...sources, ...headers, fileURLToPath(import.meta.url)])
    hash.update(readFileSync(file));
  const sourceHash = hash.digest('hex');
  if (
    existsSync(binary) &&
    existsSync(record) &&
    existsSync(marker) &&
    readFileSync(marker, 'utf8') === sourceHash
  ) {
    const stat = lstatSync(record);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error(`Invalid cached sandbox helper digest record: ${record}`);
    if (await verifyPackagedSandboxExecFresh(directory, target))
      throw new Error(
        `Cached sandbox helper failed digest verification: ${binary}`,
      );
    if ((stat.mode & 0o7777) !== 0o644) chmodSync(record, 0o644);
    return directory;
  }

  mkdirSync(directory, { recursive: true });
  const temporary = `${binary}.${randomUUID()}.tmp`;
  try {
    const compiler = spawnSync(
      '/usr/bin/cc',
      [
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        ...sources,
        '-o',
        temporary,
      ],
      { timeout: 60_000, stdio: 'inherit' },
    );
    if (compiler.status !== 0) {
      const reason =
        compiler.error?.message ?? compiler.signal ?? `exit ${compiler.status}`;
      const message = `Failed to compile ${SANDBOX_EXEC_FILE}: ${reason}`;
      if (!optional) throw new Error(message);
      console.warn(
        `${message}. Omitting the helper from the development daemon.`,
      );
      return null;
    }
    chmodSync(temporary, 0o755);
    renameSync(temporary, binary);
    writeSandboxExecDigest(directory);
    writeFileSync(marker, sourceHash);
    return directory;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function stageSandboxExec(
  destination,
  target,
  { developmentHost = false } = {},
) {
  const members = sandboxExecMembers(target);
  if (!members.length) return [];
  const optional =
    developmentHost &&
    !process.env.CI &&
    (process.env.CANOPY_RELEASE_FLAVOR ?? 'dev') === 'dev';
  const source = await buildSandboxExec(target, optional);
  if (!source) {
    for (const member of members)
      rmSync(join(destination, member), { force: true });
    return [];
  }
  if (source !== destination)
    for (const member of members)
      cpSync(join(source, member), join(destination, member));
  if (await verifyPackagedSandboxExecFresh(destination, target))
    throw new Error(`Invalid sandbox helper or digest in ${destination}`);
  return members.map((member) => join(destination, member));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const targets =
    args.length === 1 && args[0] === '--host'
      ? [host]
      : args.length === 2 && args[0] === '--targets'
        ? args[1].split(',')
        : null;
  if (!targets) throw new Error('Expected --host or --targets <targets>');
  for (const target of new Set(targets)) await buildSandboxExec(target);
}
