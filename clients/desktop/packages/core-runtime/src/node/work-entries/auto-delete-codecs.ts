import type { WorkEntryAutoDeleteArm } from '@canopy/protocol/work-entry-auto-delete';
import { isRecord } from '../type-guards';

/* Pure v1 disk codecs & exact merge-key validators for auto-delete (CAN-9905). */
export const AUTO_DELETE_ARMS_FILE_VERSION = 1;
export const AUTO_DELETE_ARCHIVE_ON_MERGE_FILE_VERSION = 1;
export const AUTO_DELETE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const AUTO_DELETE_MERGED_HEAD_PATTERN =
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const AUTO_DELETE_MAX_ARMS = 10_000;
export const AUTO_DELETE_MAX_HANDLED_MERGES = 50_000;
export const AUTO_DELETE_MAX_MERGE_KEY_LENGTH = 2_048;

const ISO_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const UUID_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const HEAD_RE = AUTO_DELETE_MERGED_HEAD_PATTERN;
const MAX_KEY = AUTO_DELETE_MAX_MERGE_KEY_LENGTH;
type ArmBase = Omit<WorkEntryAutoDeleteArm, 'armedBy' | 'mergedHead'>;
export type AutoDeleteArm =
  | (ArmBase & {
      readonly armedBy: NonNullable<WorkEntryAutoDeleteArm['armedBy']>;
    })
  | (ArmBase & { readonly mergedHead: string });
export type AutoDeleteArchiveOnMergeRecords = {
  readonly version: typeof AUTO_DELETE_ARCHIVE_ON_MERGE_FILE_VERSION;
  readonly since: string;
  readonly handled: string[];
};
export type LegacyV1DiskArm = Record<string, unknown> & {
  readonly targetId: string;
};
export type DecodedDiskArms = {
  readonly arms: AutoDeleteArm[];
  readonly preserved: ReadonlyMap<string, LegacyV1DiskArm>;
};
export type LegacyOversizeSummary = {
  readonly count: number;
  readonly targetIds: string[];
};
export type ParsedAutoDeleteMergeKey = {
  readonly workspaceId: string;
  readonly targetId: string;
  readonly createdAt: string;
  readonly mergedHead: string;
};
type BranchPin = { repoId: string; branchName: string | null };
const isStr = (v: unknown, min: number, max?: number): v is string =>
  typeof v === 'string' &&
  v.length >= min &&
  (max === undefined || v.length <= max);
const optStr = (
  v: unknown,
  min: number,
  max?: number,
): string | null | undefined =>
  v === undefined ? undefined : isStr(v, min, max) ? v : null;
const isOne = <T extends string>(v: unknown, xs: readonly T[]): v is T =>
  typeof v === 'string' && xs.some((x) => x === v);
export const isAutoDeleteId = (v: unknown, b = true): v is string =>
  isStr(v, 1, b ? 512 : undefined) && AUTO_DELETE_ID_PATTERN.test(v);
