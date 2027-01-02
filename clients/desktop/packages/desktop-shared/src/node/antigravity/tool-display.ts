function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PATH_KEYS = ['Path', 'TargetFile', 'AbsolutePath'] as const;

function nativePath(input: Record<string, unknown>): string | undefined {
  for (const key of PATH_KEYS) {
    const path = input[key];
    if (typeof path === 'string' && path.length > 0) return path;
  }
  return undefined;
}

export interface AntigravityToolRoutes {
  canonicalNameFor(
    server: string,
    tool: string,
  ): { server: string; tool: string } | undefined;
}

type NativeTool = 'Read' | 'Write' | 'Bash';

const NATIVE_BY_KIND: ReadonlyMap<string, NativeTool> = new Map([
  ['read', 'Read'],
  ['edit', 'Write'],
  ['execute', 'Bash'],
]);

const NATIVE_BY_TITLE: ReadonlyMap<string, NativeTool> = new Map([
  ['read_file', 'Read'],
  ['write_file', 'Write'],
  ['run_command', 'Bash'],
]);

function nativeDisplay(
  native: NativeTool,
  input: Record<string, unknown>,
): { name: string; input: unknown } | undefined {
  if (native === 'Bash')
    return typeof input.CommandLine === 'string'
      ? { name: 'Bash', input: { command: input.CommandLine } }
      : undefined;
  const path = nativePath(input);
  if (path === undefined) return undefined;
  if (native === 'Read') return { name: 'Read', input: { file_path: path } };
  return {
    name: 'Write',
    input: {
      file_path: path,
      ...(typeof input.Content === 'string' ? { content: input.Content } : {}),
    },
  };
}

function extractAntigravityMcpQualifiedName(name: string): string | undefined {
  if (name.startsWith('mcp_')) return name.slice('mcp_'.length);
  if (name.startsWith('Run mcp_')) return name.slice('Run mcp_'.length);
  return undefined;
}

export function antigravityToolDisplay(
  tool: { name: string; input: unknown; kind?: string },
  routes: AntigravityToolRoutes,
): { name: string; input: unknown } {
  const { name, input, kind } = tool;
  const qualified = extractAntigravityMcpQualifiedName(name);
  if (isRecord(input) && qualified === undefined) {
    const byKind = kind === undefined ? undefined : NATIVE_BY_KIND.get(kind);
    const byTitle = NATIVE_BY_TITLE.get(name);
    const display =
      (byKind && nativeDisplay(byKind, input)) ??
      (byTitle && nativeDisplay(byTitle, input));
    if (display) return display;
  }
  if (qualified !== undefined) {
    let match: { server: string; tool: string } | undefined;
    let matches = 0;
    for (
      let split = qualified.indexOf('_');
      split > 0;
      split = qualified.indexOf('_', split + 1)
    ) {
      const toolName = qualified.slice(split + 1);
      if (!toolName) break;
      const canonical = routes.canonicalNameFor(
        qualified.slice(0, split),
        toolName,
      );
      if (canonical) {
        match = canonical;
        matches += 1;
      }
    }
    if (match && matches === 1)
      return { name: `mcp__${match.server}__${match.tool}`, input };
  }
  return { name, input };
}
