import { stat } from 'node:fs/promises';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  getCanonicalCanopyToolKey,
  isCodeGraphInjectedToolKey,
} from '../../lib/canopy-injected-tools';
import {
  isBroadGlobCall,
  isBroadGrepCall,
  scanShellSearches,
  sourceSearchScope,
} from './code-graph-search-scan';

const getContextToolName =
  CANOPY_INJECTED_TOOL_REGISTRY.get_code_graph_context.claudeToolName;
const queryToolName =
  CANOPY_INJECTED_TOOL_REGISTRY.query_code_graph.claudeToolName;
const searchToolName =
  CANOPY_INJECTED_TOOL_REGISTRY.search_code_graph.claudeToolName;

const GRAPH_STEP = `call ${getContextToolName}, then ${queryToolName} or ${searchToolName}`;
const MAX_QUOTED_SEARCH_CHARS = 200;

export const CLAUDE_CODE_GRAPH_STEERING_CONTEXT = `A code graph exists for this worktree. Before a broad search across source directories (recursive grep or rg, git grep, find, Grep, Glob), ${GRAPH_STEP}. Reading a file, searching files you name, and looking in docs or config need no graph step. Apply this workflow in subagents too.`;

export interface ClaudeCodeGraphPreToolUseInput {
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
  graphAvailable: boolean;
  customSourceExtensions?: readonly string[];
}

export interface ClaudeCodeGraphSearchSteering {
  denial: string;
  advice: string;
  blocks: boolean;
}

const UNUSABLE_PATH_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'ELOOP',
  'ENAMETOOLONG',
  'ENOENT',
  'ENOTDIR',
  'EPERM',
  'ERR_INVALID_ARG_VALUE',
]);

async function isDirectory(filePath: string): Promise<boolean | undefined> {
  try {
    return (await stat(filePath)).isDirectory();
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string' &&
      UNUSABLE_PATH_CODES.has(error.code)
    )
      return undefined;
    throw error;
  }
}

function stringField(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

export function isClaudeCodeGraphToolName(toolName: string): boolean {
  const key = getCanonicalCanopyToolKey(toolName);
  return key !== null && isCodeGraphInjectedToolKey(key);
}

export function isClaudeCodeGraphBuildToolName(toolName: string): boolean {
  return getCanonicalCanopyToolKey(toolName) === 'build_or_update_code_graph';
}

export function isClaudeCodeGraphPostToolUse(
  hookEventName: string,
  toolName: unknown,
): boolean {
  return (
    hookEventName === 'PostToolUse' &&
    typeof toolName === 'string' &&
    isClaudeCodeGraphToolName(toolName)
  );
}

function steering(
  search: string,
  otherWork: boolean,
  nothingRan: string,
): ClaudeCodeGraphSearchSteering {
  return {
    denial: `Blocked: ${search} searches source directories broadly, and this worktree has a code graph. ${nothingRan} First ${GRAPH_STEP}. If the graph does not answer the question, repeat the search: this block happens once per chat. Reading a file and searching files you name are never blocked.`,
    advice: `Not blocked: ${search} searches source directories broadly, and this worktree has a code graph. For the next structural question, ${GRAPH_STEP} before searching directories. Reading a file and searching files you name need no graph step.`,
    blocks: !otherWork,
  };
}

function searchSteering(
  {
    toolName,
    toolInput,
    cwd,
    customSourceExtensions,
  }: ClaudeCodeGraphPreToolUseInput,
  directoryAt: (filePath: string) => boolean | undefined,
): ClaudeCodeGraphSearchSteering | undefined {
  const scope = sourceSearchScope(cwd, directoryAt, customSourceExtensions);
  if (toolName === 'Grep' || toolName === 'Glob') {
    const searchPath = stringField(toolInput, 'path');
    const broad =
      toolName === 'Grep'
        ? isBroadGrepCall(
            {
              path: searchPath,
              glob: stringField(toolInput, 'glob'),
              type: stringField(toolInput, 'type'),
            },
            scope,
          )
        : isBroadGlobCall(
            { path: searchPath, pattern: stringField(toolInput, 'pattern') },
            scope,
          );
    return broad
      ? steering(`this ${toolName} call`, false, 'It did not run.')
      : undefined;
  }
  if (toolName !== 'Bash') return undefined;
  const { broadSearch, otherWork } = scanShellSearches(
    stringField(toolInput, 'command') ?? '',
    scope,
  );
  if (broadSearch === undefined) return undefined;
  const quoted =
    broadSearch.length > MAX_QUOTED_SEARCH_CHARS
      ? `${broadSearch.slice(0, MAX_QUOTED_SEARCH_CHARS)}...`
      : broadSearch;
  return steering(`\`${quoted}\``, otherWork, 'Nothing in this command ran.');
}

export async function buildClaudeCodeGraphPreToolUseContext(
  input: ClaudeCodeGraphPreToolUseInput,
): Promise<ClaudeCodeGraphSearchSteering | undefined> {
  if (!input.graphAvailable) return undefined;
  const directories = new Map<string, boolean | undefined>();
  for (;;) {
    const unread = new Set<string>();
    const steered = searchSteering(input, (filePath) => {
      if (!directories.has(filePath)) unread.add(filePath);
      return directories.get(filePath);
    });
    if (unread.size === 0) return steered;
    await Promise.all(
      Array.from(unread, async (filePath) => {
        directories.set(filePath, await isDirectory(filePath));
      }),
    );
  }
}
