import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type BigIntStats, constants as fsConstants } from 'node:fs';
import { type FileHandle, lstat, open as openFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { SqliteStoreError } from './errors';
import {
  MAIN_FILE_COPIER_CODES,
  MAIN_FILE_COPIER_RESULT_VERSION,
  MAIN_FILE_COPY_NAME,
  isCanonicalPath,
  type MainFileCopierCode,
  type MainFileCopierIdentity,
  type MainFileSnapshot,
  mainFileCopierArguments,
} from './main-file-copier-child';
import { refuseUnsupportedPlatform } from './platform-gate';
import {
  copyDiskReserve,
  copyFolderChanged,
  copySizeLimit,
  copySourceChanged,
} from './private-image-copy';
import { hasTrustedFileFacts } from './store-root';

/*
 * The SQLite store main-file copier port (CAN-7173). The store host never
 * holds a raw descriptor on an original main file; a child process copies it.
 * A host adapter owns only the launch: the executable and the fixed argument
 * prefix, checked before each launch.
 */

export interface MainFileCopyRequest {
  readonly platform: PlatformOperatingSystem;
  /** Lossless absolute path of the checked original main file. */
  readonly source: string;
  readonly expect: MainFileSnapshot;
  /** Lossless absolute path of the copy folder, in the store folder. */
  readonly targetFolder: string;
  readonly folderId: MainFileCopierIdentity;
  readonly maxBytes: bigint;
  readonly remainingMs: () => number;
  /** The strict-open path ACL verifier; required on darwin. */
  readonly verifyDarwinFileAcl?: (
    file: string,
    observed: BigIntStats,
  ) => Promise<boolean>;
}

export interface MainFileCopyResult {
  readonly target: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
}

export type CopyMainFile = (
  request: MainFileCopyRequest,
) => Promise<MainFileCopyResult>;

export interface MainFileCopierCommand {
  readonly executable: string;
  readonly prefix: readonly string[];
}

/** Checks the copier identity; throws `copy_child_failed` on any doubt. */
export interface MainFileCopierLaunch {
  readonly prepare: () => Promise<MainFileCopierCommand>;
}

export interface PlainNodeCopierScript {
  readonly script: string;
  readonly sha256: string;
}

const FLOOR_BYTES_PER_MS = 50_000; // 50 MB/s
export const MAIN_FILE_COPY_START_ALLOWANCE_MS = 10_000;
const RESULT_MAX_BYTES = 4096;
const SCRIPT_MAX_BYTES = 16 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const TARGET = /^(0|[1-9][0-9]*):(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/;
const CODES: ReadonlySet<string> = new Set(MAIN_FILE_COPIER_CODES);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const PLAIN_NODE_EXECUTABLE = process.execPath;

function refusal(step: string): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, { step });
}

/** `O_NONBLOCK` where the host has it, so a FIFO cannot stall an open. */
export function nonBlockFlag(): number {
  const value: unknown = Reflect.get(fsConstants, 'O_NONBLOCK');
  return typeof value === 'number' ? value : 0;
}

export function copyChildFailed(): SqliteStoreError {
  return refusal('copy_child_failed');
}

function invalidRequest(step: 'path' | 'arguments'): SqliteStoreError {
  return new SqliteStoreError('INVALID_REQUEST', undefined, { step });
}

function isUnsigned(value: unknown): value is bigint {
  return typeof value === 'bigint' && value >= 0n;
}

async function requireValidRequest(
  request: MainFileCopyRequest,
): Promise<void> {
  refuseUnsupportedPlatform(request.platform);
  const { source, targetFolder, expect: e, folderId, maxBytes } = request;
  const facts = [e.dev, e.ino, e.size, e.mtimeNs, e.ctimeNs, maxBytes];
  if (
    ![...facts, folderId.dev, folderId.ino].every(isUnsigned) ||
    maxBytes > MAX_SAFE
  )
    throw invalidRequest('arguments');
  if (!(await isCanonicalPath(source))) throw copySourceChanged();
  if (!(await isCanonicalPath(targetFolder))) throw copyFolderChanged();
  if (dirname(targetFolder) !== dirname(source) || targetFolder === source)
    throw invalidRequest('path');
}

type CopyOutcome =
  | { readonly result: MainFileCopyResult }
  | { readonly error: unknown };

interface ChildRun {
  /** The child did not start, was stopped, or wrote too much. */
  readonly failed: boolean;
  /** The deadline passed; the child was stopped and its exit observed. */
  readonly expired: boolean;
  readonly code: number | null;
  readonly stdout: Buffer;
}

/**
 * Empty environment (so no `NODE_OPTIONS`), no shell, no exec arguments.
 * Stops only its own child handle; settles after the child's exit event.
 */
