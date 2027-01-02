import { readW5RootEvidence } from '@canopy/core-runtime/node/w5/service-history';
import { isDaemonPreferencesWriter } from '@canopy/core-runtime/node/preferences/daemon-writer-row';
import { isDaemonAnnotationsWriter } from '@canopy/core-runtime/node/annotations/daemon-writer-row';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  assertChatStorageWriteAllowed,
  isAgentDaemonHostingRequired,
} from '@canopy/core-runtime/node/agent/hosting';
import { randomUUID } from 'node:crypto';
import type { PlatformProcessInspection } from '@canopy/core-runtime';
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import {
  constants,
  lstatSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { hostOperatingSystem } from './host-platform';
import { ensureW5PrivateRuntimeDirectory } from './w5-process-file-lock';
import { flushDirectory } from './directory-flush';
import { renameWithRetry } from './rename-with-retry';
import { hostPlatformOperatingSystem } from './platform-services';
import { createSupervisionServices } from './supervision';

export interface W5RootPresence {
  isHeld(): boolean;
  clearStalePeers(): Promise<void>;
  close(): void;
}

export const W5_PRESENCE_DAEMON_PREFERENCES_OWNER = 'daemon';

export const W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER = 'daemon';

export const W5_PRESENCE_DAEMON_CHATS_OWNER = 'daemon';

function isChatsFlipBuild(): boolean {
  const rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP;
  if (!isAgentDaemonHostingRequired(rows)) return false;
  try {
    assertChatStorageWriteAllowed('electron_main', rows);
    return false;
  } catch {
    return true;
  }
}

export class W5RootPresenceBusyError extends Error {
  constructor(
    readonly busyCause: unknown,
    readonly errcode: 5 | 6,
  ) {
    super('W5 root presence admission is busy.');
    this.name = 'W5RootPresenceBusyError';
  }
}

async function inspectSelf(): Promise<PlatformProcessInspection> {
  return createSupervisionServices(
    hostPlatformOperatingSystem(),
  ).inspectProcess({
    pid: process.pid,
  });
}

async function beginPresence(
  db: DatabaseSync,
  kind: 'host' | 'maintenance',
): Promise<boolean> {
  const deadline = performance.now() + 2_000;
  let needsDirectoryFlush = false;
  for (;;) {
    try {
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete')
        throw new Error('Unsafe W5 root presence journal.');
      if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
        needsDirectoryFlush = true;
        db.exec('BEGIN EXCLUSIVE');
        if (
          db.prepare('PRAGMA user_version').get()?.user_version === 0 &&
          !db.prepare('SELECT name FROM sqlite_master LIMIT 1').get()
        )
          db.exec(
            'CREATE TABLE presence (id INTEGER PRIMARY KEY CHECK (id = 1)) STRICT; INSERT INTO presence VALUES (1); PRAGMA user_version = 1; COMMIT',
          );
        else db.exec('ROLLBACK');
      }
      if (db.prepare('PRAGMA user_version').get()?.user_version !== 1)
        throw new Error('Unsupported W5 root presence version.');
      db.exec(kind === 'maintenance' ? 'BEGIN EXCLUSIVE' : 'BEGIN');
      if (db.prepare('SELECT id FROM presence').get()?.id !== 1)
        throw new Error('Invalid W5 root presence record.');
      return needsDirectoryFlush;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      const errcode: unknown =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'errcode')
          : undefined;
      const remaining = deadline - performance.now();
      if (kind !== 'host' || (errcode !== 5 && errcode !== 6)) throw error;
      if (remaining <= 0) throw new W5RootPresenceBusyError(error, errcode);
      await delay(Math.min(25, remaining));
    }
  }
}

const MAX_PEER_BYTES = 64n * 1024n;
const PEER_REREAD_MS = 25;

