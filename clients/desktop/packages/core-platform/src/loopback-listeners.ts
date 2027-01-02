import { execFile } from 'node:child_process';
import {
  access,
  readFile,
  readdir,
  readlink,
  realpath,
} from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { DialedConnection } from '@canopy/core-runtime/node/loopback-tunnel';
import { hostPlatformOperatingSystem } from './platform-services';

export function listeningInodes(table: string, port: number): Set<string> {
  const inodes = new Set<string>();
  for (const line of table.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    const local = fields[1]?.split(':');
    if (
      fields[3] === '0A' &&
      local &&
      Number.parseInt(local[1] ?? '', 16) === port
    ) {
      if (fields[9]) inodes.add(fields[9]);
    }
  }
  return inodes;
}

function ipv6Groups(address: string): number[] | null {
  let text = address;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) text = `${text.slice(0, v4.index)}0:0`;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string | undefined): number[] =>
    part ? part.split(':').map((group) => Number.parseInt(group, 16)) : [];
  const head = parse(halves[0]);
  const tail = parse(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...new Array<number>(fill).fill(0), ...tail];
  if (v4) {
    const bytes = v4.slice(1).map(Number);
    groups[6] = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
    groups[7] = ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
  }
  return groups.length === 8 &&
    groups.every(
      (group) => Number.isInteger(group) && group >= 0 && group <= 0xffff,
    )
    ? groups
    : null;
}

function procWords(bytes: readonly number[]): string {
  let text = '';
  for (let word = 0; word < bytes.length; word += 4)
    for (let index = 3; index >= 0; index -= 1)
      text += (bytes[word + index] ?? 0).toString(16).padStart(2, '0');
  return text.toUpperCase();
}

export function procAddresses(address: string): Set<string> {
  const found = new Set<string>();
  if (isIPv4(address)) {
    const bytes = address.split('.').map(Number);
    found.add(procWords(bytes));
    found.add(
      procWords([...new Array<number>(10).fill(0), 0xff, 0xff, ...bytes]),
    );
    return found;
  }
  const groups = ipv6Groups(address);
  if (groups === null) return found;
  found.add(procWords(groups.flatMap((group) => [group >> 8, group & 0xff])));
  return found;
}

function procRow(line: string): {
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  remotePort: number;
  state: string;
  inode: string;
} | null {
  const fields = line.trim().split(/\s+/);
  const local = fields[1]?.split(':');
  const remote = fields[2]?.split(':');
  const state = fields[3];
  const inode = fields[9];
  if (!local?.[0] || !remote?.[0] || !state || !inode) return null;
  return {
    localAddress: local[0].toUpperCase(),
    localPort: Number.parseInt(local[1] ?? '', 16),
    remoteAddress: remote[0].toUpperCase(),
    remotePort: Number.parseInt(remote[1] ?? '', 16),
    state,
    inode,
  };
}

function isAcceptingRow(
  row: NonNullable<ReturnType<typeof procRow>>,
  connection: DialedConnection,
): boolean {
  return (
    row.localPort === connection.port &&
    row.remotePort === connection.peerPort &&
    procAddresses(connection.address).has(row.localAddress) &&
    procAddresses(connection.peerAddress).has(row.remoteAddress)
  );
}

export function acceptedInodes(
  table: string,
  connection: DialedConnection,
): Set<string> {
  const inodes = new Set<string>();
  for (const line of table.split('\n').slice(1)) {
    const row = procRow(line);
    if (row && isAcceptingRow(row, connection)) inodes.add(row.inode);
  }
  return inodes;
}

export function queuedListenerInodes(
  table: string,
  connection: DialedConnection,
): Set<string> {
  const rows = table
    .split('\n')
    .slice(1)
    .map(procRow)
    .filter((row) => row !== null);
  const addresses = new Set<string>();
  for (const row of rows) {
    if (
      row.inode === '0' &&
      (row.state === '01' || row.state === '03') &&
      isAcceptingRow(row, connection)
    )
      addresses.add(row.localAddress);
  }
  const inodes = new Set<string>();
  if (addresses.size === 0) return inodes;
  for (const row of rows) {
    if (
      row.state === '0A' &&
      row.localPort === connection.port &&
      (addresses.has(row.localAddress) || /^0+$/.test(row.localAddress))
    )
      inodes.add(row.inode);
  }
  return inodes;
}