function runChild(
  command: MainFileCopierCommand,
  args: readonly string[],
  cwd: string,
  deadline: number,
): Promise<ChildRun> {
  return new Promise<ChildRun>((resolve) => {
    let child: ChildProcess;
    // A spent deadline launches nothing.
    if (!(deadline - performance.now() > 0)) {
      resolve({
        failed: true,
        expired: true,
        code: null,
        stdout: Buffer.alloc(0),
      });
      return;
    }
    try {
      child = spawn(command.executable, [...command.prefix, ...args], {
        cwd,
        // Node copies NODE_V8_COVERAGE into every child unless it is named.
        env: { NODE_V8_COVERAGE: undefined },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolve({
        failed: true,
        expired: false,
        code: null,
        stdout: Buffer.alloc(0),
      });
      return;
    }
    const chunks: Buffer[] = [];
    let kept = 0;
    let failed = false;
    let expired = false;
    let settled = false;
    const stop = (): void => {
      failed = true;
      child.kill('SIGKILL');
    };
    // Armed after the spawn for the time left, so a slow spawn uses it up.
    const left = Math.max(0, deadline - performance.now());
    const timer = setTimeout(() => {
      expired = true;
      stop();
    }, left);
    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ failed, expired, code, stdout: Buffer.concat(chunks) });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (failed) return;
      kept += chunk.length;
      if (kept > RESULT_MAX_BYTES) stop();
      else chunks.push(chunk);
    });
    child.stderr?.resume();
    child.once('error', () => {
      failed = true;
      if (child.pid === undefined) settle(null); // never started: no exit
    });
    child.once('close', (code: number | null) => settle(code));
  });
}

type ResultLine =
  | {
      readonly ok: true;
      readonly made: MainFileCopierIdentity;
      readonly size: bigint;
    }
  | { readonly ok: false; readonly code: MainFileCopierCode };

function isCode(value: unknown): value is MainFileCopierCode {
  return typeof value === 'string' && CODES.has(value);
}

function hasKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.join() === [...keys].sort().join();
}

/** The exact one-line result, or undefined. */
function parseResultLine(bytes: Buffer): ResultLine | undefined {
  const text = bytes.toString('utf8');
  const body = text.slice(0, -1);
  if (
    !Buffer.from(text, 'utf8').equals(bytes) ||
    !text.endsWith('\n') ||
    /[\r\n]/.test(body)
  )
    return undefined;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  if (Reflect.get(value, 'v') !== MAIN_FILE_COPIER_RESULT_VERSION)
    return undefined;
  const ok: unknown = Reflect.get(value, 'ok');
  const target: unknown = Reflect.get(value, 'target');
  const code: unknown = Reflect.get(value, 'code');
  if (ok === true && hasKeys(value, ['v', 'ok', 'target'])) {
    const match = typeof target === 'string' ? TARGET.exec(target) : null;
    const [, dev, ino, size] = match ?? [];
    if (dev === undefined || ino === undefined || size === undefined)
      return undefined;
    const made = { dev: BigInt(dev), ino: BigInt(ino) };
    return { ok: true, made, size: BigInt(size) };
  }
  if (ok !== false || !hasKeys(value, ['v', 'ok', 'code']) || !isCode(code))
    return undefined;
  return { ok: false, code };
}

function childRefusal(code: MainFileCopierCode): SqliteStoreError {
  if (code === 'disk_full') return copyDiskReserve();
  if (code === 'source_changed') return copySourceChanged();
  if (code === 'folder_changed' || code === 'target_exists')
    return copyFolderChanged();
  return code === 'too_large' ? copySizeLimit() : copyChildFailed();
}

/**
 * The one deadline of a copy, on the monotonic clock, taken once at entry:
 * now + min(remaining call deadline, size / 50 MB/s + 10 s).
 */
function copyDeadline(request: MainFileCopyRequest): number {
  const floor =
    Number(request.expect.size) / FLOOR_BYTES_PER_MS +
    MAIN_FILE_COPY_START_ALLOWANCE_MS;
  const remaining = request.remainingMs();
  const allowed = Number.isNaN(remaining) ? 0 : Math.min(remaining, floor);
  return performance.now() + allowed;
}

