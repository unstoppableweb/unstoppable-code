import type { MemoryImportSourceTool } from './input-budget';

export interface MemoryConsolidationHashFile {
  fileKey: string;
  content: string;
}

export interface MemoryConsolidationHashImport {
  fileKey: string;
  fileHash: string;
  sourceTool?: MemoryImportSourceTool;
  repo?: string;
  modified?: string;
}

export function memoryConsolidationInputHashParts(input: {
  memoryMd: string;
  files: readonly MemoryConsolidationHashFile[];
  imports: readonly MemoryConsolidationHashImport[];
  unresolvedLinks?: readonly { source: string; target: string }[];
}): string[] {
  const parts = ['MEMORY.md\0', input.memoryMd];
  const byKey = (
    left: { fileKey: string },
    right: { fileKey: string },
  ): number => left.fileKey.localeCompare(right.fileKey);
  for (const file of [...input.files].sort(byKey)) {
    parts.push('\0', file.fileKey, '\0', file.content);
  }
  for (const material of [...input.imports].sort(byKey)) {
    parts.push(
      '\0import-ledger\0',
      material.fileKey,
      '\0',
      material.fileHash,
      '\0',
    );
    if (material.sourceTool) parts.push(material.sourceTool, '\0');
    parts.push(material.repo ?? '', '\0', material.modified ?? '');
  }
  if (input.unresolvedLinks && input.unresolvedLinks.length > 0) {
    parts.push(
      '\0link-retries\0',
      JSON.stringify(
        input.unresolvedLinks.map(({ source, target }) => [source, target]),
      ),
    );
  }
  return parts;
}
