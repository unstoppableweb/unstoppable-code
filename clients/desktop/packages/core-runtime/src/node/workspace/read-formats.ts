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

const SAFE_WORK_ENTRY_ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_WORK_ENTRIES_JSON_DEPTH = 128;
const MAX_WORK_ENTRIES_CAPTURED_STRING = 257;
const MAX_WORK_ENTRIES_CAPTURED_NUMBER = 32;
export const WORK_ENTRIES_STREAM_CHUNK_BYTES = 64 * 1024;
export const MAX_CACHED_WORK_ENTRY_IDS = 10_000;
export const WORK_ENTRY_ID_CACHE_OVERHEAD_BYTES = 64;
export const MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES = 1 * 1024 * 1024;
export const MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES = 4 * 1024 * 1024;

// Scanner states are small integers (inlined by the bundler) rather than
// string literals, which keeps this scanner compact in Electron main.
// Grammar slot: what the next structural code may be.
const SLOT_ROOT = 0;
const SLOT_KEY_OR_END = 1;
const SLOT_KEY = 2;
const SLOT_COLON = 3;
const SLOT_VALUE = 4;
const SLOT_VALUE_OR_END = 5;
const SLOT_AFTER_VALUE = 6;
type JsonSlot = 0 | 1 | 2 | 3 | 4 | 5 | 6;

// Token being consumed; also the scalar kind passed to onScalarValueComplete.
const TOKEN_NONE = 0;
const TOKEN_STRING = 1;
const TOKEN_NUMBER = 2;
const TOKEN_LITERAL = 3;
type JsonToken = 0 | 1 | 2 | 3;

// RFC 8259 number grammar position.
const NUM_MINUS = 0;
const NUM_ZERO = 1;
const NUM_INT = 2;
const NUM_FRAC_START = 3;
const NUM_FRAC = 4;
const NUM_EXP_SIGN = 5;
const NUM_EXP_START = 6;
const NUM_EXP = 7;
type NumberSubState = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** A number may not end in these states (`-`, `1.`, `1e`, `1e+`). */
function isNumberIncomplete(state: NumberSubState): boolean {
  return (
    state === NUM_MINUS ||
    state === NUM_FRAC_START ||
    state === NUM_EXP_SIGN ||
    state === NUM_EXP_START
  );
}

const ROW_ID_MISSING = 0;
const ROW_ID_STRING = 1;
const ROW_ID_INVALID = 2;

/** RFC 8259 two-character escapes other than `\u`, keyed by the code after `\`. */
const JSON_SIMPLE_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x22, '"'],
  [0x5c, '\\'],
  [0x2f, '/'],
  [0x62, '\b'],
  [0x66, '\f'],
  [0x6e, '\n'],
  [0x72, '\r'],
  [0x74, '\t'],
]);

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function hexDigitValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

export interface WorkEntryIdentityProjection {
  readonly version: 1;
  readonly entries: readonly {
    readonly id: string;
    readonly createdAt: string;
  }[];
  readonly byId: ReadonlyMap<string, string>;
  readonly approxBytes: number;
}

/**
 * Streaming RFC 8259 JSON scanner for `work-entries.json`.
 *
 * Cowork's `work-entries.json` embeds per-chat summaries and can legitimately
 * grow into many megabytes. Scanning in fixed 64 KiB chunks validates the full
 * JSON document and every entry's identity fields (`version === 1`, `entries`
 * array, and each row's `id`, `createdAt`, and optional `title`) in bounded
 * memory while discarding large nested fields such as `summary`.
 */
export class WorkEntriesRegistryScanner {
  /** Open containers, innermost last: `true` = array, `false` = object. */
  readonly #stack: boolean[] = [];
  #slot: JsonSlot = SLOT_ROOT;
  #token: JsonToken = TOKEN_NONE;
  #failed = false;

  // String token state
  #stringIsKey = false;
  #stringCapture = false;
  #stringOverflow = false;
  #stringValue = '';
  #stringEscaped = false;
  #unicodeRemaining = 0;
  #unicodeCodeUnit = 0;

