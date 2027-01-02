import { IMPORTS_INPUT_BUDGET_BYTES } from './limits';
import { utf8ByteLength } from './text';

export function logicalClaudeMemorySourcePath(sourcePath: string): string {
  const normalizedPath = sourcePath.replace(/\\/g, '/');
  const memorySegment = '/memory/';
  const memoryIndex = normalizedPath.lastIndexOf(memorySegment);
  if (memoryIndex !== -1) {
    const relativePath = normalizedPath.slice(
      memoryIndex + memorySegment.length,
    );
    if (relativePath.length > 0) {
      return `claude-code-memory/${relativePath}`;
    }
  }
  const basenameIndex = normalizedPath.lastIndexOf('/');
  return normalizedPath.slice(basenameIndex + 1);
}

export function logicalCodexMemorySourcePath(sourcePath: string): string {
  const normalizedPath = sourcePath.replace(/\\/g, '/');
  const basenameIndex = normalizedPath.lastIndexOf('/');
  return `codex-memory/${normalizedPath.slice(basenameIndex + 1)}`;
}

export type MemoryImportSourceTool = 'claude-code' | 'codex';

export function logicalMemorySourcePath(
  sourceTool: MemoryImportSourceTool,
  sourcePath: string,
): string {
  return sourceTool === 'codex'
    ? logicalCodexMemorySourcePath(sourcePath)
    : logicalClaudeMemorySourcePath(sourcePath);
}

export interface PromptEntryImportMetadata {
  sourceTool: MemoryImportSourceTool;
  originalPath: string;
  sourceFilename: string;
  repo?: string;
  modified: string;
}

export interface PromptEntryFile {
  filename: string;
  content: string;
  importMetadata?: PromptEntryImportMetadata;
}

export function promptInputEntry(file: PromptEntryFile): {
  filename: string;
  content: string;
  source_tool?: MemoryImportSourceTool;
  original_path?: string;
  repo?: string;
  modified?: string;
} {
  const metadata = file.importMetadata;
  if (!metadata) {
    return { filename: file.filename, content: file.content };
  }
  return {
    filename: metadata.sourceFilename,
    source_tool: metadata.sourceTool,
    original_path: metadata.originalPath,
    ...(metadata.repo ? { repo: metadata.repo } : {}),
    modified: metadata.modified,
    content: file.content,
  };
}

export function promptEntryCostBytes(file: PromptEntryFile): number {
  const serialized = JSON.stringify(promptInputEntry(file), null, 2);
  const lines = serialized.split('\n').length;
  return utf8ByteLength(serialized) + 2 * lines + 2;
}

export function promptEntryFitsBudget(
  file: PromptEntryFile,
  budgetBytes: number,
): boolean {
  return promptEntryCostBytes(file) <= budgetBytes;
}

export function importEntryFitsBudget(options: {
  filename: string;
  originalPath: string;
  sourceFilename: string;
  repo?: string;
  modified: string;
  content: string;
  sourceTool?: MemoryImportSourceTool;
}): boolean {
  const file: PromptEntryFile = {
    filename: options.filename,
    content: options.content,
    importMetadata: {
      sourceTool: options.sourceTool ?? 'claude-code',
      originalPath: options.originalPath,
      sourceFilename: options.sourceFilename,
      ...(options.repo ? { repo: options.repo } : {}),
      modified: options.modified,
    },
  };
  return promptEntryCostBytes(file) <= IMPORTS_INPUT_BUDGET_BYTES;
}