export function isAutoDeleteIsoTimestamp(v: unknown, b = true): v is string {
  const m = isStr(v, 20, b ? 64 : undefined) ? ISO_RE.exec(v) : null;
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // setUTCFullYear keeps years 0-99 literal; Date.UTC maps them to 1900-1999.
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  return dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
function projectPins(raw: unknown, b: boolean): BranchPin[] | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || (b && raw.length > 256)) return null;
  const [m512, m1024] = b ? [512, 1024] : [undefined, undefined];
  const out: BranchPin[] = [];
  for (const e of raw) {
    if (!isRecord(e) || !isStr(e.repoId, 0, m512)) return null;
    if (e.branchName !== null && !isStr(e.branchName, 0, m1024)) return null;
    out.push({ repoId: e.repoId, branchName: e.branchName });
  }
  return out;
}
function parseDiskArm(raw: unknown, b: boolean): AutoDeleteArm | null {
  if (
    !isRecord(raw) ||
    (raw.armedBy === undefined) === (raw.mergedHead === undefined) ||
    !isAutoDeleteId(raw.targetId, b) ||
    !isAutoDeleteIsoTimestamp(raw.armedAt, b) ||
    !isOne(raw.targetKind, ['worktree', 'work-entry']) ||
    !isOne(raw.mode, ['delete', 'archive']) ||
    !isOne(raw.teardown, ['error', 'force']) ||
    !isOne(raw.unmergedLocalBranchDelete, ['ask', 'error', 'force']) ||
    !isOne(raw.state, ['armed', 'awaiting-branch-confirmation']) ||
    !isRecord(raw.identity) ||
    !isAutoDeleteIsoTimestamp(raw.identity.createdAt, b)
  )
    return null;
  const [m512, m1024] = b ? [512, 1024] : [undefined, undefined];
  const bn = optStr(raw.identity.branchName, 0, m1024);
  const uuid = optStr(raw.identity.uuid, 0, m512);
  const fp = projectPins(raw.forceBranchPins, b);
  const bc = projectPins(raw.branchConfirmation, b);
  const { confirmationId: cid, branchAnswer: ans, unmergedBranches: ub } = raw;
  if (bn === null || uuid === null || fp === null || bc === null) return null;
  if (cid !== undefined && (!isStr(cid, 36, 36) || !UUID_RE.test(cid)))
    return null;
  if (ans !== undefined && !isOne(ans, ['delete-branch', 'keep-branch']))
    return null;
  if (
    ub !== undefined &&
    (!Array.isArray(ub) ||
      (b && ub.length > 256) ||
      !ub.every((x): x is string => isStr(x, 0, m1024)))
  )
    return null;
  const base: ArmBase = {
    targetId: raw.targetId,
    targetKind: raw.targetKind,
    mode: raw.mode,
    teardown: raw.teardown,
    unmergedLocalBranchDelete: raw.unmergedLocalBranchDelete,
    state: raw.state,
    armedAt: raw.armedAt,
    identity: {
      createdAt: raw.identity.createdAt,
      ...(bn !== undefined && { branchName: bn }),
      ...(uuid !== undefined && { uuid }),
    },
    ...(cid !== undefined && { confirmationId: cid }),
    ...(fp !== undefined && { forceBranchPins: fp }),
    ...(bc !== undefined && { branchConfirmation: bc }),
    ...(ub !== undefined && { unmergedBranches: [...ub] }),
    ...(ans !== undefined && { branchAnswer: ans }),
  };
  if (raw.armedBy !== undefined) {
    if (!isRecord(raw.armedBy) || !isAutoDeleteId(raw.armedBy.chatId, b))
      return null;
    const pid = optStr(raw.armedBy.projectId, 1, m512);
    const wid = optStr(raw.armedBy.worktreeId, 1, m512);
    if (pid === null || wid === null) return null;
    return {
      ...base,
      armedBy: {
        chatId: raw.armedBy.chatId,
        ...(pid !== undefined && { projectId: pid }),
        ...(wid !== undefined && { worktreeId: wid }),
      },
    };
  }
  return typeof raw.mergedHead === 'string' && HEAD_RE.test(raw.mergedHead)
    ? { ...base, mergedHead: raw.mergedHead }
    : null;
}

export const decodeDiskArm = (raw: unknown): AutoDeleteArm | null =>
  parseDiskArm(raw, true);
export const isValidLegacyV1DiskArm = (raw: unknown): raw is LegacyV1DiskArm =>
  parseDiskArm(raw, false) !== null;
