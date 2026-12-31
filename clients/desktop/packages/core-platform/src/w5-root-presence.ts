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
import { lstat, realpath, readdir, unlink, writeFile } from 'node:fs/promises';
import { lstatSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { hostOperatingSystem } from './host-platform';
import { ensureW5PrivateRuntimeDirectory } from './w5-process-file-lock';
import { flushDirectory } from './directory-flush';
import { hostPlatformOperatingSystem } from './platform-services';
import { createSupervisionServices } from './supervision';

export interface W5RootPresence {
  isHeld(): boolean;
  close(): void;
}

/**
 * A host peer file's `preferencesOwner` in a build whose compiled rows make
 * the daemon the preferences writer (CAN-5722 F1c2). Earlier builds omit it.
 */
export const W5_PRESENCE_DAEMON_PREFERENCES_OWNER = 'daemon';

/**
 * A host peer file's `annotationsOwner` in a build whose compiled rows make
 * the daemon file_annotations' writer (CAN-4735). Earlier builds omit it.
 */
export const W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER = 'daemon';

/**
 * A host peer file's `chatsOwner` in a build whose compiled rows make the
 * daemon the chat writer (CAN-6995, chat host design §2.3 item 2): the
 * agent host namespaces admit the daemon and the chat writer gate refuses
 * Electron main, so this build's chat writers refuse to open. Earlier builds omit it;
 * the daemon chat writer check refuses while a live peer lacks it.
 */
export const W5_PRESENCE_DAEMON_CHATS_OWNER = 'daemon';

/** The daemon is the chat writer and Electron main is not, under this build's rows. */
function isChatsFlipBuild(): boolean {
  // Widened: no chat row is compiled yet, so the generated id union lacks it.
  const rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP;
  if (!isAgentDaemonHostingRequired(rows)) return false;
  // The same gate Electron main's chat writers apply when they open.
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
      // Recheck the version: another initializer may now hold lifetime SHARED.
      await delay(Math.min(25, remaining));
    }
  }
}

/**
 * Permanent root exclusion, independent of leases and the legacy host cohort.
 * Hosts hold SHARED through drain/idle grace; cold maintenance holds EXCLUSIVE.
 * Never rename/remove this inode. SQLite releases presence on process death.
 * Maintenance contention immediately preserves SQLite's BUSY/LOCKED error;
 * only exhausted host admission wraps it in W5RootPresenceBusyError.
 */
