import {
  normalizeWorktreeRows,
  readWorktreeRowIdentity,
  worktreeRowUuid,
  type WorktreeRowIdentity,
} from '../w5/worktree-identity';

/** Host-supplied read state; these formats perform no filesystem operations. */
export type WorkspaceFileRead =
  | { state: 'absent' }
  | { state: 'unreadable' }
  | { state: 'present'; raw: string };

export type WorkspaceIndexReadAuthority =
  | 'absent'
  | 'unreadable'
  | 'ok'
  | 'partial';

export interface WorkspaceIndexReadEntry<Section extends string> {
  id: string;
  name: string;
  type: 'single-repo' | 'multi-repo' | 'cowork';
  color: string;
  collapsed: boolean;
  order: number;
  pinned?: boolean;
  activitySectionOrder?: Section[];
}

export interface WorkspaceIndexRead<Section extends string> {
  entries: WorkspaceIndexReadEntry<Section>[];
  authority: WorkspaceIndexReadAuthority;
  raw: string | null;
  document: Record<string, unknown> | undefined;
  /** First readable raw entry per id; duplicates still remain in entries. */
  rawEntriesById: Map<string, Record<string, unknown>>;
  /** The raw entry each of `entries` was read from, at the same position. */
  rawEntries: Record<string, unknown>[];
  unreadableEntries: Record<string, unknown>[];
}

export type WorkspaceManifestRead =
  | { authority: 'absent' }
  | { authority: 'unreadable' }
  | { authority: 'ok'; document: Record<string, unknown> };

/** A readable row, normalized to version 2: identity, branch and creation time. */
export interface WorkspaceWorktreeReadRow
  extends Record<string, unknown>, WorktreeRowIdentity {
  /** A version 1 row's name; a normalized row is keyed by `uuid` instead. */
  id?: never;
  branchName: string;
  createdAt: string;
}

/** A readable row with its identity; every read row is normalized to it. */
export type WorkspaceWorktreeReadRowWithIdentity = WorkspaceWorktreeReadRow;

/** The list file versions this build reads; it writes version 2. */
export type WorktreeListVersion = 1 | 2;

/** The list version of a parsed document, or `null` when it is not one. */
export function worktreeListVersion(
  document: Record<string, unknown>,
): WorktreeListVersion | null {
  return document.version === 1 || document.version === 2
    ? document.version
    : null;
}

export type WorktreeListRead =
  | { authority: 'absent' }
  | { authority: 'unreadable' }
  | {
      authority: 'ok';
      worktrees: WorkspaceWorktreeReadRowWithIdentity[];
      /** An incomplete list cannot establish selected-id absence. */
      complete: boolean;
      unreadableRowIds: string[];
      document: Record<string, unknown>;
      version: WorktreeListVersion;
    };

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyIndex<Section extends string>(
  authority: 'absent' | 'unreadable',
): WorkspaceIndexRead<Section> {
  return {
    entries: [],
    authority,
    raw: null,
    document: undefined,
    rawEntriesById: new Map(),
    rawEntries: [],
    unreadableEntries: [],
  };
}

function normalizeWorkspaceIndexEntry<Section extends string>(
  entry: Record<string, unknown>,
  normalizeActivitySectionOrder: (value: unknown) => Section[] | undefined,
): WorkspaceIndexReadEntry<Section> | null {
  if (
    typeof entry.id !== 'string' ||
    (typeof entry.name !== 'string' &&
      !(entry.type === 'cowork' && entry.name === undefined)) ||
    (entry.type !== 'single-repo' &&
      entry.type !== 'multi-repo' &&
      entry.type !== 'cowork') ||
    typeof entry.color !== 'string'
  ) {
    return null;
  }
  const name = typeof entry.name === 'string' ? entry.name : '';
  return {
    id: entry.id,
    // Shared by sidebar/top-bar and filesystem readers; legacy Cowork names
    // may be absent, but malformed metadata remains unreadable.
    name: entry.type === 'cowork' ? name.trim() : name,
    type: entry.type,
    color: entry.color,
    collapsed: typeof entry.collapsed === 'boolean' ? entry.collapsed : false,
    order: typeof entry.order === 'number' ? entry.order : 0,
    ...(entry.pinned === true ? { pinned: true } : {}),
    activitySectionOrder: normalizeActivitySectionOrder(
      entry.activitySectionOrder,
    ),
  };
}

