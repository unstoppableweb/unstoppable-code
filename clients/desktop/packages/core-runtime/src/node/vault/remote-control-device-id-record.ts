import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  MigrationObservation,
  MigrationSnapshotPort,
} from './migration-ports';

export const REMOTE_CONTROL_DEVICE_KEY_FILE = 'remote-control-identity.key';
export const REMOTE_CONTROL_DEVICE_ID_FILE = 'remote-control-identity.pub';
const RECORD_MAX_BYTES = 1024;
const RAW_PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;

export function remoteControlDeviceIdForPublicKey(
  raw: Uint8Array,
): string | null {
  if (raw.byteLength !== 32) return null;
  return createHash('sha256')
    .update(raw)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

export function formatRemoteControlDeviceIdRecord(record: {
  readonly deviceId: string;
  readonly publicKey: string;
}): string {
  return `${JSON.stringify({
    version: 1,
    deviceId: record.deviceId,
    publicKey: record.publicKey,
  })}\n`;
}

export function parseRemoteControlDeviceIdRecord(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Object.keys(parsed).sort().join() !== 'deviceId,publicKey,version' ||
    !('version' in parsed) ||
    !('deviceId' in parsed) ||
    !('publicKey' in parsed)
  )
    return null;
  const { version, deviceId, publicKey } = parsed;
  if (
    version !== 1 ||
    typeof deviceId !== 'string' ||
    typeof publicKey !== 'string' ||
    !RAW_PUBLIC_KEY.test(publicKey)
  )
    return null;
  return remoteControlDeviceIdForPublicKey(
    Buffer.from(publicKey, 'base64url'),
  ) === deviceId
    ? deviceId
    : null;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function sameFile(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

async function observeSource(
  keyPath: string,
  recordPath: string,
): Promise<MigrationObservation> {
  let before: Stats;
  try {
    if (!(await lstat(keyPath)).isFile()) return { kind: 'malformed' };
    before = await lstat(recordPath);
  } catch (error) {
    return { kind: isMissing(error) ? 'absent' : 'unreadable' };
  }
  if (
    !before.isFile() ||
    before.nlink !== 1 ||
    before.size < 1 ||
    before.size > RECORD_MAX_BYTES
  )
    return { kind: 'malformed' };
  try {
    const file = await open(
      recordPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const buffer = Buffer.alloc(before.size + 1);
      const opened = await file.stat();
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const after = await file.stat();
      const named = await lstat(recordPath);
      if (
        bytesRead !== before.size ||
        !opened.isFile() ||
        !sameFile(opened, before) ||
        !sameFile(after, before) ||
        !sameFile(named, before) ||
        named.nlink !== 1
      )
        return { kind: 'outcome_unknown' };
      const deviceId = parseRemoteControlDeviceIdRecord(
        buffer.subarray(0, bytesRead).toString('utf8'),
      );
      return deviceId === null
        ? { kind: 'malformed' }
        : { kind: 'present', generation: deviceId };
    } finally {
      await file.close();
    }
  } catch {
    return { kind: 'outcome_unknown' };
  }
}

export function observeRemoteControlDeviceKeySource(options: {
  readonly dataRoot: string;
}): Promise<MigrationObservation> {
  return observeSource(
    join(options.dataRoot, REMOTE_CONTROL_DEVICE_KEY_FILE),
    join(options.dataRoot, REMOTE_CONTROL_DEVICE_ID_FILE),
  );
}

export function createRemoteControlDeviceKeySnapshot(options: {
  readonly dataRoot: string;
}): MigrationSnapshotPort {
  const dataRoot = options.dataRoot;
  return {
    observe: () => observeRemoteControlDeviceKeySource({ dataRoot }),
    withGeneration: async (_source, run) =>
      run(await observeRemoteControlDeviceKeySource({ dataRoot })),
  };
}
