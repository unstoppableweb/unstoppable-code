import type { Node, Tree } from 'web-tree-sitter';
import type {
  CodeGraphEdgeRecord,
  CodeGraphSymbolRecord,
} from '../types/code-graph';
import { edgeRowId, fileQualifiedName, symbolRowId } from '../ids';

export interface ExtractCanopyPatternsInput {
  tree: Tree;
  source: string;
  repoId: string;
  relativePath: string;
  fileId: string;
  fileSymbolId: string;
  definitions: readonly CodeGraphSymbolRecord[];
}

export interface ExtractCanopyPatternsResult {
  symbols: CodeGraphSymbolRecord[];
  edges: CodeGraphEdgeRecord[];
  truncatedFacts: number;
}

export const IPC_CHANNEL_MAX_PER_FILE = 1000;

const CHANNEL_REGISTRY_NAME_PATTERN = /^[A-Z][A-Z0-9_]*_CHANNELS$/;
const CHANNEL_REGISTRY_MARKER = '_CHANNELS';

const TOOL_REGISTRY_DECLARATION_MARKER = 'CANOPY_INJECTED_TOOL_REGISTRY';
const TOOL_REGISTRY_OBJECT_NAME = 'CANOPY_INJECTED_TOOL_REGISTRY';

function channelRegistryNamesIn(source: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const scan = /export const ([A-Z][A-Z0-9_]*_CHANNELS)\b/g;
  let match = scan.exec(source);
  while (match !== null) {
    const name: string | undefined = match[1];
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
    match = scan.exec(source);
  }
  return names;
}

function unwrapTypeAssertions(node: Node): Node {
  let current = node;
  while (
    current.type === 'as_expression' ||
    current.type === 'satisfies_expression'
  ) {
    const inner: Node | undefined = current.namedChildren[0];
    if (inner === undefined) {
      return current;
    }
    current = inner;
  }
  return current;
}

const TOP_LEVEL_DECLARATOR_WRAPPER_TYPES = new Set([
  'lexical_declaration',
  'variable_declaration',
  'export_statement',
]);

function isTopLevelDeclarator(declarator: Node, root: Node): boolean {
  let current: Node | null = declarator.parent;
  while (current !== null && !current.equals(root)) {
    if (!TOP_LEVEL_DECLARATOR_WRAPPER_TYPES.has(current.type)) {
      return false;
    }
    current = current.parent;
  }
  return current !== null;
}

function namedObjectDeclarationValue(tree: Tree, name: string): Node | null {
  for (const declarator of tree.rootNode.descendantsOfType(
    'variable_declarator',
  )) {
    const nameNode = declarator.childForFieldName('name');
    if (nameNode === null || nameNode.text !== name) {
      continue;
    }
    if (!isTopLevelDeclarator(declarator, tree.rootNode)) {
      continue;
    }
    const valueNode = declarator.childForFieldName('value');
    if (valueNode === null) {
      continue;
    }
    const unwrapped = unwrapTypeAssertions(valueNode);
    if (unwrapped.type === 'object') {
      return unwrapped;
    }
  }
  return null;
}

function stringFragmentText(node: Node): string | null {
  const fragment = node.descendantsOfType('string_fragment')[0];
  return fragment === undefined ? null : fragment.text;
}

interface RawChannelDeclaration {
  key: string;
  line: number;
  byteStart: number;
  byteEnd: number;
  signature: string | null;
}

function collectChannelDeclarations(objectNode: Node): RawChannelDeclaration[] {
  const results: RawChannelDeclaration[] = [];
  for (const pair of objectNode.namedChildren) {
    if (pair.type !== 'pair') {
      continue;
    }
    const keyNode = pair.childForFieldName('key');
    const valueNode = pair.childForFieldName('value');
    if (keyNode === null || valueNode === null || valueNode.type !== 'string') {
      continue;
    }
    results.push({
      key: keyNode.text,
      line: pair.startPosition.row + 1,
      byteStart: pair.startIndex,
      byteEnd: pair.endIndex,
      signature: stringFragmentText(valueNode),
    });
  }
  return results;
}

