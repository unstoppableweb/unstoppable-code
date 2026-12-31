import { type BigIntStats, constants as fsConstants } from 'node:fs';
import {
  type FileHandle,
  lstat,
  open as openFile,
  realpath,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

/*
 * The SQLite store main-file copier child (CAN-7173). It runs in its own
 * process because closing any descriptor of a file drops the process's POSIX
 * locks on it. Only `node:` imports, so a host can bundle it as one script.
 */

export const MAIN_FILE_COPY_NAME = 'database.sqlite';
export const MAIN_FILE_COPIER_RESULT_VERSION = 1;
export const MAIN_FILE_COPIER_CODES = [
  'source_changed',
  'folder_changed',
  'target_exists',
  'too_large',
  'disk_full',
  'io',
  'bad_request',
] as const;
export type MainFileCopierCode = (typeof MAIN_FILE_COPIER_CODES)[number];

export interface MainFileCopierIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface MainFileSnapshot extends MainFileCopierIdentity {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface MainFileCopierArguments {
  readonly source: string;
  readonly targetFolder: string;
  readonly folderId: MainFileCopierIdentity;
  readonly expect: MainFileSnapshot;
  readonly maxBytes: bigint;
}

export interface MainFileCopierOutcome {
  readonly exitCode: 0 | 2;
  readonly line: string;
}

const CHUNK_BYTES = 1024 * 1024;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const NAMES = [
  '--source',
  '--target-folder',
  '--folder-id',
  '--expect',
  '--max-bytes',
] as const;
const NOT_THE_ENTRY: ReadonlySet<string> = new Set([
  'ELOOP',
  'ENOENT',
  'ENOTDIR',
]);
const DISK_FULL: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT']);
const EXISTS: ReadonlySet<string> = new Set(['EEXIST']);

class CopierRefusal extends Error {
  public constructor(public readonly code: MainFileCopierCode) {
    super(code);
  }
}

function hasCode(error: unknown, codes: ReadonlySet<string>): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && codes.has(code);
}

function decimals(value: string, count: number): bigint[] | undefined {
  const parts = value.split(':');
  if (parts.length !== count || !parts.every((part) => DECIMAL.test(part)))
    return undefined;
  return parts.map((part) => BigInt(part));
}

/**
 * The one path rule of the parent and the child: a path is accepted only when
 * it is its own lossless realpath. So no symlink in any component, no
 * trailing separator, and no empty, `.` or `..` part.
 */
export async function isCanonicalPath(path: string): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  try {
    const resolved = await realpath(path, { encoding: 'buffer' });
    return Buffer.from(path, 'utf8').equals(resolved);
  } catch {
    return false;
  }
}