export function readWorkspaceIndex<Section extends string>(
  input: WorkspaceFileRead,
  normalizeActivitySectionOrder: (value: unknown) => Section[] | undefined,
): WorkspaceIndexRead<Section> {
  if (input.state !== 'present') return emptyIndex(input.state);
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.raw);
  } catch {
    return emptyIndex('unreadable');
  }
  if (
    !isJsonObject(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.workspaces)
  ) {
    return emptyIndex('unreadable');
  }
  const entries: WorkspaceIndexReadEntry<Section>[] = [];
  const rawEntriesById = new Map<string, Record<string, unknown>>();
  const rawEntries: Record<string, unknown>[] = [];
  const unreadableEntries: Record<string, unknown>[] = [];
  for (const rawEntry of parsed.workspaces) {
    if (!isJsonObject(rawEntry)) return emptyIndex('unreadable');
    const entry = normalizeWorkspaceIndexEntry(
      rawEntry,
      normalizeActivitySectionOrder,
    );
    if (entry === null) {
      unreadableEntries.push(rawEntry);
      continue;
    }
    entries.push(entry);
    rawEntries.push(rawEntry);
    if (!rawEntriesById.has(entry.id)) rawEntriesById.set(entry.id, rawEntry);
  }
  return {
    entries,
    authority: unreadableEntries.length === 0 ? 'ok' : 'partial',
    raw: input.raw,
    document: parsed,
    rawEntriesById,
    rawEntries,
    unreadableEntries,
  };
}

export function readWorkspaceManifest(
  input: WorkspaceFileRead,
): WorkspaceManifestRead {
  if (input.state !== 'present') return { authority: input.state };
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.raw);
  } catch {
    return { authority: 'unreadable' };
  }
  return isJsonObject(parsed) && parsed.version === 1
    ? { authority: 'ok', document: parsed }
    : { authority: 'unreadable' };
}

/**
 * Whether a raw row of a list file of the given version reads: a string
 * `branchName` and a readable identity.
 */
export function isWorkspaceWorktreeReadRow(
  value: unknown,
  workspaceId: string,
  version: WorktreeListVersion,
): boolean {
  return (
    isJsonObject(value) &&
    typeof value.branchName === 'string' &&
    readWorktreeRowIdentity(workspaceId, version, value) !== null
  );
}

export function readWorktreeList(
  input: WorkspaceFileRead,
  workspaceId: string,
): WorktreeListRead {
  if (input.state !== 'present') return { authority: input.state };
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.raw);
  } catch {
    return { authority: 'unreadable' };
  }
  if (!isJsonObject(parsed) || !Array.isArray(parsed.worktrees)) {
    return { authority: 'unreadable' };
  }
  const version = worktreeListVersion(parsed);
  if (version === null) return { authority: 'unreadable' };
  const rows: unknown[] = parsed.worktrees;
  const normalized = normalizeWorktreeRows(workspaceId, version, rows);
  const worktrees: WorkspaceWorktreeReadRow[] = [];
  const unreadableRowIds: string[] = [];
  rows.forEach((raw, index) => {
    const row = normalized[index];
    if (
      row &&
      typeof row.branchName === 'string' &&
      typeof row.createdAt === 'string'
    ) {
      worktrees.push({
        ...row,
        branchName: row.branchName,
        createdAt: row.createdAt,
      });
      return;
    }
    const id = isJsonObject(raw)
      ? worktreeRowUuid(workspaceId, raw)
      : undefined;
    if (id !== undefined) unreadableRowIds.push(id);
  });
  return {
    authority: 'ok',
    worktrees,
    complete: worktrees.length === rows.length,
    unreadableRowIds,
    document: parsed,
    version,
  };
}