export async function acquireW5RootPresence(
  dataRoot: string,
  kind: 'host' | 'maintenance',
  hostKind = 'host',
  inspect: () => Promise<PlatformProcessInspection> = inspectSelf,
): Promise<W5RootPresence> {
  const root = await realpath(resolve(dataRoot));
  // This inode outlives daemon publication and transient runtime cleanup.
  const directory = join(root, 'w5-presence');
  await ensureW5PrivateRuntimeDirectory(directory);
  const path = join(directory, 'w5-root-presence.sqlite');
  // SQLite creates with umask permissions; peers must only ever see private mode.
  // Exclusive creation never opens/closes an existing SQLite lock inode.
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
    if (await beginPresence(db, kind)) await flushDirectory(directory);
    const identity = await lstat(path);
    // Retrying must not bind an old connection's lock to a replacement inode.
    if (identity.dev !== stat.dev || identity.ino !== stat.ino)
      throw new Error('W5 root presence file replaced during admission.');
    let peerPath: string | undefined;
    if (kind === 'host') {
      const peers = join(directory, 'peers');
      await ensureW5PrivateRuntimeDirectory(peers);
      const self = await inspect();
      const startIdentity =
        self.state === 'running' ? self.startIdentity : null;
      peerPath = join(peers, `${randomUUID()}.json`);
      await writeFile(
        peerPath,
        JSON.stringify({
          version: 1,
          pid: process.pid,
          startIdentity,
          hostKind,
          // Additive: older parsers ignore it. Absent marks a pre-flip writer.
          ...(isDaemonPreferencesWriter() && {
            preferencesOwner: W5_PRESENCE_DAEMON_PREFERENCES_OWNER,
          }),
          ...(isDaemonAnnotationsWriter(
            STORAGE_OWNERSHIP,
            hostPlatformOperatingSystem(),
          ) && {
            annotationsOwner: W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER,
          }),
          ...(isChatsFlipBuild() && {
            chatsOwner: W5_PRESENCE_DAEMON_CHATS_OWNER,
          }),
        }),
        { flag: 'wx', mode: 0o600 },
      );
    }
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      process.off('exit', close);
      // Peer labels are advisory only; failed cleanup never releases exclusion early.
      try {
        if (peerPath) unlinkSync(peerPath);
      } catch {
        /* filtered by liveness after exit */
      }
      db.close();
    };
    if (kind === 'host') process.once('exit', close);
    return {
      close,
      isHeld: (): boolean => {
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
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Advisory labels only: maintenance safety comes from the exclusive lock. */
export async function listW5RootPresencePeers(options: {
  dataRoot: string;
  inspect: (pid: number) => Promise<PlatformProcessInspection>;
}): Promise<readonly string[]> {
  return (await listW5RootPresencePeerRecords(options)).map(
    ({ hostKind }) => hostKind,
  );
}

/** A live peer's presence label, and whether its build marks it a flip build. */
export interface W5RootPresencePeerRecord {
  readonly hostKind: string;
  /**
   * The record carries `preferencesOwner: 'daemon'` (CAN-5722 F1c2). False
   * for an earlier build, and for every peer read as `unknown`.
   */
  readonly daemonPreferencesOwner: boolean;
  /**
   * The record carries `annotationsOwner: 'daemon'` (CAN-4735). False for an
   * earlier build, and for every peer read as `unknown`.
   */
  readonly daemonAnnotationsOwner: boolean;
  /**
   * The record carries `chatsOwner: 'daemon'` (CAN-6995). False for an
   * earlier build, and for every peer read as `unknown`.
   */
  readonly daemonChatsOwner: boolean;
}

const UNKNOWN_PEER: W5RootPresencePeerRecord = {
  hostKind: 'unknown',
  daemonPreferencesOwner: false,
  daemonAnnotationsOwner: false,
  daemonChatsOwner: false,
};

/**
 * `listW5RootPresencePeers` with each live peer's preferences owner fact:
 * the same reads, pruning and `unknown` cases.
 */
export async function listW5RootPresencePeerRecords(options: {
  dataRoot: string;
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
      Reflect.get(error, 'code') === 'ENOENT'
    )
      return [];
    return [UNKNOWN_PEER];
  }
  const peers: W5RootPresencePeerRecord[] = [];
  for (const name of names) {
    try {
      const path = join(directory, name);
      const value = await readW5RootEvidence(path);
      if (value === undefined) continue;
      if (typeof value !== 'object' || value === null) {
        peers.push(UNKNOWN_PEER);
        continue;
      }
      const pid: unknown = Reflect.get(value, 'pid');
      const kind: unknown = Reflect.get(value, 'hostKind');
      if (
        Reflect.get(value, 'version') !== 1 ||
        typeof pid !== 'number' ||
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        typeof kind !== 'string' ||
        !kind.length ||
        kind.length > 64
      ) {
        peers.push(UNKNOWN_PEER);
        continue;
      }
      const observed = await options.inspect(pid);
      const startIdentity: unknown = Reflect.get(value, 'startIdentity');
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
        peers.push(UNKNOWN_PEER);
      else if (pid !== process.pid)
        peers.push({
          hostKind: kind,
          daemonPreferencesOwner:
            Reflect.get(value, 'preferencesOwner') ===
            W5_PRESENCE_DAEMON_PREFERENCES_OWNER,
          daemonAnnotationsOwner:
            Reflect.get(value, 'annotationsOwner') ===
            W5_PRESENCE_DAEMON_ANNOTATIONS_OWNER,
          daemonChatsOwner:
            Reflect.get(value, 'chatsOwner') === W5_PRESENCE_DAEMON_CHATS_OWNER,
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
