import { isAbsolute } from 'node:path';

function isUsablePath(value: unknown): value is string {
  return (
    typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
  );
}

export function readToolPath(
  input: Record<string, unknown>,
): string | undefined {
  return isUsablePath(input.file_path) ? input.file_path : undefined;
}

export function writeToolInput(
  input: Record<string, unknown>,
): { filePath: string; content: string } | undefined {
  if (!isUsablePath(input.file_path)) return undefined;
  if (typeof input.content !== 'string') return undefined;
  return { filePath: input.file_path, content: input.content };
}

export function shellToolCommand(
  input: Record<string, unknown>,
): string | undefined {
  return typeof input.command === 'string' && input.command.trim()
    ? input.command
    : undefined;
}

function stringInput(
  input: Record<string, unknown>,
  keys: readonly string[],
  optional = false,
): string | undefined {
  let result: string | undefined;
  for (const key of keys) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.includes('\0')) return undefined;
    if (result !== undefined && result !== value) return undefined;
    result = value;
  }
  return result ?? (optional ? '' : undefined);
}

export interface CursorReadToolInput {
  toolName: 'Read' | 'Grep' | 'Glob';
  input: Record<string, unknown>;
  summary: string;
}

export function cursorReadToolInput(
  tool: unknown,
  input: Record<string, unknown>,
): CursorReadToolInput | undefined {
  if (tool === 'List' || tool === 'ReadLints') {
    const filePath = readToolPath(input);
    if (filePath === undefined) return undefined;
    return {
      toolName: 'Read',
      input: { file_path: filePath },
      summary: filePath,
    };
  }
  if (tool !== 'Grep' && tool !== 'Glob') return undefined;
  const pattern = stringInput(
    input,
    tool === 'Glob' ? ['glob_pattern', 'globPattern', 'pattern'] : ['pattern'],
  );
  const searchPath = stringInput(
    input,
    ['file_path', 'path', 'target_directory', 'targetDirectory'],
    true,
  );
  if (
    pattern === undefined ||
    searchPath === undefined ||
    (tool === 'Glob' && !pattern.trim())
  )
    return undefined;
  if (
    tool === 'Grep' &&
    (stringInput(input, ['glob'], true) === undefined ||
      stringInput(input, ['output_mode', 'outputMode'], true) === undefined)
  )
    return undefined;
  return {
    toolName: tool,
    input: {
      ...input,
      pattern,
      path: searchPath || '.',
      file_path: searchPath || '.',
    },
    summary: `${pattern} (${searchPath || '.'})`,
  };
}

export function cursorFetchUrl(
  input: Record<string, unknown>,
): string | undefined {
  const value = stringInput(input, ['url']);
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function cursorWebSearchQuery(
  input: Record<string, unknown>,
): string | undefined {
  const query = stringInput(input, ['search_term', 'searchTerm', 'query']);
  return query?.trim() ? query : undefined;
}
