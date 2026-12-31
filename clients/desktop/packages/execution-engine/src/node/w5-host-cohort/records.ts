import type { PlatformProcessInspection } from '@canopy/core-runtime';

export type W5HostKind = 'electron' | 'cli' | 'create-worktree' | 'lazy-writer';

export interface W5HostMemberRecord {
  readonly pid: number;
  readonly startEstimateMs: number;
  readonly hostKind: string;
}

export interface W5MaintenanceRecord {
  readonly pid: number;
  readonly startIdentity: string;
  readonly token: string;
}

export type W5ProcessLiveness = 'live' | 'departed' | 'unknown';

export const W5_START_MATCH_WINDOW_MS = { before: 1_000, after: 3_000 };

export const W5_RECORD_MAX_BYTES = 4096;

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DARWIN_IDENTITY = /^darwin:v1:([1-9]\d*):(\d+)$/;

function field(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function isPid(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
  );
}

function parseObject(text: string): object | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? raw
    : null;
}

export function encodeMemberRecord(record: W5HostMemberRecord): string {
  return JSON.stringify({ version: 1, ...record });
}

export function encodeMaintenanceRecord(record: W5MaintenanceRecord): string {
  return JSON.stringify({ version: 1, ...record });
}

export function decodeMemberRecord(text: string): W5HostMemberRecord | null {
  const raw = parseObject(text);
  if (!raw) return null;
  const pid = field(raw, 'pid');
  const startEstimateMs = field(raw, 'startEstimateMs');
  const hostKind = field(raw, 'hostKind');
  if (
    field(raw, 'version') !== 1 ||
    !isPid(pid) ||
    typeof startEstimateMs !== 'number' ||
    !Number.isSafeInteger(startEstimateMs) ||
    startEstimateMs <= 0 ||
    typeof hostKind !== 'string' ||
    hostKind.length === 0 ||
    hostKind.length > 64
  )
    return null;
  return { pid, startEstimateMs, hostKind };
}

export function decodeMaintenanceRecord(
  text: string,
): W5MaintenanceRecord | null {
  const raw = parseObject(text);
  if (!raw) return null;
  const pid = field(raw, 'pid');
  const startIdentity = field(raw, 'startIdentity');
  const token = field(raw, 'token');
  if (
    field(raw, 'version') !== 1 ||
    !isPid(pid) ||
    typeof startIdentity !== 'string' ||
    startIdentity.length === 0 ||
    startIdentity.length > 256 ||
    typeof token !== 'string' ||
    !UUID.test(token)
  )
    return null;
  return { pid, startIdentity, token };
}

export function memberLiveness(
  record: W5HostMemberRecord,
  inspection: PlatformProcessInspection,
): W5ProcessLiveness {
  if (inspection.state === 'absent') return 'departed';
  if (inspection.state !== 'running') return 'unknown';
  const identity = DARWIN_IDENTITY.exec(inspection.startIdentity);
  if (!identity || Number(identity[1]) !== record.pid) return 'unknown';
  const offset = record.startEstimateMs - Number(identity[2]) * 1000;
  const { before, after } = W5_START_MATCH_WINDOW_MS;
  return offset >= -before && offset <= after ? 'live' : 'departed';
}

export function maintenanceOwnerLiveness(
  record: W5MaintenanceRecord,
  inspection: PlatformProcessInspection,
): W5ProcessLiveness {
  if (inspection.state === 'absent') return 'departed';
  if (inspection.state !== 'running') return 'unknown';
  return inspection.startIdentity === record.startIdentity
    ? 'live'
    : 'departed';
}
