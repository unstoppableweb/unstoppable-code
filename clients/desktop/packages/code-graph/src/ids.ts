import { createHash } from 'node:crypto';

export function canonicalRelativePath(relativePath: string): string {
  let normalized = relativePath.replace(/\\/g, '/').normalize('NFC');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

export function fileQualifiedName(relativePath: string): string {
  return canonicalRelativePath(relativePath);
}

export function canonicalQualifiedName(qualifiedName: string): string {
  const separatorIndex = qualifiedName.indexOf('::');
  if (separatorIndex === -1) {
    return canonicalRelativePath(qualifiedName);
  }
  const pathHead = qualifiedName.slice(0, separatorIndex);
  const memberPath = qualifiedName.slice(separatorIndex + 2);
  return `${canonicalRelativePath(pathHead)}::${memberPath}`;
}

export function symbolQualifiedName(
  relativePath: string,
  ancestors: readonly string[],
  name: string,
): string {
  const memberPath = [...ancestors, name].join('.');
  return `${canonicalRelativePath(relativePath)}::${memberPath}`;
}

function rawHash(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part);
    hash.update('\n');
  }
  return hash.digest('hex').slice(0, 32);
}

function hashedId(prefix: string, parts: readonly string[]): string {
  return `${prefix}_${rawHash(parts)}`;
}

export function repositoryRowId(repoId: string): string {
  return hashedId('repo', [repoId]);
}

export function fileRowId(repoId: string, relativePath: string): string {
  return hashedId('file', [repoId, canonicalRelativePath(relativePath)]);
}

export function symbolRowId(repoId: string, qualifiedName: string): string {
  return hashedId('sym', [repoId, qualifiedName]);
}

export function edgeRowId(input: {
  repoId: string;
  kind: string;
  sourceId: string;
  target: string;
  line: number | null;
}): string {
  return hashedId('edge', [
    input.repoId,
    input.kind,
    input.sourceId,
    input.target,
    input.line === null ? '' : String(input.line),
  ]);
}

export function communityFingerprint(
  sortedMemberSymbolIds: readonly string[],
): string {
  return rawHash(sortedMemberSymbolIds);
}

export function communityRowId(fingerprint: string): string {
  return `com_${fingerprint}`;
}

export function flowRowId(repoId: string, entrySymbolId: string): string {
  return hashedId('flow', [repoId, entrySymbolId]);
}
