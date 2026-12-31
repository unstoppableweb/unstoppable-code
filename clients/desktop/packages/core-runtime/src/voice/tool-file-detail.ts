interface ProjectedPath {
  anchor: string;
  parts: string[];
  windows: boolean;
  escaped: boolean;
}

function parsePath(value: string): ProjectedPath {
  const path = value.trim().replace(/\\/g, '/');
  const drive = /^[a-z]:\//i.exec(path)?.[0];
  const windows = Boolean(drive) || path.startsWith('//');
  const anchor = drive?.toLowerCase() ?? (path.startsWith('/') ? '/' : '');
  const parts: string[] = [];
  let escaped = false;
  for (const part of path.slice(drive?.length ?? 0).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length) parts.pop();
      else escaped = true;
    } else parts.push(part);
  }
  return { anchor, parts, windows, escaped };
}

function projectPath(value: string, worktreePath?: string): string | undefined {
  if (
    /^[a-z][a-z\d+.-]*:/i.test(value.trim()) &&
    !/^[a-z]:[/\\]/i.test(value.trim())
  )
    return undefined;
  const path = parsePath(value);
  if (!path.parts.length || path.parts.some((part) => part.includes(':')))
    return undefined;
  let parts = path.parts;
  if (path.anchor) {
    const root = worktreePath ? parsePath(worktreePath) : undefined;
    const same = (a: string, b: string): boolean =>
      path.windows ? a.toLowerCase() === b.toLowerCase() : a === b;
    const contained =
      root?.anchor === path.anchor &&
      root.windows === path.windows &&
      root.parts.every((part, index) => same(part, path.parts[index] ?? ''));
    parts =
      contained && root
        ? path.parts.slice(root.parts.length)
        : path.parts.slice(-1);
  } else if (path.escaped || value.trim().startsWith('~')) {
    parts = path.parts.slice(-1);
  }
  const detail = parts.join('/').replace(/\s+/g, ' ').trim();
  if (!detail) return undefined;
  return detail.length > 80 ? `${detail.slice(0, 79)}…` : detail;
}

export function toolFileDetail(
  input: unknown,
  worktreePath?: string,
): string | undefined {
  let value: unknown = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const field: unknown = Reflect.get(value, key);
    if (typeof field === 'string' && field.trim())
      return projectPath(field, worktreePath);
  }
  return undefined;
}
