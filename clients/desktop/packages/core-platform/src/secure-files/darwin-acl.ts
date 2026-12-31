import { spawn } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { fail, type PermissionResult } from './shared';

export type DarwinAclProbe = (
  handle: FileHandle,
  clear: boolean,
) => Promise<string>;

interface DirectoryAclEntry {
  readonly handle: FileHandle;
  readonly observed: BigIntStats;
}

const MAX_DIRECTORY_BATCH_SIZE = 32;

// Fixed JXA calls public SDK functions on inherited fds starting at 3; no pathname reaches it.
// fstatx supplies identity and ACL together. The mode-valid bit rejects incomplete reads.
const SCRIPT = String.raw`
ObjC.import('Foundation');
const bind = (name, ret, args) => ObjC.bindFunction(name, [ret, args]);
bind('malloc', 'void *', ['unsigned long']);
bind('free', 'void', ['void *']);
bind('filesec_init', 'void *', []);
bind('filesec_free', 'void', ['void *']);
bind('filesec_set_property', 'int', ['void *', 'int', 'unsigned long']);
bind('filesec_query_property', 'int', ['void *', 'int', 'void *']);
bind('filesec_get_property', 'int', ['void *', 'int', 'void *']);
// x86_64 exports the legacy 32-bit-inode fstatx_np; fstatx64_np has the 64-bit layout and is absent on arm64.
let fstatx = 'fstatx64_np';
try { bind(fstatx, 'int', ['int', 'void *', 'void *']); } catch (e) { fstatx = 'fstatx_np'; bind(fstatx, 'int', ['int', 'void *', 'void *']); }
bind('fchmodx_np', 'int', ['int', 'void *']);
bind('acl_valid', 'int', ['void *']);
bind('acl_get_entry', 'int', ['void *', 'int', 'void *']);
bind('acl_free', 'int', ['void *']);
const FD = 3, MODE = 4, ACL = 5, REMOVE_ACL = 1;
const ACL_FIRST_ENTRY = 0, ACL_LAST_ENTRY = -2, ACL_EXTENDED_DENY = 2;
const must = (ok, what) => { if (!ok) throw new Error(what); };
const pointer = (p, what) => { must(!Ref.equals(p, null), what); return p; };
const has = (fsec, property) => {
  const valid = Ref('int');
  must($.filesec_query_property(fsec, property, valid) === 0, 'query');
  return valid[0] !== 0;
};
function clear() {
  const fsec = pointer($.filesec_init(), 'filesec_init');
  try {
    must($.filesec_set_property(fsec, ACL, REMOVE_ACL) === 0, 'set');
    must($.fchmodx_np(FD, fsec) === 0, 'fchmodx_np');
  } finally { $.filesec_free(fsec); }
}
let denyTagBound = false;
function countDenyEntries(handle) {
  if (!denyTagBound) {
    bind('acl_get_tag_type', 'int', ['void *', 'void *']);
    denyTagBound = true;
  }
  const entry = Ref('void *'), last = Ref('void *'), tag = Ref('int');
  must($.acl_get_entry(handle, ACL_FIRST_ENTRY, entry) === 0, 'first ACL entry');
  must($.acl_get_entry(handle, ACL_LAST_ENTRY, last) === 0, 'last ACL entry');
  for (let index = 0; index < 1024; index++) {
    must($.acl_get_entry(handle, index, entry) === 0, 'ACL entry');
    must($.acl_get_tag_type(entry[0], tag) === 0, 'ACL tag');
    must(tag[0] === ACL_EXTENDED_DENY, 'ACL is not deny-only');
    if (Ref.equals(entry[0], last[0])) return index + 1;
  }
  throw new Error('ACL traversal did not reach the last entry');
}
function inspect(directory, fd = FD) {
  const fsec = pointer($.filesec_init(), 'filesec_init');
  const sb = pointer($.malloc(256), 'malloc');
  try {
    must($[fstatx](fd, sb, fsec) === 0, 'fstatx_np');
    must(has(fsec, MODE), 'stat receipt incomplete');
    let entries = null;
    if (has(fsec, ACL)) {
      const acl = Ref('void *');
      must($.filesec_get_property(fsec, ACL, acl) === 0, 'acl');
      const handle = pointer(acl[0], 'acl');
      try {
        must($.acl_valid(handle) === 0, 'acl_valid');
        if (directory) {
          entries = countDenyEntries(handle);
        } else {
          const entry = Ref('void *');
          for (entries = 0; entries < 1024; entries++) {
            if ($.acl_get_entry(handle, entries === 0 ? 0 : -1, entry) !== 0) break;
          }
        }
      } finally { $.acl_free(handle); }
    }
    const st = $.NSData.dataWithBytesLength(sb, 24).base64EncodedStringWithOptions(0).js;
    return { st, entries, denyOnly: directory && entries !== null };
  } finally { $.free(sb); $.filesec_free(fsec); }
}
function run(argv) {
  if (argv[0] === 'directory-batch') {
    const count = Number(argv[1]);
    must(argv.length === 2 && String(count) === argv[1] && Number.isInteger(count) && count >= 1 && count <= ${MAX_DIRECTORY_BATCH_SIZE}, 'usage');
    return JSON.stringify(Array.from({ length: count }, (_, index) => {
      const fd = FD + index;
      return { fd, ...inspect(true, fd) };
    }));
  }
  must(argv.length === 0 || (argv.length === 1 && ['clear', 'directory'].includes(argv[0])), 'usage');
  if (argv[0] === 'clear') clear();
  return JSON.stringify(inspect(argv[0] === 'directory'));
}
`;