export function netstatListenerPids(output: string, port: number): Set<number> {
  const pids = new Set<number>();
  for (const line of output.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (
      fields[0] === 'TCP' &&
      fields[1]?.endsWith(`:${String(port)}`) === true &&
      (fields[2] === '0.0.0.0:0' || fields[2] === '[::]:0')
    ) {
      const pid = Number.parseInt(fields[fields.length - 1] ?? '', 10);
      if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
    }
  }
  return pids;
}

function endpointTexts(address: string, port: number): Set<string> {
  const suffix = `:${String(port)}`;
  return isIPv4(address)
    ? new Set([`${address}${suffix}`, `[::ffff:${address}]${suffix}`])
    : new Set([`[${address}]${suffix}`]);
}

export function netstatConnectionPids(
  output: string,
  connection: DialedConnection,
): Set<number> {
  const local = endpointTexts(connection.address, connection.port);
  const remote = endpointTexts(connection.peerAddress, connection.peerPort);
  const pids = new Set<number>();
  for (const line of output.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (
      fields[0] === 'TCP' &&
      local.has(fields[1] ?? '') &&
      remote.has(fields[2] ?? '')
    ) {
      const pid = Number.parseInt(fields[fields.length - 1] ?? '', 10);
      if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
    }
  }
  return pids;
}

export function lsofConnectionPids(
  output: string,
  connection: DialedConnection,
): Set<number> {
  const local = endpointTexts(connection.address, connection.port);
  const remote = endpointTexts(connection.peerAddress, connection.peerPort);
  const pids = new Set<number>();
  let pid = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number.parseInt(line.slice(1), 10);
      continue;
    }
    if (!line.startsWith('n')) continue;
    const [localText, remoteText] = line.slice(1).split('->');
    if (
      local.has(localText ?? '') &&
      remote.has(remoteText ?? '') &&
      Number.isSafeInteger(pid) &&
      pid > 0
    )
      pids.add(pid);
  }
  return pids;
}

export function lsofPids(output: string): Set<number> {
  const pids = new Set<number>();
  for (const line of output.split('\n')) {
    if (!line.startsWith('p')) continue;
    const pid = Number.parseInt(line.slice(1), 10);
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
  }
  return pids;
}

export type CommandResult =
  | { ok: true; stdout: string }
  | { ok: false; exitCode: number | null; stdout: string };

function run(
  file: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<CommandResult> {
  const env: NodeJS.ProcessEnv = { LC_ALL: 'C' };
  if (process.env.SystemRoot !== undefined)
    env.SystemRoot = process.env.SystemRoot;
  return new Promise((resolve) => {
    let result: CommandResult | null = null;
    let closed = false;
    const settle = (): void => {
      if (result !== null && closed) resolve(result);
    };
    execFile(
      file,
      args,
      {
        env,
        timeout: 5_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        signal,
      },
      (error, stdout) => {
        result = error
          ? {
              ok: false,
              exitCode: typeof error.code === 'number' ? error.code : null,
              stdout,
            }
          : { ok: true, stdout };
        settle();
      },
    ).once('close', () => {
      closed = true;
      settle();
    });
  });
}

export { run as runSystemTool };

const LSOF = '/usr/sbin/lsof';

function netstatPath(): string {
  return join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'netstat.exe',
  );
}

async function socketInodesOf(pid: number): Promise<Set<string> | null> {
  const fdDir = `/proc/${String(pid)}/fd`;
  let fds: string[];
  try {
    fds = await readdir(fdDir);
  } catch {
    return null;
  }
  const links = await Promise.all(
    fds.map((fd) => readlink(join(fdDir, fd)).catch(() => '')),
  );
  const inodes = new Set<string>();
  for (const link of links) {
    const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
    if (inode !== undefined) inodes.add(inode);
  }
  return inodes;
}

const PROC_SCAN_BATCH = 32;

const CONNECTION_LOOKUP_TRIES = 4;