function extractChannelDeclarations(input: {
  tree: Tree;
  source: string;
  repoId: string;
  relativePath: string;
  fileId: string;
}): { symbols: CodeGraphSymbolRecord[]; truncatedFacts: number } {
  const collected: Array<RawChannelDeclaration & { registry: string }> = [];
  const seenKeys = new Set<string>();
  for (const registry of channelRegistryNamesIn(input.source)) {
    const objectNode = namedObjectDeclarationValue(input.tree, registry);
    if (objectNode === null) {
      continue;
    }
    for (const channel of collectChannelDeclarations(objectNode)) {
      if (seenKeys.has(channel.key)) {
        continue;
      }
      seenKeys.add(channel.key);
      collected.push({ ...channel, registry });
    }
  }
  const truncatedFacts = Math.max(
    0,
    collected.length - IPC_CHANNEL_MAX_PER_FILE,
  );
  const retained = collected.slice(0, IPC_CHANNEL_MAX_PER_FILE);
  const symbols: CodeGraphSymbolRecord[] = retained.map((channel) => {
    const qualifiedName = `${fileQualifiedName(input.relativePath)}::ipc.${channel.key}`;
    return {
      id: symbolRowId(input.repoId, qualifiedName),
      repositoryId: input.repoId,
      fileId: input.fileId,
      kind: 'ipc_channel',
      name: channel.key,
      qualifiedName,
      parentSymbolId: null,
      lineStart: channel.line,
      lineEnd: channel.line,
      byteStart: channel.byteStart,
      byteEnd: channel.byteEnd,
      signature: channel.signature,
      exported: false,
      isTest: false,
      extra: { registry: channel.registry },
    };
  });
  return { symbols, truncatedFacts };
}

interface RawToolRegistryEntry {
  key: string;
  line: number;
  byteStart: number;
  byteEnd: number;
  displayName: string | null;
}

function displayNameOf(entryObject: Node): string | null {
  for (const pair of entryObject.namedChildren) {
    if (pair.type !== 'pair') {
      continue;
    }
    const keyNode = pair.childForFieldName('key');
    if (keyNode === null || keyNode.text !== 'displayName') {
      continue;
    }
    const valueNode = pair.childForFieldName('value');
    if (valueNode === null || valueNode.type !== 'string') {
      return null;
    }
    return stringFragmentText(valueNode);
  }
  return null;
}

function collectToolRegistryEntries(objectNode: Node): RawToolRegistryEntry[] {
  const results: RawToolRegistryEntry[] = [];
  for (const pair of objectNode.namedChildren) {
    if (pair.type !== 'pair') {
      continue;
    }
    const keyNode = pair.childForFieldName('key');
    const valueNode = pair.childForFieldName('value');
    if (keyNode === null || valueNode === null || valueNode.type !== 'object') {
      continue;
    }
    results.push({
      key: keyNode.text,
      line: pair.startPosition.row + 1,
      byteStart: pair.startIndex,
      byteEnd: pair.endIndex,
      displayName: displayNameOf(valueNode),
    });
  }
  return results;
}

function extractToolRegistryDeclarations(input: {
  tree: Tree;
  repoId: string;
  relativePath: string;
  fileId: string;
  fileSymbolId: string;
}): { symbols: CodeGraphSymbolRecord[]; edges: CodeGraphEdgeRecord[] } {
  const objectNode = namedObjectDeclarationValue(
    input.tree,
    TOOL_REGISTRY_OBJECT_NAME,
  );
  if (objectNode === null) {
    return { symbols: [], edges: [] };
  }
  const entries = collectToolRegistryEntries(objectNode);
  const symbols: CodeGraphSymbolRecord[] = [];
  const edges: CodeGraphEdgeRecord[] = [];
  for (const entry of entries) {
    const qualifiedName = `${fileQualifiedName(input.relativePath)}::tool.${entry.key}`;
    const symbol: CodeGraphSymbolRecord = {
      id: symbolRowId(input.repoId, qualifiedName),
      repositoryId: input.repoId,
      fileId: input.fileId,
      kind: 'mcp_tool',
      name: entry.key,
      qualifiedName,
      parentSymbolId: null,
      lineStart: entry.line,
      lineEnd: entry.line,
      byteStart: entry.byteStart,
      byteEnd: entry.byteEnd,
      signature: entry.displayName,
      exported: false,
      isTest: false,
      extra: {},
    };
    symbols.push(symbol);
    edges.push({
      id: edgeRowId({
        repoId: input.repoId,
        kind: 'DECLARES_MCP_TOOL',
        sourceId: input.fileSymbolId,
        target: symbol.id,
        line: entry.line,
      }),
      repositoryId: input.repoId,
      kind: 'DECLARES_MCP_TOOL',
      sourceSymbolId: input.fileSymbolId,
      targetSymbolId: symbol.id,
      sourceFileId: input.fileId,
      targetRef: null,
      line: entry.line,
      confidenceTier: 'EXTRACTED',
      confidenceScore: 1.0,
      resolverId: null,
      evidence: {},
    });
  }
  return { symbols, edges };
}

