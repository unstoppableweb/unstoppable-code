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

export class CodeGraphSnapshotVersionError extends Error {
  public constructor(expected: number, actual: unknown) {
    super(
      `Unsupported code-graph snapshot schemaVersion ${JSON.stringify(actual)} ` +
        `(expected ${expected}).`,
    );
    this.name = 'CodeGraphSnapshotVersionError';
  }
}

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