async function writePeerRecord(
  directory: string,
  path: string,
  record: object,
): Promise<void> {
  const temporary = join(directory, `.peer-${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(record));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(
      temporary,
      path,
      hostOperatingSystem() === 'win32' ? undefined : { retryDelaysMs: [] },
    );
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function readPeerRecord(path: string): Promise<unknown> {
  try {
    return await readW5RootEvidence(path);
  } catch {
    await delay(PEER_REREAD_MS);
    return readW5RootEvidence(path);
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.isFile() &&
    b.isFile() &&
    a.ino !== 0n &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function knownPeer(
  value: unknown,
):
  | { readonly pid: number; readonly hostKind: string; readonly record: object }
  | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const pid: unknown = Reflect.get(value, 'pid');
  const hostKind: unknown = Reflect.get(value, 'hostKind');
  return Reflect.get(value, 'version') === 1 &&
    typeof pid === 'number' &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    typeof hostKind === 'string' &&
    hostKind.length > 0 &&
    hostKind.length <= 64
    ? { pid, hostKind, record: value }
    : undefined;
}

function staleOnceAlone(text: string): boolean {
  try {
    return knownPeer(JSON.parse(text)) !== undefined;
  } catch {
    return true;
  }
}

async function removeStalePeer(path: string): Promise<void> {
  const found = await lstat(path, { bigint: true });
  if (
    !found.isFile() ||
    found.size > MAX_PEER_BYTES ||
    (hostOperatingSystem() !== 'win32' &&
      found.uid !== BigInt(process.getuid?.() ?? -1))
  )
    return;
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  let text: string;
  try {
    if (!sameFile(await handle.stat({ bigint: true }), found)) return;
    text = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
  if (
    staleOnceAlone(text) &&
    sameFile(await lstat(path, { bigint: true }), found)
  )
    await unlink(path);
}

async function clearStalePeerFiles(
  db: DatabaseSync,
  peers: string,
  own?: string,
): Promise<boolean> {
  const paths = (await readdir(peers).catch((): string[] => []))
    .map((name) => join(peers, name))
    .filter((path) => path !== own);
  if (paths.length === 0) return false;
  if (db.isTransaction) db.exec('ROLLBACK');
  let initialized: boolean;
  try {
    initialized = await beginPresence(db, 'maintenance');
  } catch {
    return false;
  }
  try {
    for (const path of paths)
      await removeStalePeer(path).catch(() => undefined);
  } finally {
    db.exec('ROLLBACK');
  }
  return initialized;
}

export async function acquireW5RootPresence(
  dataRoot: string,
  kind: 'host' | 'maintenance',
  hostKind = 'host',
  inspect: () => Promise<PlatformProcessInspection> = inspectSelf,
): Promise<W5RootPresence> {
  const root = await realpath(resolve(dataRoot));
  const directory = join(root, 'w5-presence');
  await ensureW5PrivateRuntimeDirectory(directory);
  const path = join(directory, 'w5-root-presence.sqlite');
  try {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (
      typeof error !== 'object' ||
      error === null ||
      Reflect.get(error, 'code') !== 'EEXIST'
    )
      throw error;
  }
  const stat = await lstat(path);
  const posix = hostOperatingSystem() !== 'win32';
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (posix && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
  )
    throw new Error('Unsafe W5 root presence file.');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const peers = join(directory, 'peers');
    let initialized = false;
    if (kind === 'host') {
      await ensureW5PrivateRuntimeDirectory(peers);
      initialized = await clearStalePeerFiles(db, peers);
    }
    if ((await beginPresence(db, kind)) || initialized)
      await flushDirectory(directory);
    const identity = await lstat(path);
    if (identity.dev !== stat.dev || identity.ino !== stat.ino)
      throw new Error('W5 root presence file replaced during admission.');
    let peerPath: string | undefined;
    if (kind === 'host') {
      const self = await inspect();
      const startIdentity =
        self.state === 'running' ? self.startIdentity : null;
      peerPath = join(peers, `${randomUUID()}.json`);
      await writePeerRecord(directory, peerPath, {
        version: 1,
        pid: process.pid,
        startIdentity,
        hostKind,
        ...(isDaemonPreferencesWriter() && {
          preferencesOwner: W5_PRESENCE_DAEMON_PREFERENCES_OWNER,
        }),
        ...(isDaemonAnnotationsWriter(
          STORAGE_OWNERSHIP,
          hostPlatformOperatingSystem(),
        ) && {
          annotationsOwner: W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER,
          botAnnotationsOwner: W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER,
        }),
        ...(isChatsFlipBuild() && {
          chatsOwner: W5_PRESENCE_DAEMON_CHATS_OWNER,
        }),
      });
    }
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      process.off('exit', close);
      try {
        if (peerPath) unlinkSync(peerPath);
      } catch {}
      db.close();
    };
    if (kind === 'host') process.once('exit', close);
    const isHeld = (): boolean => {
      if (closed || !db.isTransaction) return false;
      try {
        const current = lstatSync(path);
        return (
          realpathSync(root) === root &&
          realpathSync(directory) === directory &&
          current.isFile() &&
          current.nlink === 1 &&
          current.dev === identity.dev &&
          current.ino === identity.ino
        );
      } catch {
        return false;
      }
    };
    return {
      close,
      isHeld,
      clearStalePeers: async (): Promise<void> => {
        if (closed || kind !== 'host') return;
        try {
          if (isHeld()) await clearStalePeerFiles(db, peers, peerPath);
        } finally {
          if (!db.isTransaction) await beginPresence(db, 'host');
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function listW5RootPresencePeers(options: {
  dataRoot: string;
  inspect: (pid: number) => Promise<PlatformProcessInspection>;
}): Promise<readonly string[]> {
  return (await listW5RootPresencePeerRecords(options)).map(
    ({ hostKind }) => hostKind,
  );
}

export interface W5RootPresencePeerRecord {
  readonly hostKind: string;
  readonly daemonPreferencesOwner: boolean;
  readonly daemonAnnotationsOwner: boolean;
  readonly daemonBotAnnotationsOwner: boolean;
  readonly daemonChatsOwner: boolean;
}

const UNKNOWN_PEER: W5RootPresencePeerRecord = {
  hostKind: 'unknown',
  daemonPreferencesOwner: false,
  daemonAnnotationsOwner: false,
  daemonBotAnnotationsOwner: false,
  daemonChatsOwner: false,
};

export async function listW5RootPresencePeerRecords(options: {
  dataRoot: string;
  requireDirectory?: boolean;
  inspect: (pid: number) => Promise<PlatformProcessInspection>;
}): Promise<readonly W5RootPresencePeerRecord[]> {
  let directory: string;
  let names: string[];
  try {
    const root = await realpath(resolve(options.dataRoot));
    directory = join(root, 'w5-presence', 'peers');
    const stat = await lstat(directory);
    if (
      !stat.isDirectory() ||
      (await realpath(directory)) !== directory ||
      (hostOperatingSystem() !== 'win32' &&
        (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
    )
      return [UNKNOWN_PEER];
    names = await readdir(directory);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      Reflect.get(error, 'code') === 'ENOENT' &&
      !options.requireDirectory
    )
      return [];
    return [UNKNOWN_PEER];
  }
  const peers: W5RootPresencePeerRecord[] = [];
  for (const name of names) {
    try {
      const path = join(directory, name);
      const value = await readPeerRecord(path);
      if (value === undefined) continue;
      const peer = knownPeer(value);
      if (!peer) {
        peers.push(UNKNOWN_PEER);
        continue;
      }
      const { pid, hostKind, record } = peer;
      if (pid === process.pid) continue;
      const observed = await options.inspect(pid);
      const startIdentity: unknown = Reflect.get(record, 'startIdentity');
      const daemonChatsOwner =
        Reflect.get(record, 'chatsOwner') === W5_PRESENCE_DAEMON_CHATS_OWNER;
      const identified =
        typeof startIdentity === 'string' && startIdentity.length > 0;
      if (
        observed.state === 'absent' ||
        (observed.state === 'running' &&
          identified &&
          observed.startIdentity.length > 0 &&
          observed.startIdentity !== startIdentity)
      ) {
        await unlink(path);
        continue;
      }
      if (
        observed.state !== 'running' ||
        !identified ||
        !observed.startIdentity.length
      )
        peers.push({ ...UNKNOWN_PEER, daemonChatsOwner });
      else
        peers.push({
          hostKind,
          daemonPreferencesOwner:
            Reflect.get(record, 'preferencesOwner') ===
            W5_PRESENCE_DAEMON_PREFERENCES_OWNER,
          daemonAnnotationsOwner:
            Reflect.get(record, 'annotationsOwner') ===
            W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER,
          daemonBotAnnotationsOwner:
            Reflect.get(record, 'botAnnotationsOwner') ===
            W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER,
          daemonChatsOwner,
        });
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        Reflect.get(error, 'code') !== 'ENOENT'
      )
        peers.push(UNKNOWN_PEER);
    }
  }
  return peers;
}
