import {
  CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION,
  type CodeGraphSnapshotEdge,
  type CodeGraphSnapshotEnvelope,
  type CodeGraphSnapshotFile,
  type CodeGraphSnapshotGrammar,
  type CodeGraphSnapshotSymbol,
} from '../types/code-graph-tools';
import {
  CODE_GRAPH_CONFIDENCE_TIERS,
  CODE_GRAPH_EDGE_KINDS,
  CODE_GRAPH_PARSE_STATUSES,
  CODE_GRAPH_SYMBOL_KINDS,
} from '../types/code-graph';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Thrown when a snapshot's `schemaVersion` does not match the version this
 * build of Canopy knows how to import. There is deliberately no
 * cross-version migration path yet — schemaVersion 1 is the only version
 * that exists.
 */
export class CodeGraphSnapshotVersionError extends Error {
  public constructor(expected: number, actual: unknown) {
    super(
      `Unsupported code-graph snapshot schemaVersion ${JSON.stringify(actual)} ` +
        `(expected ${expected}).`,
    );
    this.name = 'CodeGraphSnapshotVersionError';
  }
}

// --- Validation (isRecord narrowing; every field checked, no `as` casts) ---

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Snapshot import: "${field}" must be an object.`);
  }
  return value;
}

function requireArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Snapshot import: "${field}" must be an array.`);
  }
  return value;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Snapshot import: "${field}" must be a string.`);
  }
  return value;
}

function requireNullableString(value: unknown, field: string): string | null {
  if (value === null) {
    return null;
  }
  return requireString(value, field);
}

// A snapshot's `relativePath` must stay a repo-relative POSIX path.
// `toFileRecord` reconstructs an absolute path with
// `path.join(rootPath, relativePath)`, so a `..` segment or an absolute value
// (leading `/` or a Windows drive prefix) could escape the import target's
// root. ANY backslash is rejected outright, not just a leading (UNC) one: a
// legit export can never contain one (`canonicalRelativePath` normalizes `\`
// to `/` before paths ever reach the store), and on Windows `path.join`
// treats `\` as a separator — so e.g. `"..\\evil"` would dodge the
// slash-split `..` check below while still traversing out of the root.
function requireSafeRelativePath(value: unknown, field: string): string {
  const relativePath = requireString(value, field);
  if (
    relativePath.length === 0 ||
    relativePath.startsWith('/') ||
    relativePath.includes('\\') ||
    /^[A-Za-z]:/.test(relativePath) ||
    relativePath.split('/').includes('..')
  ) {
    throw new Error(
      `Snapshot import: "${field}" must be a non-empty repo-relative path ` +
        `without ".." segments, backslashes, or an absolute prefix: ` +
        `${JSON.stringify(relativePath)}.`,
    );
  }
  return relativePath;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number') {
    throw new Error(`Snapshot import: "${field}" must be a number.`);
  }
  return value;
}

function requireNullableNumber(value: unknown, field: string): number | null {
  if (value === null) {
    return null;
  }
  return requireNumber(value, field);
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Snapshot import: "${field}" must be a boolean.`);
  }
  return value;
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value === 'string') {
    for (const candidate of allowed) {
      if (candidate === value) {
        return candidate;
      }
    }
  }
  throw new Error(
    `Snapshot import: "${field}" has an invalid value ${JSON.stringify(value)}.`,
  );
}

function parseSnapshotGrammar(
  value: unknown,
  index: number,
): CodeGraphSnapshotGrammar {
  const row = requireRecord(value, `grammars[${index}]`);
  const grammar: CodeGraphSnapshotGrammar = {
    package: requireString(row.package, `grammars[${index}].package`),
    version: requireString(row.version, `grammars[${index}].version`),
  };
  if (typeof row.grammar === 'string') {
    grammar.grammar = row.grammar;
  }
  if (typeof row.built === 'boolean') {
    grammar.built = row.built;
  }
  return grammar;
}