async function linuxHolders(
  port: number,
  preferred: ReadonlySet<number>,
  connection?: DialedConnection,
  signal?: AbortSignal,
): Promise<Set<number> | null> {
  const read = await Promise.all(
    ['/proc/net/tcp', '/proc/net/tcp6'].map((file) =>
      readFile(file, 'utf8').then(
        (table): string | null => table,
        (error: unknown): string | null | undefined =>
          isMissingFileError(error) ? null : undefined,
      ),
    ),
  );
  if (read.some((table) => table === undefined)) return null;
  const tables = read.filter((table) => typeof table === 'string');
  if (tables.length === 0) return null;
  const collect = (select: (table: string) => Set<string>): Set<string> => {
    const found = new Set<string>();
    for (const table of tables) select(table).forEach((i) => found.add(i));
    return found;
  };
  let inodes: Set<string>;
  let tries = 1;
  if (connection === undefined) {
    inodes = collect((table) => listeningInodes(table, port));
  } else {
    const accepted = collect((table) => acceptedInodes(table, connection));
    accepted.delete('0');
    if (accepted.size > 1) return new Set();
    if (accepted.size > 0) tries = CONNECTION_LOOKUP_TRIES;
    inodes =
      accepted.size > 0
        ? accepted
        : collect((table) => queuedListenerInodes(table, connection));
  }
  if (inodes.size === 0) return new Set();
  for (let attempt = 1; ; attempt += 1) {
    const holders = await procHolders(inodes, preferred, signal);
    if (holders === null || holders.size > 0 || attempt >= tries)
      return holders;
  }
}

async function procHolders(
  inodes: ReadonlySet<string>,
  preferred: ReadonlySet<number>,
  signal?: AbortSignal,
): Promise<Set<number> | null> {
  const holds = async (pid: number): Promise<boolean> => {
    const held = await socketInodesOf(pid);
    return held !== null && Array.from(inodes).some((inode) => held.has(inode));
  };
  const found = new Set<number>();
  for (const pid of preferred) {
    if (signal?.aborted === true) return null;
    if (await holds(pid)) found.add(pid);
  }
  if (found.size > 0) return found;
  let entries: string[];
  try {
    entries = await readdir('/proc');
  } catch {
    return null;
  }
  const others = entries
    .filter((entry) => /^\d+$/.test(entry))
    .map((entry) => Number.parseInt(entry, 10))
    .filter((pid) => !preferred.has(pid));
  for (let start = 0; start < others.length; start += PROC_SCAN_BATCH) {
    if (signal?.aborted === true) return null;
    const batch = others.slice(start, start + PROC_SCAN_BATCH);
    const held = await Promise.all(batch.map(holds));
    const holder = batch.find((_, index) => held[index]);
    if (holder !== undefined) return new Set([holder]);
  }
  return signal?.aborted === true ? null : found;
}

export async function listenerHolders(
  port: number,
  preferred: ReadonlySet<number> = new Set(),
): Promise<Set<number> | null> {
  const os = hostPlatformOperatingSystem();
  if (os === 'linux') return linuxHolders(port, preferred);
  if (os === 'darwin') {
    const result = await run(LSOF, [
      '-nP',
      `-iTCP:${String(port)}`,
      '-sTCP:LISTEN',
      '-Fp',
    ]);
    if (result.ok) return lsofPids(result.stdout);
    return result.exitCode === 1 ? new Set() : null;
  }
  if (os === 'win32') {
    const result = await run(netstatPath(), ['-ano']);
    return result.ok ? netstatListenerPids(result.stdout, port) : null;
  }
  return null;
}

export async function connectionHolders(
  connection: DialedConnection,
  preferred: ReadonlySet<number> = new Set(),
  signal?: AbortSignal,
): Promise<Set<number> | null> {
  const os = hostPlatformOperatingSystem();
  if (os === 'linux')
    return linuxHolders(connection.port, preferred, connection, signal);
  const once = async (): Promise<Set<number> | null> => {
    if (os === 'darwin') {
      const result = await run(
        LSOF,
        [
          '-nP',
          `-iTCP:${String(connection.peerPort)}`,
          '-sTCP:ESTABLISHED,FIN_WAIT_1,FIN_WAIT_2,CLOSE_WAIT',
          '-Fpn',
        ],
        signal,
      );
      if (result.ok || result.exitCode === 1)
        return lsofConnectionPids(result.stdout, connection);
      return null;
    }
    if (os === 'win32') {
      const result = await run(netstatPath(), ['-ano'], signal);
      return result.ok
        ? netstatConnectionPids(result.stdout, connection)
        : null;
    }
    return null;
  };
  for (let tries = 0; tries < CONNECTION_LOOKUP_TRIES; tries += 1) {
    const holders = await once();
    if (signal?.aborted === true) return null;
    if (holders === null || holders.size > 0) return holders;
  }
  return new Set();
}

export async function pidOwnsLoopbackListener(
  pid: number,
  port: number,
): Promise<boolean> {
  return (await listenerHolders(port, new Set([pid])))?.has(pid) ?? false;
}

