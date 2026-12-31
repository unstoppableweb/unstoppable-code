import type { Node, Tree } from 'web-tree-sitter';
import type {
  CodeGraphEdgeRecord,
  CodeGraphSymbolRecord,
} from '../types/code-graph';
import { edgeRowId, fileQualifiedName, symbolRowId } from '../ids';

const MARKER_PATTERN = /\b(NOTE|WHY|HACK|TODO|FIXME):/;

export const RATIONALE_MAX_PER_FILE = 100;

const FOLLOWING_DEFINITION_LINE_WINDOW = 3;

const MAX_SIGNATURE_LENGTH = 200;

export interface ExtractRationaleInput {
  tree: Tree;
  source: string;
  repoId: string;
  relativePath: string;
  fileId: string;
  fileSymbolId: string;
  definitions: readonly CodeGraphSymbolRecord[];
}

export interface ExtractRationaleResult {
  symbols: CodeGraphSymbolRecord[];
  edges: CodeGraphEdgeRecord[];
  truncatedFacts: number;
}

const GENERATED_DIR_PATTERN = /(^|\/)(dist|out|build|generated)\//;

export function isRationaleExcludedPath(
  relativePath: string,
  isTestFile: boolean,
): boolean {
  return isTestFile || GENERATED_DIR_PATTERN.test(relativePath);
}

interface RawRationaleComment {
  marker: string;
  line: number;
  column: number;
  byteStart: number;
  byteEnd: number;
  signature: string;
}

function cleanSignatureLine(raw: string): string {
  const firstLine = raw.split('\n', 1)[0] ?? '';
  const withoutBlockClose = firstLine.replace(/\*+\/\s*$/, '');
  const withoutLeadingPunctuation = withoutBlockClose.replace(/^[\s*/]+/, '');
  return withoutLeadingPunctuation.trim().slice(0, MAX_SIGNATURE_LENGTH);
}

function firstRationaleComment(node: Node): RawRationaleComment | null {
  const text = node.text;
  const match = MARKER_PATTERN.exec(text);
  if (match === null) {
    return null;
  }
  const marker = match[1];
  const matchIndex = match.index;
  const textBeforeMatch = text.slice(0, matchIndex);
  const lastNewlineBeforeMatch = textBeforeMatch.lastIndexOf('\n');
  const linesBeforeMatch = textBeforeMatch.split('\n').length - 1;
  const line = node.startPosition.row + 1 + linesBeforeMatch;
  const column =
    lastNewlineBeforeMatch === -1
      ? node.startPosition.column + matchIndex
      : matchIndex - lastNewlineBeforeMatch - 1;
  const afterMarker = text.slice(matchIndex + marker.length + 1);
  return {
    marker,
    line,
    column,
    byteStart: node.startIndex,
    byteEnd: node.endIndex,
    signature: cleanSignatureLine(afterMarker),
  };
}

function resolveTargetSymbolId(
  definitions: readonly CodeGraphSymbolRecord[],
  fileSymbolId: string,
  line: number,
): string {
  let containing: CodeGraphSymbolRecord | null = null;
  for (const definition of definitions) {
    if (definition.lineStart <= line && line <= definition.lineEnd) {
      if (containing === null || definition.byteStart >= containing.byteStart) {
        containing = definition;
      }
    }
  }
  if (containing !== null) {
    return containing.id;
  }

  let nearestFollowing: CodeGraphSymbolRecord | null = null;
  for (const definition of definitions) {
    const distance = definition.lineStart - line;
    if (distance > 0 && distance <= FOLLOWING_DEFINITION_LINE_WINDOW) {
      if (
        nearestFollowing === null ||
        definition.lineStart < nearestFollowing.lineStart
      ) {
        nearestFollowing = definition;
      }
    }
  }
  if (nearestFollowing !== null) {
    return nearestFollowing.id;
  }

  return fileSymbolId;
}

export function extractRationale(
  input: ExtractRationaleInput,
): ExtractRationaleResult {
  const relativePath = input.relativePath;
  const comments = input.tree.rootNode.descendantsOfType('comment');
  const collected: RawRationaleComment[] = [];
  for (const comment of comments) {
    const rationale = firstRationaleComment(comment);
    if (rationale !== null) {
      collected.push(rationale);
    }
  }

  const truncatedFacts = Math.max(0, collected.length - RATIONALE_MAX_PER_FILE);
  const retained = collected.slice(0, RATIONALE_MAX_PER_FILE);

  const symbols: CodeGraphSymbolRecord[] = [];
  const edges: CodeGraphEdgeRecord[] = [];
  const seenLines = new Set<number>();
  for (const rationale of retained) {
    const qualifiedName = seenLines.has(rationale.line)
      ? `${fileQualifiedName(relativePath)}::rationale.L${rationale.line}C${rationale.column}`
      : `${fileQualifiedName(relativePath)}::rationale.L${rationale.line}`;
    seenLines.add(rationale.line);
    const symbol: CodeGraphSymbolRecord = {
      id: symbolRowId(input.repoId, qualifiedName),
      repositoryId: input.repoId,
      fileId: input.fileId,
      kind: 'rationale',
      name: rationale.marker,
      qualifiedName,
      parentSymbolId: null,
      lineStart: rationale.line,
      lineEnd: rationale.line,
      byteStart: rationale.byteStart,
      byteEnd: rationale.byteEnd,
      signature: rationale.signature,
      exported: false,
      isTest: false,
      extra: {},
    };
    symbols.push(symbol);

    const targetSymbolId = resolveTargetSymbolId(
      input.definitions,
      input.fileSymbolId,
      rationale.line,
    );
    edges.push({
      id: edgeRowId({
        repoId: input.repoId,
        kind: 'RATIONALE_FOR',
        sourceId: symbol.id,
        target: targetSymbolId,
        line: rationale.line,
      }),
      repositoryId: input.repoId,
      kind: 'RATIONALE_FOR',
      sourceSymbolId: symbol.id,
      targetSymbolId,
      sourceFileId: input.fileId,
      targetRef: null,
      line: rationale.line,
      confidenceTier: 'EXTRACTED',
      confidenceScore: 1.0,
      resolverId: null,
      evidence: {},
    });
  }

  return { symbols, edges, truncatedFacts };
}