/** At most `limit` bytes from the start; undefined when the file has more. */
export async function readAtMost(
  handle: FileHandle,
  limit: number,
): Promise<Buffer | undefined> {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const free = buffer.length - length;
    const { bytesRead } = await handle.read(buffer, length, free, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length > limit ? undefined : buffer.subarray(0, length);
}

function lstatOrNone(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((): undefined => undefined);
}

/** The parent repeats the child's checks on the named entries. */
async function requireMadeCopy(
  request: MainFileCopyRequest,
  line: { readonly made: MainFileCopierIdentity; readonly size: bigint },
): Promise<MainFileCopyResult> {
  const target = join(request.targetFolder, MAIN_FILE_COPY_NAME);
  const made = await lstatOrNone(target);
  const folder = await lstatOrNone(request.targetFolder);
  if (
    made === undefined ||
    !made.isFile() ||
    made.nlink !== 1n ||
    made.dev !== line.made.dev ||
    made.ino !== line.made.ino ||
    made.size !== line.size ||
    made.size !== request.expect.size ||
    (made.mode & 0o7777n) !== 0o600n ||
    !hasTrustedFileFacts(made.uid, made.mode) ||
    folder === undefined ||
    !folder.isDirectory() ||
    folder.dev !== request.folderId.dev ||
    folder.ino !== request.folderId.ino ||
    made.dev !== folder.dev
  )
    throw copyFolderChanged();
  if (request.platform === 'darwin') {
    const verify = request.verifyDarwinFileAcl;
    if (verify === undefined) throw refusal('file_acl');
    const trusted = await verify(target, made);
    const again = await lstatOrNone(target);
    const keys = ['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink'] as const;
    if (
      again === undefined ||
      !again.isFile() ||
      keys.some((key) => again[key] !== made[key]) ||
      again.mtimeNs !== made.mtimeNs ||
      again.ctimeNs !== made.ctimeNs
    )
      throw copyFolderChanged();
    if (trusted !== true) throw refusal('file_acl');
  }
  const source = await lstatOrNone(request.source);
  const { expect } = request;
  if (
    source === undefined ||
    !source.isFile() ||
    source.nlink !== 1n ||
    source.dev !== expect.dev ||
    source.ino !== expect.ino ||
    source.size !== expect.size ||
    source.mtimeNs !== expect.mtimeNs ||
    source.ctimeNs !== expect.ctimeNs
  )
    throw copySourceChanged();
  return { target, dev: made.dev, ino: made.ino, size: made.size };
}

async function copyWithin(
  launch: MainFileCopierLaunch,
  request: MainFileCopyRequest,
  deadline: number,
): Promise<MainFileCopyResult> {
  await requireValidRequest(request);
  const command = await launch.prepare().catch((): never => {
    throw copyChildFailed();
  });
  const args = mainFileCopierArguments(request);
  const cwd = dirname(request.source);
  const run = await runChild(command, args, cwd, deadline);
  if (run.expired) throw refusal('timeout');
  const line = run.failed ? undefined : parseResultLine(run.stdout);
  if (line === undefined || run.code !== (line.ok ? 0 : 2))
    throw copyChildFailed();
  if (!line.ok) throw childRefusal(line.code);
  return requireMadeCopy(request, line);
}

/**
 * The copier port over one launch adapter. It never deletes: a refused or
 * partial copy stays under its one name for the caller's folder discard.
 */
export function createMainFileCopier(
  launch: MainFileCopierLaunch,
): CopyMainFile {
  return async (request) => {
    const deadline = copyDeadline(request);
    let outcome: CopyOutcome;
    try {
      outcome = { result: await copyWithin(launch, request, deadline) };
    } catch (error) {
      outcome = { error };
    }
    // The one exit, and the one place where time decides the outcome.
    if (!(deadline - performance.now() > 0)) throw refusal('timeout');
    if ('error' in outcome) throw outcome.error;
    return outcome.result;
  };
}

/** One no-follow open: regular, one link, own user, no group or other write. */
async function requireScriptDigest({
  script,
  sha256,
}: PlainNodeCopierScript): Promise<void> {
  const noFollow: unknown = Reflect.get(fsConstants, 'O_NOFOLLOW');
  if (
    typeof noFollow !== 'number' ||
    !SHA256_HEX.test(sha256) ||
    !(await isCanonicalPath(script))
  )
    throw copyChildFailed();
  const flags = fsConstants.O_RDONLY | noFollow | nonBlockFlag();
  const handle = await openFile(script, flags).catch((): never => {
    throw copyChildFailed();
  });
  try {
    const held = await handle.stat({ bigint: true });
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    if (
      !held.isFile() ||
      held.nlink !== 1n ||
      held.uid !== BigInt(uid) ||
      (held.mode & 0o022n) !== 0n ||
      held.size > BigInt(SCRIPT_MAX_BYTES)
    )
      throw copyChildFailed();
    const bytes = await readAtMost(handle, SCRIPT_MAX_BYTES);
    if (
      bytes === undefined ||
      createHash('sha256').update(bytes).digest('hex') !== sha256
    )
      throw copyChildFailed();
  } finally {
    await handle.close();
  }
}

/**
 * Plain Node runs a host-built script whose sha256 the host build defined.
 * Dev and tests only: production hosts use the daemon role. Node runs the
 * script by pathname after the check, so a same-user writer can replace it
 * in between (limit L1). Revisit before a production host selects this.
 */
export function plainNodeMainFileCopierLaunch(
  script: PlainNodeCopierScript,
): MainFileCopierLaunch {
  return {
    prepare: async () => {
      await requireScriptDigest(script);
      return { executable: PLAIN_NODE_EXECUTABLE, prefix: [script.script] };
    },
  };
}

/**
 * The Electron utility-process launcher is a stub: Electron main hosts no
 * store. Build it only when it does.
 */
export function utilityProcessMainFileCopier(): CopyMainFile {
  return () => Promise.reject(copyChildFailed());
}