  // Number token state
  #numberState: NumberSubState = NUM_INT;
  #numberCapture = false;
  #numberOverflow = false;
  #numberValue = '';

  // Literal token state (`true`, `false`, `null`)
  #literalExpected = '';
  #literalIndex = 0;

  // Semantic state matching `parseWorkEntriesFile` (last-key-wins on duplicates)
  #rootKey: string | null = null;
  #versionValid = false;
  #entriesSeen = false;
  #entriesIsArray = false;
  #inEntriesArray = false;
  #inEntryRow = false;
  #rowKey: string | null = null;
  #rowIdState: 0 | 1 | 2 = ROW_ID_MISSING;
  #rowIdValue: string | null = null;
  #rowCreatedAtValid = false;
  #rowCreatedAtValue = '';
  #rowTitleValid = true;
  #matchedValid = false;
  #matchedCreatedAt = '';
  #complete = true;
  #sawInvalidTargetId = false;
  readonly #validIds = new Set<string>();
  #validIdsBytes = 0;
  #idsCapped = false;
  readonly #collectedEntries: Array<{
    readonly id: string;
    readonly createdAt: string;
  }> = [];
  readonly #collectedById = new Map<string, string>();
  #collectedBytes = 0;
  #collectedOverflow = false;
  readonly #collectEntries: boolean;
  readonly #captureCreatedAt: boolean;
  readonly #collectValidIds: boolean;
  readonly #maxCollectedBytes: number;
  readonly #targetId: string;

  public constructor(
    targetId: string,
    options?: {
      readonly collectEntries?: boolean;
      readonly captureCreatedAt?: boolean;
      readonly maxCollectedBytes?: number;
    },
  ) {
    this.#targetId = targetId;
    this.#collectEntries = options?.collectEntries === true;
    this.#captureCreatedAt =
      this.#collectEntries || options?.captureCreatedAt === true;
    this.#collectValidIds =
      !this.#collectEntries && options?.captureCreatedAt !== true;
    this.#maxCollectedBytes =
      options?.maxCollectedBytes ?? MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES;
  }

  public feed(chunk: string): boolean {
    let i = 0;
    while (i < chunk.length && !this.#failed) {
      const code = chunk.charCodeAt(i);
      if (this.#token === TOKEN_STRING) {
        this.#consumeStringCode(code);
        i += 1;
        continue;
      }
      if (this.#token === TOKEN_NUMBER) {
        if (this.#consumeNumberCode(code)) {
          i += 1;
          continue;
        }
        // Re-process delimiter in normal grammar state.
        if (this.#failed) return false;
      }
      if (this.#token === TOKEN_LITERAL) {
        this.#consumeLiteralCode(code);
        i += 1;
        continue;
      }
      if (isJsonWhitespace(code)) {
        i += 1;
        continue;
      }
      this.#consumeStructuralCode(code);
      i += 1;
    }
    return !this.#failed;
  }

  #finalizeGrammar(): boolean {
    if (this.#failed) return false;
    if (this.#token === TOKEN_NUMBER) {
      this.#finishNumberToken();
    } else if (this.#token !== TOKEN_NONE) {
      return false;
    }
    if (
      this.#failed ||
      this.#slot !== SLOT_AFTER_VALUE ||
      this.#stack.length !== 0
    ) {
      return false;
    }
    return this.#versionValid && this.#entriesSeen && this.#entriesIsArray;
  }

  public finish(): { readonly state: 'present' | 'absent' | 'uncertain' } {
    if (
      !this.#finalizeGrammar() ||
      this.#sawInvalidTargetId ||
      !this.#complete
    ) {
      return { state: 'uncertain' };
    }
    return this.#matchedValid ? { state: 'present' } : { state: 'absent' };
  }

  public finishTargetIdentity():
    | { readonly state: 'present'; readonly createdAt: string }
    | { readonly state: 'absent' }
    | { readonly state: 'uncertain' } {
    if (
      !this.#finalizeGrammar() ||
      this.#sawInvalidTargetId ||
      !this.#complete
    ) {
      return { state: 'uncertain' };
    }
    return this.#matchedValid
      ? { state: 'present', createdAt: this.#matchedCreatedAt }
      : { state: 'absent' };
  }

  public finishIdentities(): WorkEntryIdentityProjection | null {
    return this.#finalizeGrammar() && this.#complete
      ? this.#identityProjection()
      : null;
  }

  public cacheableIdentities(): WorkEntryIdentityProjection | null {
    return this.#identityProjection();
  }

  #identityProjection(): WorkEntryIdentityProjection | null {
    return this.#collectedOverflow
      ? null
      : {
          version: 1,
          entries: this.#collectedEntries,
          byId: this.#collectedById,
          approxBytes: this.#collectedBytes,
        };
  }

  public cacheableValidIds(): {
    readonly validIds: ReadonlySet<string>;
    readonly approxBytes: number;
  } | null {
    return this.#idsCapped
      ? null
      : { validIds: this.#validIds, approxBytes: this.#validIdsBytes };
  }

  #resetEntriesState(): void {
    this.#matchedValid = false;
    this.#matchedCreatedAt = '';
    this.#complete = true;
    this.#sawInvalidTargetId = false;
    this.#validIds.clear();
    this.#validIdsBytes = 0;
    this.#idsCapped = false;
    this.#collectedEntries.length = 0;
    this.#collectedById.clear();
    this.#collectedBytes = 0;
    this.#collectedOverflow = false;
  }

  #consumeStringCode(code: number): void {
    if (this.#unicodeRemaining > 0) {
      const digit = hexDigitValue(code);
      if (digit < 0) {
        this.#failed = true;
        return;
      }
      this.#unicodeCodeUnit = (this.#unicodeCodeUnit << 4) | digit;
      this.#unicodeRemaining -= 1;
      if (this.#unicodeRemaining === 0) {
        this.#appendCapturedChar(String.fromCharCode(this.#unicodeCodeUnit));
      }
      return;
    }
    if (this.#stringEscaped) {
      this.#stringEscaped = false;
      if (code === 0x75) {
        this.#unicodeRemaining = 4;
        this.#unicodeCodeUnit = 0;
        return;
      }
      const escaped = JSON_SIMPLE_ESCAPES.get(code);
      if (escaped === undefined) {
        this.#failed = true;
        return;
      }
      this.#appendCapturedChar(escaped);
      return;
    }
    if (code === 0x5c) {
      this.#stringEscaped = true;
      return;
    }
    if (code === 0x22) {
      this.#token = TOKEN_NONE;
      if (this.#stringIsKey) {
        const key = this.#stringOverflow ? null : this.#stringValue;
        if (this.#stack.length === 1) {
          this.#rootKey = key;
        } else if (this.#inEntryRow && this.#stack.length === 3) {
          this.#rowKey = key;
        }
        this.#slot = SLOT_COLON;
      } else {
        this.#onScalarValueComplete(TOKEN_STRING);
        this.#slot = SLOT_AFTER_VALUE;
      }
      return;
    }
    if (code < 0x20) {
      this.#failed = true;
      return;
    }
    if (this.#stringCapture && !this.#stringOverflow) {
      this.#appendCapturedChar(String.fromCharCode(code));
    }
  }

  #appendCapturedChar(ch: string): void {
    if (!this.#stringCapture || this.#stringOverflow) return;
    if (this.#stringValue.length >= MAX_WORK_ENTRIES_CAPTURED_STRING) {
      this.#stringOverflow = true;
      this.#stringValue = '';
      return;
    }
    this.#stringValue += ch;
  }

  #appendNumberChar(ch: string): void {
    if (!this.#numberCapture || this.#numberOverflow) return;
    if (this.#numberValue.length >= MAX_WORK_ENTRIES_CAPTURED_NUMBER) {
      this.#numberOverflow = true;
      this.#numberValue = '';
      return;
    }
    this.#numberValue += ch;
  }

  /**
   * Advances the RFC 8259 number grammar by one code. Returns false when the
   * code ends a complete number (the caller re-reads it as a delimiter).
   */
  #consumeNumberCode(code: number): boolean {
    const state = this.#numberState;
    let next: NumberSubState | null = null;
    if (code >= 0x30 && code <= 0x39) {
      if (state === NUM_MINUS) {
        next = code === 0x30 ? NUM_ZERO : NUM_INT;
      } else if (state === NUM_FRAC_START) {
        next = NUM_FRAC;
      } else if (state === NUM_EXP_SIGN || state === NUM_EXP_START) {
        next = NUM_EXP;
      } else if (state === NUM_ZERO) {
        // A leading zero may not be followed by another digit.
        this.#failed = true;
        return true;
      } else {
        next = state;
      }
    } else if (code === 0x2e) {
      if (state === NUM_ZERO || state === NUM_INT) next = NUM_FRAC_START;
    } else if (code === 0x65 || code === 0x45) {
      if (state === NUM_ZERO || state === NUM_INT || state === NUM_FRAC) {
        next = NUM_EXP_SIGN;
      }
    } else if (code === 0x2b || code === 0x2d) {
      if (state === NUM_EXP_SIGN) next = NUM_EXP_START;
    }
    if (next !== null) {
      this.#numberState = next;
      this.#appendNumberChar(code === 0x45 ? 'e' : String.fromCharCode(code));
      return true;
    }
    if (isNumberIncomplete(state)) {
      this.#failed = true;
      return true;
    }
    this.#finishNumberToken();
    return false;
  }

  #finishNumberToken(): void {
    if (isNumberIncomplete(this.#numberState)) {
      this.#failed = true;
      return;
    }
    this.#token = TOKEN_NONE;
    this.#onScalarValueComplete(TOKEN_NUMBER);
    this.#slot = SLOT_AFTER_VALUE;
  }

  #consumeLiteralCode(code: number): void {
    if (code !== this.#literalExpected.charCodeAt(this.#literalIndex)) {
      this.#failed = true;
      return;
    }
    this.#literalIndex += 1;
    if (this.#literalIndex === this.#literalExpected.length) {
      this.#token = TOKEN_NONE;
      this.#onScalarValueComplete(TOKEN_LITERAL);
      this.#slot = SLOT_AFTER_VALUE;
    }
  }

  #consumeStructuralCode(code: number): void {
    switch (this.#slot) {
      case SLOT_ROOT:
        if (code !== 0x7b) {
          this.#failed = true;
          return;
        }
        this.#stack.push(false);
        this.#slot = SLOT_KEY_OR_END;
        return;
      case SLOT_KEY_OR_END:
      case SLOT_KEY:
        if (code === 0x7d && this.#slot === SLOT_KEY_OR_END) {
          this.#closeObject();
          return;
        }
        if (code === 0x22) {
          this.#startString(
            true,
            this.#stack.length === 1 ||
              (this.#inEntryRow && this.#stack.length === 3),
          );
          return;
        }
        this.#failed = true;
        return;
      case SLOT_COLON:
        if (code === 0x3a) {
          this.#slot = SLOT_VALUE;
          return;
        }
        this.#failed = true;
        return;
      case SLOT_VALUE_OR_END:
        if (code === 0x5d) {
          this.#closeArray();
          return;
        }
        this.#startValue(code);
        return;
      case SLOT_VALUE:
        this.#startValue(code);
        return;
      case SLOT_AFTER_VALUE: {
        if (this.#stack.length === 0) {
          this.#failed = true;
          return;
        }
        const top = this.#stack[this.#stack.length - 1];
        if (!top) {
          if (code === 0x2c) {
            this.#slot = SLOT_KEY;
            return;
          }
          if (code === 0x7d) {
            this.#closeObject();
            return;
          }
          this.#failed = true;
          return;
        }
        if (code === 0x2c) {
          this.#slot = SLOT_VALUE;
          return;
        }
        if (code === 0x5d) {
          this.#closeArray();
          return;
        }
        this.#failed = true;
        return;
      }
    }
  }

  #startString(isKey: boolean, capture: boolean): void {
    this.#token = TOKEN_STRING;
    this.#stringIsKey = isKey;
    this.#stringCapture = capture;
    this.#stringOverflow = false;
    this.#stringValue = '';
    this.#stringEscaped = false;
    this.#unicodeRemaining = 0;
    this.#unicodeCodeUnit = 0;
  }

  #startValue(code: number): void {
    const atRootProp = this.#stack.length === 1;
    const atEntriesElement = this.#inEntriesArray && this.#stack.length === 2;
    const atRowProp = this.#inEntryRow && this.#stack.length === 3;

    if (code === 0x7b) {
      if (this.#stack.length >= MAX_WORK_ENTRIES_JSON_DEPTH) {
        this.#failed = true;
        return;
      }
      if (atRootProp) {
        this.#noteRootPropertyNonScalar(false);
      } else if (atEntriesElement) {
        this.#inEntryRow = true;
        this.#rowKey = null;
        this.#rowIdState = ROW_ID_MISSING;
        this.#rowIdValue = null;
        this.#rowCreatedAtValid = false;
        this.#rowCreatedAtValue = '';
        this.#rowTitleValid = true;
      } else if (atRowProp) {
        this.#noteRowPropertyNonString();
      }
      this.#stack.push(false);
      this.#slot = SLOT_KEY_OR_END;
      return;
    }
    if (code === 0x5b) {
      if (this.#stack.length >= MAX_WORK_ENTRIES_JSON_DEPTH) {
        this.#failed = true;
        return;
      }
      if (atRootProp) {
        this.#noteRootPropertyNonScalar(true);
      } else if (atEntriesElement) {
        this.#complete = false;
      } else if (atRowProp) {
        this.#noteRowPropertyNonString();
      }
      this.#stack.push(true);
      this.#slot = SLOT_VALUE_OR_END;
      return;
    }
    if (atEntriesElement) {
      this.#complete = false;
    }
    if (code === 0x22) {
      this.#startString(
        false,
        atRowProp &&
          (this.#rowKey === 'id' ||
            (this.#captureCreatedAt && this.#rowKey === 'createdAt')),
      );
      return;
    }
    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
      this.#token = TOKEN_NUMBER;
      this.#numberCapture = atRootProp && this.#rootKey === 'version';
      this.#numberOverflow = false;
      this.#numberValue = '';
      if (code === 0x2d) {
        this.#numberState = NUM_MINUS;
        this.#appendNumberChar('-');
      } else if (code === 0x30) {
        this.#numberState = NUM_ZERO;
        this.#appendNumberChar('0');
      } else {
        this.#numberState = NUM_INT;
        this.#appendNumberChar(String.fromCharCode(code));
      }
      return;
    }
    const literal =
      code === 0x74
        ? 'true'
        : code === 0x66
          ? 'false'
          : code === 0x6e
            ? 'null'
            : null;
    if (literal === null) {
      this.#failed = true;
      return;
    }
    this.#token = TOKEN_LITERAL;
    this.#literalExpected = literal;
    this.#literalIndex = 1;
  }

  #noteRootPropertyNonScalar(isArray: boolean): void {
    if (this.#rootKey === 'version') {
      this.#versionValid = false;
    } else if (this.#rootKey === 'entries') {
      this.#entriesSeen = true;
      this.#entriesIsArray = isArray;
      this.#inEntriesArray = isArray;
      this.#resetEntriesState();
    }
  }

  #noteRowPropertyNonString(): void {
    if (this.#rowKey === 'id') {
      this.#rowIdState = ROW_ID_INVALID;
      this.#rowIdValue = null;
    } else if (this.#rowKey === 'createdAt') {
      this.#rowCreatedAtValid = false;
      this.#rowCreatedAtValue = '';
    } else if (this.#rowKey === 'title') {
      this.#rowTitleValid = false;
    }
  }

  #onScalarValueComplete(
    kind: typeof TOKEN_STRING | typeof TOKEN_NUMBER | typeof TOKEN_LITERAL,
  ): void {
    if (this.#stack.length === 1) {
      if (this.#rootKey === 'version') {
        this.#versionValid =
          kind === TOKEN_NUMBER &&
          !this.#numberOverflow &&
          Number(this.#numberValue) === 1;
      } else if (this.#rootKey === 'entries') {
        this.#entriesSeen = true;
        this.#entriesIsArray = false;
        this.#inEntriesArray = false;
        this.#resetEntriesState();
      }
      return;
    }
    if (this.#inEntryRow && this.#stack.length === 3) {
      if (this.#rowKey === 'id') {
        if (kind === TOKEN_STRING && !this.#stringOverflow) {
          this.#rowIdState = ROW_ID_STRING;
          this.#rowIdValue = this.#stringValue;
        } else {
          this.#rowIdState = ROW_ID_INVALID;
          this.#rowIdValue = null;
        }
      } else if (this.#rowKey === 'createdAt') {
        this.#rowCreatedAtValid = kind === TOKEN_STRING;
        this.#rowCreatedAtValue =
          kind === TOKEN_STRING && !this.#stringOverflow
            ? this.#stringValue
            : '';
      } else if (this.#rowKey === 'title') {
        this.#rowTitleValid = kind === TOKEN_STRING;
      }
    }
  }

  #closeObject(): void {
    if (this.#inEntryRow && this.#stack.length === 3) {
      this.#inEntryRow = false;
      const rowId = this.#rowIdValue;
      const isValidRow =
        this.#rowIdState === ROW_ID_STRING &&
        rowId !== null &&
        SAFE_WORK_ENTRY_ID.test(rowId) &&
        this.#rowCreatedAtValid &&
        this.#rowTitleValid;
      if (isValidRow && rowId !== null) {
        if (rowId === this.#targetId) {
          this.#matchedValid = true;
          this.#matchedCreatedAt = this.#rowCreatedAtValue;
        }
        if (this.#collectEntries) {
          if (!this.#collectedOverflow) {
            const rowBytes =
              (rowId.length + this.#rowCreatedAtValue.length) * 2 +
              WORK_ENTRY_ID_CACHE_OVERHEAD_BYTES * 2;
            if (this.#collectedBytes + rowBytes > this.#maxCollectedBytes) {
              this.#collectedOverflow = true;
              this.#collectedEntries.length = 0;
              this.#collectedById.clear();
              this.#collectedBytes = 0;
            } else {
              this.#collectedEntries.push({
                id: rowId,
                createdAt: this.#rowCreatedAtValue,
              });
              this.#collectedById.set(rowId, this.#rowCreatedAtValue);
              this.#collectedBytes += rowBytes;
            }
          }
        } else if (
          this.#collectValidIds &&
          !this.#idsCapped &&
          !this.#validIds.has(rowId)
        ) {
          const idBytes = rowId.length * 2 + WORK_ENTRY_ID_CACHE_OVERHEAD_BYTES;
          if (
            this.#validIds.size >= MAX_CACHED_WORK_ENTRY_IDS ||
            this.#validIdsBytes + idBytes > MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES
          ) {
            this.#idsCapped = true;
            this.#validIds.clear();
            this.#validIdsBytes = 0;
          } else {
            this.#validIds.add(rowId);
            this.#validIdsBytes += idBytes;
          }
        }
      } else {
        if (this.#rowIdState === ROW_ID_STRING && rowId === this.#targetId) {
          this.#sawInvalidTargetId = true;
        }
        this.#complete = false;
      }
    }
    this.#stack.pop();
    this.#slot = SLOT_AFTER_VALUE;
  }

  #closeArray(): void {
    if (this.#inEntriesArray && this.#stack.length === 2) {
      this.#inEntriesArray = false;
    }
    this.#stack.pop();
    this.#slot = SLOT_AFTER_VALUE;
  }
}