export function parseSnapshotFile(
  value: unknown,
  index: number,
): CodeGraphSnapshotFile {
  const row = requireRecord(value, `files[${index}]`);
  return {
    relativePath: requireSafeRelativePath(
      row.relativePath,
      `files[${index}].relativePath`,
    ),
    language: requireNullableString(row.language, `files[${index}].language`),
    contentHash: requireNullableString(
      row.contentHash,
      `files[${index}].contentHash`,
    ),
    sizeBytes: requireNumber(row.sizeBytes, `files[${index}].sizeBytes`),
    mtimeNs: requireString(row.mtimeNs, `files[${index}].mtimeNs`),
    lineCount: requireNullableNumber(
      row.lineCount,
      `files[${index}].lineCount`,
    ),
    grammarId: requireNullableString(
      row.grammarId,
      `files[${index}].grammarId`,
    ),
    grammarAbi: requireNullableNumber(
      row.grammarAbi,
      `files[${index}].grammarAbi`,
    ),
    parseStatus: requireEnum(
      row.parseStatus,
      CODE_GRAPH_PARSE_STATUSES,
      `files[${index}].parseStatus`,
    ),
    hasErrors: requireBoolean(row.hasErrors, `files[${index}].hasErrors`),
  };
}

export function parseSnapshotSymbol(
  value: unknown,
  index: number,
): CodeGraphSnapshotSymbol {
  const row = requireRecord(value, `symbols[${index}]`);
  return {
    qualifiedName: requireString(
      row.qualifiedName,
      `symbols[${index}].qualifiedName`,
    ),
    kind: requireEnum(
      row.kind,
      CODE_GRAPH_SYMBOL_KINDS,
      `symbols[${index}].kind`,
    ),
    signature: requireNullableString(
      row.signature,
      `symbols[${index}].signature`,
    ),
    filePath: requireString(row.filePath, `symbols[${index}].filePath`),
  };
}

export function parseSnapshotEdge(
  value: unknown,
  index: number,
): CodeGraphSnapshotEdge {
  const row = requireRecord(value, `edges[${index}]`);
  // Deliberately lenient (default to `{}`, never throw): unlike every other
  // field on this shape, `evidence` is a free-form diagnostic bag (see
  // CodeGraphEdgeRecord['evidence']) rather than identity/structural data, so
  // a missing or malformed value degrades gracefully instead of failing the
  // whole import over auxiliary debugging context.
  const evidence = row.evidence;
  return {
    kind: requireEnum(row.kind, CODE_GRAPH_EDGE_KINDS, `edges[${index}].kind`),
    sourceFilePath: requireString(
      row.sourceFilePath,
      `edges[${index}].sourceFilePath`,
    ),
    sourceQualifiedName: requireNullableString(
      row.sourceQualifiedName,
      `edges[${index}].sourceQualifiedName`,
    ),
    targetQualifiedName: requireNullableString(
      row.targetQualifiedName,
      `edges[${index}].targetQualifiedName`,
    ),
    targetRef: requireNullableString(
      row.targetRef,
      `edges[${index}].targetRef`,
    ),
    line: requireNullableNumber(row.line, `edges[${index}].line`),
    confidenceTier: requireEnum(
      row.confidenceTier,
      CODE_GRAPH_CONFIDENCE_TIERS,
      `edges[${index}].confidenceTier`,
    ),
    confidenceScore: requireNumber(
      row.confidenceScore,
      `edges[${index}].confidenceScore`,
    ),
    resolverId: requireNullableString(
      row.resolverId,
      `edges[${index}].resolverId`,
    ),
    evidence: isRecord(evidence) ? evidence : {},
  };
}

/**
 * Validates and narrows a raw parsed-JSON value into a
 * {@link CodeGraphSnapshotEnvelope}. Rejects a wrong/missing `schemaVersion`
 * with the typed {@link CodeGraphSnapshotVersionError}; every other shape
 * problem throws a plain, field-named `Error` via the `require*` helpers
 * above. Also rejects: a `files[].relativePath` that is absolute, contains a
 * `..` segment, or contains any backslash (it would escape the import
 * target's root on reconstruction — see `requireSafeRelativePath`); a
 * symbol/edge that references a file not present in the
 * snapshot's own `files` list; an edge whose non-null source/target
 * qualifiedName is absent from the `symbols` list; and duplicate
 * `files`/`symbols` entries (same relativePath / qualifiedName twice) — a
 * snapshot whose facts don't agree with its own file/symbol lists, or that
 * repeats a unique key a real export can never repeat, is malformed, not just
 * "missing extra detail".
 */