const runDarwinAclScript = (
  args: readonly string[],
  descriptors: readonly number[],
  maximumOutput: number,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', SCRIPT, ...args],
      {
        stdio: ['ignore', 'pipe', 'pipe', ...descriptors],
        env: { LC_ALL: 'C' },
        timeout: 15000,
        killSignal: 'SIGKILL',
      },
    );
    let output = '';
    let outputBytes = 0;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (outputBytes > maximumOutput) return;
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > maximumOutput) child.kill('SIGKILL');
      else output += chunk;
    });
    child.stderr?.resume();
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0 && outputBytes <= maximumOutput) resolve(output.trim());
      else
        reject(
          Object.assign(new Error('ACL probe failed'), {
            code: 'ACL_PROBE_FAILED',
          }),
        );
    });
  });

const runDarwinAclProbe = (
  handle: FileHandle,
  mode: 'inspect' | 'clear' | 'directory',
): Promise<string> =>
  runDarwinAclScript(mode === 'inspect' ? [] : [mode], [handle.fd], 4096);

export const probeDarwinAcl: DarwinAclProbe = (handle, clear) =>
  runDarwinAclProbe(handle, clear ? 'clear' : 'inspect');

export function checkDarwinAcl(
  text: string,
  opened: BigIntStats,
  directory = false,
): PermissionResult | null {
  let receipt: unknown;
  try {
    receipt = JSON.parse(text);
  } catch {
    return fail('unverifiable', 'malformed ACL receipt', 'unverifiable');
  }
  if (
    typeof receipt !== 'object' ||
    receipt === null ||
    !('st' in receipt) ||
    typeof receipt.st !== 'string' ||
    !('entries' in receipt) ||
    !(
      receipt.entries === null ||
      (typeof receipt.entries === 'number' &&
        Number.isInteger(receipt.entries) &&
        receipt.entries >= 0 &&
        receipt.entries <= 1024)
    )
  ) {
    return fail('unverifiable', 'malformed ACL receipt', 'unverifiable');
  }
  const stat = Buffer.from(receipt.st, 'base64');
  if (
    stat.length !== 24 ||
    stat.toString('base64') !== receipt.st ||
    BigInt.asUintN(64, BigInt(stat.readInt32LE(0))) !== opened.dev ||
    stat.readBigUInt64LE(8) !== opened.ino
  ) {
    return fail(
      'unverifiable',
      'ACL receipt identity mismatch',
      'unverifiable',
    );
  }
  if (directory && receipt.entries !== null) {
    return receipt.entries > 0 &&
      'denyOnly' in receipt &&
      receipt.denyOnly === true
      ? null
      : fail('unverifiable', 'deny-only ACL not verified', 'unverifiable');
  }
  return receipt.entries !== null && receipt.entries > 0
    ? fail('insecure', 'extended ACL is present', 'extended_acl')
    : null;
}

export async function verifyDarwinDirectoryAcl(
  handle: FileHandle,
  observed: BigIntStats,
): Promise<boolean> {
  return (
    observed.isDirectory() &&
    checkDarwinAcl(
      await runDarwinAclProbe(handle, 'directory'),
      observed,
      true,
    ) === null
  );
}

function maximumDirectoryBatchOutput(count: number): number {
  const largest = Array.from({ length: count }, (_, index) => ({
    fd: index + 3,
    st: 'A'.repeat(32),
    entries: null,
    denyOnly: false,
  }));
  return Buffer.byteLength(JSON.stringify(largest)) + 1;
}

function matchesDirectoryReceipt(
  receipt: unknown,
  fd: number,
  observed: BigIntStats,
): boolean {
  return (
    typeof receipt === 'object' &&
    receipt !== null &&
    Object.keys(receipt).length === 4 &&
    'fd' in receipt &&
    receipt.fd === fd &&
    'entries' in receipt &&
    'denyOnly' in receipt &&
    receipt.denyOnly === (receipt.entries !== null) &&
    checkDarwinAcl(JSON.stringify(receipt), observed, true) === null
  );
}

export async function verifyDarwinDirectoryAcls(
  entries: readonly DirectoryAclEntry[],
): Promise<boolean> {
  if (
    entries.length === 0 ||
    !entries.every(({ observed }) => observed.isDirectory())
  ) {
    return false;
  }
  try {
    for (
      let start = 0;
      start < entries.length;
      start += MAX_DIRECTORY_BATCH_SIZE
    ) {
      const batch = entries.slice(start, start + MAX_DIRECTORY_BATCH_SIZE);
      const output = await runDarwinAclScript(
        ['directory-batch', String(batch.length)],
        batch.map(({ handle }) => handle.fd),
        maximumDirectoryBatchOutput(batch.length),
      );
      const receipts: unknown = JSON.parse(output);
      if (
        !Array.isArray(receipts) ||
        receipts.length !== batch.length ||
        JSON.stringify(receipts) !== output ||
        !batch.every(({ observed }, index) =>
          matchesDirectoryReceipt(receipts[index], index + 3, observed),
        )
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