function pathArgument(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function joined(values: readonly bigint[]): string {
  return values.map(String).join(':');
}

/** The child arguments, in their one fixed order. */
export function mainFileCopierArguments(
  request: MainFileCopierArguments,
): string[] {
  const { folderId: id, expect: e } = request;
  return [
    '--source',
    request.source,
    '--target-folder',
    request.targetFolder,
    '--folder-id',
    joined([id.dev, id.ino]),
    '--expect',
    joined([e.dev, e.ino, e.size, e.mtimeNs, e.ctimeNs]),
    '--max-bytes',
    String(request.maxBytes),
  ];
}

export function parseMainFileCopierArguments(
  argv: readonly string[],
): MainFileCopierArguments | undefined {
  if (argv.length !== NAMES.length * 2) return undefined;
  if (NAMES.some((name, index) => argv[index * 2] !== name)) return undefined;
  const [, sourceText, , folderText, , idText, , expectText, , maxText] = argv;
  const source = pathArgument(sourceText);
  const targetFolder = pathArgument(folderText);
  const [folderDev, folderIno] = decimals(idText ?? '', 2) ?? [];
  const facts = decimals(expectText ?? '', 5) ?? [];
  const [dev, ino, size, mtimeNs, ctimeNs] = facts;
  const [maxBytes] = decimals(maxText ?? '', 1) ?? [];
  if (
    source === undefined ||
    targetFolder === undefined ||
    folderDev === undefined ||
    folderIno === undefined ||
    dev === undefined ||
    ino === undefined ||
    size === undefined ||
    mtimeNs === undefined ||
    ctimeNs === undefined ||
    maxBytes === undefined ||
    maxBytes > MAX_SAFE
  )
    return undefined;
  return {
    source,
    targetFolder,
    folderId: { dev: folderDev, ino: folderIno },
    expect: { dev, ino, size, mtimeNs, ctimeNs },
    maxBytes,
  };
}

function matches(held: BigIntStats, expect: MainFileSnapshot): boolean {
  return (
    held.isFile() &&
    held.nlink === 1n &&
    held.dev === expect.dev &&
    held.ino === expect.ino &&
    held.size === expect.size &&
    held.mtimeNs === expect.mtimeNs &&
    held.ctimeNs === expect.ctimeNs
  );
}

function openFlag(name: string): number {
  const value: unknown = Reflect.get(fsConstants, name);
  return typeof value === 'number' ? value : 0;
}

async function open(
  path: string,
  flags: number,
  refusal: (error: unknown) => MainFileCopierCode | undefined,
): Promise<FileHandle> {
  try {
    return await openFile(path, flags, 0o600);
  } catch (error) {
    const code = refusal(error);
    throw code === undefined ? error : new CopierRefusal(code);
  }
}

/** Reads the held source by position; holes become written zeros. */
async function copyHeld(
  input: FileHandle,
  output: FileHandle,
  size: number,
): Promise<void> {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  for (let position = 0; position < size; ) {
    const want = Math.min(CHUNK_BYTES, size - position);
    const { bytesRead } = await input.read(buffer, 0, want, position);
    if (bytesRead === 0) throw new CopierRefusal('source_changed');
    for (let written = 0; written < bytesRead; ) {
      const { bytesWritten } = await output
        .write(buffer, written, bytesRead - written, position + written)
        .catch((error: unknown): never => {
          if (hasCode(error, DISK_FULL)) throw new CopierRefusal('disk_full');
          throw error;
        });
      if (bytesWritten === 0) throw new CopierRefusal('io');
      written += bytesWritten;
    }
    position += bytesRead;
  }
}

function targetRefusal(error: unknown): MainFileCopierCode | undefined {
  if (hasCode(error, EXISTS)) return 'target_exists';
  if (hasCode(error, DISK_FULL)) return 'disk_full';
  return hasCode(error, NOT_THE_ENTRY) ? 'folder_changed' : undefined;
}

function lstatOrNone(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((): undefined => undefined);
}

async function requireFolder(request: MainFileCopierArguments): Promise<void> {
  if (!(await isCanonicalPath(request.targetFolder)))
    throw new CopierRefusal('folder_changed');
  const folder = await lstatOrNone(request.targetFolder);
  if (
    folder === undefined ||
    !folder.isDirectory() ||
    folder.dev !== request.folderId.dev ||
    folder.ino !== request.folderId.ino
  )
    throw new CopierRefusal('folder_changed');
}

async function copyMain(request: MainFileCopierArguments): Promise<string> {
  const noFollow = openFlag('O_NOFOLLOW');
  if (noFollow === 0) throw new CopierRefusal('bad_request');
  const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL } = fsConstants;
  const readFlags = O_RDONLY | noFollow | openFlag('O_NONBLOCK');
  if (!(await isCanonicalPath(request.source)))
    throw new CopierRefusal('source_changed');
  const input = await open(request.source, readFlags, (error) =>
    hasCode(error, NOT_THE_ENTRY) ? 'source_changed' : undefined,
  );
  try {
    const held = await input.stat({ bigint: true });
    if (!matches(held, request.expect))
      throw new CopierRefusal('source_changed');
    if (held.size > request.maxBytes) throw new CopierRefusal('too_large');
    await requireFolder(request);
    const target = join(request.targetFolder, MAIN_FILE_COPY_NAME);
    const output = await open(
      target,
      O_WRONLY | O_CREAT | O_EXCL | noFollow,
      targetRefusal,
    );
    try {
      // Node cannot create relative to a folder descriptor, so check after
      // the create that the folder and the name still lead to this file.
      // Nothing is unlinked by path on a difference.
      await requireFolder(request);
      const created = await output.stat({ bigint: true });
      const atName = await lstatOrNone(target);
      if (
        atName === undefined ||
        atName.dev !== created.dev ||
        atName.ino !== created.ino
      )
        throw new CopierRefusal('folder_changed');
      await output.chmod(0o600); // the create mode passes through the umask
      await copyHeld(input, output, Number(held.size));
      const after = await input.stat({ bigint: true });
      const named = await lstatOrNone(request.source);
      if (
        !matches(after, request.expect) ||
        named === undefined ||
        named.dev !== held.dev ||
        named.ino !== held.ino
      )
        throw new CopierRefusal('source_changed');
      const made = await output.stat({ bigint: true });
      if (!made.isFile() || made.size !== held.size)
        throw new CopierRefusal('io');
      return joined([made.dev, made.ino, made.size]);
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

function outcome(exitCode: 0 | 2, fields: object): MainFileCopierOutcome {
  const value = { v: MAIN_FILE_COPIER_RESULT_VERSION, ...fields };
  return { exitCode, line: `${JSON.stringify(value)}\n` };
}

/** Runs one copy. Never rejects: every failure is a refusal line. */
export async function runMainFileCopier(
  argv: readonly string[],
): Promise<MainFileCopierOutcome> {
  const request = parseMainFileCopierArguments(argv);
  if (request === undefined)
    return outcome(2, { ok: false, code: 'bad_request' });
  try {
    return outcome(0, { ok: true, target: await copyMain(request) });
  } catch (error) {
    const code = error instanceof CopierRefusal ? error.code : 'io';
    return outcome(2, { ok: false, code });
  }
}

/** The child process body: one line on stdout, then exit 0 or 2. */
export function runMainFileCopierProcess(argv: readonly string[]): void {
  void runMainFileCopier(argv).then((result) => {
    process.exitCode = result.exitCode;
    process.stdout.write(result.line);
  });
}
