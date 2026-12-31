import {
  MEMORY_SYNC_LIMITS,
  type MemoryConflictReason,
} from '@canopy/protocol/memory-sync';
import { diff3Merge } from 'node-diff3';

export const MEMORY_DOCUMENT_MERGE_MAX_BYTES =
  MEMORY_SYNC_LIMITS.documentMaxBytes;

export const MEMORY_DOCUMENT_MERGE_MAX_LINES = 20_000;

export const MEMORY_DOCUMENT_MERGE_MAX_WORK = 100_000_000;

export type MemoryDocumentMerge =
  | { kind: 'theirs' }
  | { kind: 'ours' }
  | { kind: 'same' }
  | { kind: 'merged'; content: string }
  | { kind: 'conflict'; reason: MemoryConflictReason };

export type MemoryDocumentMergePlan =
  | { kind: 'decided'; merge: MemoryDocumentMerge }
  | { kind: 'diff'; work: number };

export function normalizeMemoryDocumentContent(content: string): string {
  return content.replace(/\r\n?/g, '\n').replace(/\0/g, '');
}

function normalizeSide(side: string | null): string | null {
  return side === null ? null : normalizeMemoryDocumentContent(side);
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function lineTokens(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function lineDiffWork(
  base: readonly string[],
  side: readonly string[],
): number {
  const counts = new Map<string, number>();
  for (const line of side) counts.set(line, (counts.get(line) ?? 0) + 1);
  let pairs = 0;
  for (const line of base) pairs += counts.get(line) ?? 0;
  return (
    pairs * (Math.min(base.length, side.length) + 1) + base.length + side.length
  );
}

type Prepared =
  | { kind: 'decided'; merge: MemoryDocumentMerge }
  | { kind: 'diff'; work: number; lines: [string[], string[], string[]] };

function prepare(
  rawBase: string | null,
  rawOurs: string | null,
  rawTheirs: string | null,
): Prepared {
  const decided = (merge: MemoryDocumentMerge): Prepared => ({
    kind: 'decided',
    merge,
  });
  const conflict = (reason: MemoryConflictReason): Prepared =>
    decided({ kind: 'conflict', reason });
  const base = normalizeSide(rawBase);
  const ours = normalizeSide(rawOurs);
  const theirs = normalizeSide(rawTheirs);
  if (ours === base) return decided({ kind: 'theirs' });
  if (theirs === base) return decided({ kind: 'ours' });
  if (ours === theirs) return decided({ kind: 'same' });
  if (ours === null || theirs === null) return conflict('overlap');
  const sides = [base ?? '', ours, theirs];
  if (sides.some((side) => utf8Bytes(side) > MEMORY_DOCUMENT_MERGE_MAX_BYTES)) {
    return conflict('too_large');
  }
  const lines: [string[], string[], string[]] = [
    lineTokens(base ?? ''),
    lineTokens(ours),
    lineTokens(theirs),
  ];
  if (lines.some((side) => side.length > MEMORY_DOCUMENT_MERGE_MAX_LINES)) {
    return conflict('too_large');
  }
  const work =
    lineDiffWork(lines[0], lines[1]) + lineDiffWork(lines[0], lines[2]);
  if (work > MEMORY_DOCUMENT_MERGE_MAX_WORK) return conflict('too_costly');
  return { kind: 'diff', work, lines };
}

export function planMemoryDocumentMerge(
  base: string | null,
  ours: string | null,
  theirs: string | null,
): MemoryDocumentMergePlan {
  const prepared = prepare(base, ours, theirs);
  return prepared.kind === 'decided'
    ? prepared
    : { kind: 'diff', work: prepared.work };
}

export function mergeMemoryDocument(
  base: string | null,
  ours: string | null,
  theirs: string | null,
): MemoryDocumentMerge {
  const prepared = prepare(base, ours, theirs);
  if (prepared.kind === 'decided') return prepared.merge;
  const [baseLines, ourLines, theirLines] = prepared.lines;
  const merged: string[] = [];
  for (const region of diff3Merge(ourLines, baseLines, theirLines)) {
    if (region.conflict !== undefined) {
      return { kind: 'conflict', reason: 'overlap' };
    }
    merged.push((region.ok ?? []).join(''));
  }
  const content = merged.join('');
  if (utf8Bytes(content) > MEMORY_DOCUMENT_MERGE_MAX_BYTES) {
    return { kind: 'conflict', reason: 'too_large' };
  }
  return { kind: 'merged', content };
}