export function parseCodeGraphSnapshotEnvelope(
  raw: unknown,
): CodeGraphSnapshotEnvelope {
  const root = requireRecord(raw, 'snapshot');
  if (root.schemaVersion !== CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION) {
    throw new CodeGraphSnapshotVersionError(
      CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION,
      root.schemaVersion,
    );
  }
  const repository = requireRecord(root.repository, 'repository');
  const grammars = requireArray(root.grammars, 'grammars').map(
    parseSnapshotGrammar,
  );
  const files = requireArray(root.files, 'files').map(parseSnapshotFile);
  const symbols = requireArray(root.symbols, 'symbols').map(
    parseSnapshotSymbol,
  );
  const edges = requireArray(root.edges, 'edges').map(parseSnapshotEdge);

  // Duplicate files/symbols entries are rejected loudly rather than being
  // silently last-write-wins'd by INSERT OR REPLACE at apply time: a real
  // export can never produce them (the operational tables have UNIQUE
  // constraints on exactly these keys — see store/migrations.ts), so their
  // presence means a hand-edited or corrupted snapshot, and they would also
  // silently falsify `applyCodeGraphSnapshot`'s files/symbols counts, which
  // are derived from these array lengths.
  const knownRelativePaths = new Set<string>();
  for (const file of files) {
    if (knownRelativePaths.has(file.relativePath)) {
      throw new Error(
        `Snapshot import: duplicate files entry for "${file.relativePath}".`,
      );
    }
    knownRelativePaths.add(file.relativePath);
  }
  const seenQualifiedNames = new Set<string>();
  for (const symbol of symbols) {
    if (seenQualifiedNames.has(symbol.qualifiedName)) {
      throw new Error(
        `Snapshot import: duplicate symbols entry for "${symbol.qualifiedName}".`,
      );
    }
    seenQualifiedNames.add(symbol.qualifiedName);
    if (!knownRelativePaths.has(symbol.filePath)) {
      throw new Error(
        `Snapshot import: symbol "${symbol.qualifiedName}" references a ` +
          `file not present in the snapshot's files list: "${symbol.filePath}".`,
      );
    }
  }
  for (const edge of edges) {
    if (!knownRelativePaths.has(edge.sourceFilePath)) {
      throw new Error(
        `Snapshot import: an edge references a file not present in the ` +
          `snapshot's files list: "${edge.sourceFilePath}".`,
      );
    }
    // A non-null source/target qualifiedName means the operational edge was
    // bound to a real symbol (see CodeGraphSnapshotEdge). A legit export can
    // only produce a qualifiedName its own symbols list carries (export maps
    // symbol ids through that same listing), so an edge naming a symbol absent
    // from `symbols` is malformed — reject it, consistent with the file-
    // reference check above.
    if (
      edge.sourceQualifiedName !== null &&
      !seenQualifiedNames.has(edge.sourceQualifiedName)
    ) {
      throw new Error(
        `Snapshot import: an edge references a source symbol not present in ` +
          `the snapshot's symbols list: "${edge.sourceQualifiedName}".`,
      );
    }
    if (
      edge.targetQualifiedName !== null &&
      !seenQualifiedNames.has(edge.targetQualifiedName)
    ) {
      throw new Error(
        `Snapshot import: an edge references a target symbol not present in ` +
          `the snapshot's symbols list: "${edge.targetQualifiedName}".`,
      );
    }
  }

  return {
    schemaVersion: CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION,
    generatedAt: requireString(root.generatedAt, 'generatedAt'),
    repository: {
      repoId: requireString(repository.repoId, 'repository.repoId'),
      gitHead: requireNullableString(repository.gitHead, 'repository.gitHead'),
    },
    grammars,
    files,
    symbols,
    edges,
  };
}