export function decodeDiskArmsFile(raw: unknown): DecodedDiskArms {
  const arms = new Map<string, AutoDeleteArm>();
  const preserved = new Map<string, LegacyV1DiskArm>();
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.arms))
    return { arms: [], preserved };
  for (const item of raw.arms) {
    const arm = decodeDiskArm(item);
    if (arm) {
      arms.set(arm.targetId, arm);
      preserved.delete(arm.targetId);
    } else if (isValidLegacyV1DiskArm(item)) {
      preserved.set(item.targetId, item);
      arms.delete(item.targetId);
    }
  }
  return { arms: [...arms.values()], preserved };
}
export function decodeDiskArchiveOnMergeRecords(
  raw: unknown,
  warn?: (message: string) => void,
): AutoDeleteArchiveOnMergeRecords | null {
  const max = AUTO_DELETE_MAX_HANDLED_MERGES;
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.handled))
    return null;
  if (raw.handled.length > max) {
    warn?.(
      `Archive on merge records exceeded ${max} entries; restarting with a fresh cutoff`,
    );
    return null;
  }
  return isAutoDeleteIsoTimestamp(raw.since) &&
    raw.handled.every((k): k is string => isStr(k, 1, MAX_KEY))
    ? { version: 1, since: raw.since, handled: [...raw.handled] }
    : null;
}
export function legacyOversizeSummary(
  preserved: ReadonlyMap<string, LegacyV1DiskArm>,
): LegacyOversizeSummary | undefined {
  if (!preserved.size) return undefined;
  const max = AUTO_DELETE_MAX_ARMS;
  const targetIds = [...preserved.keys()]
    .filter((id) => isAutoDeleteId(id))
    .slice(0, max);
  return { count: Math.min(preserved.size, max), targetIds };
}
export function mergeWithPreserved(
  next: readonly AutoDeleteArm[],
  preserved: ReadonlyMap<string, LegacyV1DiskArm>,
  replacedId?: string,
): (AutoDeleteArm | LegacyV1DiskArm)[] {
  if (!preserved.size) return [...next];
  const ids = new Set(next.map((a) => a.targetId));
  const kept = [...preserved.entries()]
    .filter(([id]) => id !== replacedId && !ids.has(id))
    .map(([, raw]) => raw);
  return [...kept, ...next];
}
export function mergedHeadOf(
  arm: AutoDeleteArm | LegacyV1DiskArm,
): string | undefined {
  if ('armedBy' in arm && arm.armedBy !== undefined) return undefined;
  const h = 'mergedHead' in arm ? arm.mergedHead : undefined;
  return typeof h === 'string' && HEAD_RE.test(h) ? h : undefined;
}
export const formatAutoDeleteMergeKey = (
  ws: string,
  target: string,
  createdAt: string,
  head: string,
): string => `${ws}/${target}/${createdAt}/${head}`;
export function parseAutoDeleteMergeKey(
  key: string,
): ParsedAutoDeleteMergeKey | null {
  if (!isStr(key, 1, MAX_KEY)) return null;
  const [workspaceId, targetId, createdAt, mergedHead, extra] = key.split('/');
  if (extra !== undefined || mergedHead === undefined) return null;
  return isAutoDeleteId(workspaceId) &&
    isAutoDeleteId(targetId) &&
    isAutoDeleteIsoTimestamp(createdAt) &&
    HEAD_RE.test(mergedHead)
    ? { workspaceId, targetId, createdAt, mergedHead }
    : null;
}
export function isValidAutoDeleteMergeKeyForTarget(
  ws: string,
  targetId: string,
  mergeKey: string,
  arm?: AutoDeleteArm,
): boolean {
  const p = parseAutoDeleteMergeKey(mergeKey);
  if (!p || p.workspaceId !== ws || p.targetId !== targetId) return false;
  if (!arm) return true;
  const head = mergedHeadOf(arm);
  return (
    arm.targetId === targetId &&
    head !== undefined &&
    p.createdAt === arm.identity.createdAt &&
    p.mergedHead === head
  );
}
export function deriveMergedArmKey(
  ws: string,
  arm: AutoDeleteArm | LegacyV1DiskArm,
): string | null {
  const head = mergedHeadOf(arm);
  const ts = isRecord(arm.identity) ? arm.identity.createdAt : undefined;
  if (
    !isAutoDeleteId(ws) ||
    !isAutoDeleteId(arm.targetId, false) ||
    !head ||
    !isAutoDeleteIsoTimestamp(ts, false)
  )
    return null;
  const key = formatAutoDeleteMergeKey(ws, arm.targetId, ts, head);
  return key.length <= MAX_KEY ? key : null;
}