function isHandlerCalleeText(text: string): boolean {
  return text === 'registerIpcHandler' || text.endsWith('ipcMain.handle');
}

function isInvokerCalleeText(text: string): boolean {
  return (
    text.endsWith('ipcRenderer.invoke') ||
    text.endsWith('ipcRenderer.send') ||
    text.endsWith('ipcRenderer.on')
  );
}

function enclosingSymbolId(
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
  return containing === null ? fileSymbolId : containing.id;
}

function channelRegistryMemberKey(
  node: Node,
): { key: string; registry: string } | null {
  if (node.type !== 'member_expression') {
    return null;
  }
  const object = node.childForFieldName('object');
  const property = node.childForFieldName('property');
  if (object === null || property === null) {
    return null;
  }
  if (!CHANNEL_REGISTRY_NAME_PATTERN.test(object.text)) {
    return null;
  }
  return { key: property.text, registry: object.text };
}

function extractHandlerAndInvokerEdges(input: {
  tree: Tree;
  source: string;
  repoId: string;
  fileId: string;
  fileSymbolId: string;
  definitions: readonly CodeGraphSymbolRecord[];
}): CodeGraphEdgeRecord[] {
  if (!input.source.includes(CHANNEL_REGISTRY_MARKER)) {
    return [];
  }
  const edges: CodeGraphEdgeRecord[] = [];
  for (const call of input.tree.rootNode.descendantsOfType('call_expression')) {
    const calleeNode = call.childForFieldName('function');
    if (calleeNode === null) {
      continue;
    }
    const calleeText = calleeNode.text;
    let kind: 'IPC_HANDLES' | 'IPC_INVOKES' | null = null;
    if (isHandlerCalleeText(calleeText)) {
      kind = 'IPC_HANDLES';
    } else if (isInvokerCalleeText(calleeText)) {
      kind = 'IPC_INVOKES';
    }
    if (kind === null) {
      continue;
    }
    const argumentsNode = call.childForFieldName('arguments');
    const firstArg = argumentsNode?.namedChildren[0] ?? null;
    if (firstArg === null) {
      continue;
    }
    const member = channelRegistryMemberKey(firstArg);
    if (member === null) {
      continue;
    }
    const line = call.startPosition.row + 1;
    const sourceSymbolId = enclosingSymbolId(
      input.definitions,
      input.fileSymbolId,
      line,
    );
    const targetRef = `ipc:${member.key}`;
    edges.push({
      id: edgeRowId({
        repoId: input.repoId,
        kind,
        sourceId: sourceSymbolId,
        target: targetRef,
        line,
      }),
      repositoryId: input.repoId,
      kind,
      sourceSymbolId,
      targetSymbolId: null,
      sourceFileId: input.fileId,
      targetRef,
      line,
      confidenceTier: 'EXTRACTED',
      confidenceScore: 1.0,
      resolverId: null,
      evidence: { callee: calleeText, registry: member.registry },
    });
  }
  return edges;
}

export function extractCanopyPatterns(
  input: ExtractCanopyPatternsInput,
): ExtractCanopyPatternsResult {
  const symbols: CodeGraphSymbolRecord[] = [];
  const edges: CodeGraphEdgeRecord[] = [];
  let truncatedFacts = 0;

  if (input.source.includes(CHANNEL_REGISTRY_MARKER)) {
    const channels = extractChannelDeclarations({
      tree: input.tree,
      source: input.source,
      repoId: input.repoId,
      relativePath: input.relativePath,
      fileId: input.fileId,
    });
    symbols.push(...channels.symbols);
    truncatedFacts += channels.truncatedFacts;
  }

  if (input.source.includes(TOOL_REGISTRY_DECLARATION_MARKER)) {
    const tools = extractToolRegistryDeclarations({
      tree: input.tree,
      repoId: input.repoId,
      relativePath: input.relativePath,
      fileId: input.fileId,
      fileSymbolId: input.fileSymbolId,
    });
    symbols.push(...tools.symbols);
    edges.push(...tools.edges);
  }

  edges.push(
    ...extractHandlerAndInvokerEdges({
      tree: input.tree,
      source: input.source,
      repoId: input.repoId,
      fileId: input.fileId,
      fileSymbolId: input.fileSymbolId,
      definitions: input.definitions,
    }),
  );

  return { symbols, edges, truncatedFacts };
}