let lookupAvailability: Promise<boolean> | null = null;

function isMissingFileError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return false;
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

export function loopbackOwnerLookupAvailable(): Promise<boolean> {
  lookupAvailability ??= (async (): Promise<boolean> => {
    const os = hostPlatformOperatingSystem();
    const probe =
      os === 'linux'
        ? '/proc/net/tcp'
        : os === 'darwin'
          ? LSOF
          : os === 'win32'
            ? netstatPath()
            : null;
    if (probe === null) return false;
    return access(probe).then(
      () => true,
      (error: unknown) => !isMissingFileError(error),
    );
  })();
  return lookupAvailability;
}

const MAX_ANCESTORS = 8;

export interface ProcessFacts {
  parentPid(pid: number): Promise<number | null>;
  cwd(pid: number): Promise<string | null>;
}

const linuxProcesses: ProcessFacts = {
  parentPid: async (pid) => {
    const stat = await readFile(`/proc/${String(pid)}/stat`, 'utf8').catch(
      () => null,
    );
    const after = stat?.slice(stat.lastIndexOf(')') + 2).split(' ');
    const parent = Number(after?.[1]);
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  },
  cwd: (pid) => readlink(`/proc/${String(pid)}/cwd`).catch(() => null),
};

const macProcesses: ProcessFacts = {
  parentPid: async (pid) => {
    const result = await run('/bin/ps', ['-o', 'ppid=', '-p', String(pid)]);
    const parent = result.ok ? Number(result.stdout.trim()) : NaN;
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  },
  cwd: async (pid) => {
    const result = await run('/usr/sbin/lsof', [
      '-a',
      '-p',
      String(pid),
      '-d',
      'cwd',
      '-Fn',
    ]);
    if (!result.ok) return null;
    const line = result.stdout
      .split('\n')
      .find((entry) => entry.startsWith('n'));
    return line === undefined ? null : line.slice(1);
  },
};

const PROCESS_FACTS_TTL_MS = 10_000;

export function cachedProcessFacts(
  facts: ProcessFacts,
  now: () => number = Date.now,
): ProcessFacts {
  const remembered = <T>(
    read: (pid: number) => Promise<T>,
  ): ((pid: number) => Promise<T>) => {
    const cache = new Map<number, { at: number; value: Promise<T> }>();
    return (pid) => {
      const at = now();
      if (cache.size > 512)
        for (const [entry, hit] of cache)
          if (at - hit.at >= PROCESS_FACTS_TTL_MS) cache.delete(entry);
      const hit = cache.get(pid);
      if (hit && at - hit.at < PROCESS_FACTS_TTL_MS) return hit.value;
      const value = read(pid);
      cache.set(pid, { at, value });
      return value;
    };
  };
  return {
    parentPid: remembered((pid) => facts.parentPid(pid)),
    cwd: remembered((pid) => facts.cwd(pid)),
  };
}

export function platformProcesses(): ProcessFacts | null {
  const os = hostPlatformOperatingSystem();
  if (os === 'linux') return linuxProcesses;
  if (os === 'darwin') return macProcesses;
  return null;
}

export function platformProcessFacts(): ProcessFacts | null {
  const found = platformProcesses();
  return found === null ? null : cachedProcessFacts(found);
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export async function listenerBelongsToEntry(
  connection: DialedConnection,
  roots: readonly string[],
  options: {
    readonly processes: ProcessFacts | null;
    readonly holders?: typeof connectionHolders;
    readonly appPids?: ReadonlySet<number>;
    readonly signal?: AbortSignal;
  },
): Promise<boolean> {
  const { processes } = options;
  if (processes === null || roots.length === 0) return false;
  const holders = await (options.holders ?? connectionHolders)(
    connection,
    new Set(),
    options.signal,
  );
  if (holders === null || holders.size === 0) return false;
  const appPids = options.appPids ?? new Set([process.pid]);
  for (const holder of holders) {
    let pid: number | null = holder;
    for (let depth = 0; pid !== null && depth <= MAX_ANCESTORS; depth += 1) {
      if (options.signal?.aborted === true) return false;
      if (appPids.has(pid) || pid <= 1) break;
      const cwd = await processes.cwd(pid);
      const real = cwd === null ? null : await realpath(cwd).catch(() => null);
      if (real !== null && roots.some((root) => inside(root, real)))
        return true;
      pid = await processes.parentPid(pid);
    }
  }
  return false;
}
