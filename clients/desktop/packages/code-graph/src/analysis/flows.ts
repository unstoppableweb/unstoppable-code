import { flowRowId } from '../ids';
import { CODE_GRAPH_SECURITY_KEYWORD_PATTERN } from './security-keywords';
import type {
  CodeGraphEdgeLink,
  CodeGraphFlowMembershipRecord,
  CodeGraphFlowRecord,
  CodeGraphSymbolRecord,
} from '../types/code-graph';

export type CodeGraphFlowEntryPointEvidence =
  | 'ipc-handler'
  | 'call-graph-root'
  | 'conventional-name';

export interface CodeGraphFlowEntryPoint {
  symbolId: string;
  evidence: CodeGraphFlowEntryPointEvidence;
}

export const CODE_GRAPH_FLOW_ENTRY_POINT_MAX = 500;

const CODE_GRAPH_FLOW_CONVENTIONAL_NAMES = new Set<string>([
  'main',
  'activate',
  'run',
  'handler',
  'execute',
]);

const ENTRY_CALLABLE_KINDS = new Set<string>(['function', 'method']);

function compareStrings(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function toEntryPoints(
  symbolIds: readonly string[],
  evidence: CodeGraphFlowEntryPointEvidence,
): CodeGraphFlowEntryPoint[] {
  return [...symbolIds]
    .sort(compareStrings)
    .map((symbolId): CodeGraphFlowEntryPoint => ({ symbolId, evidence }));
}

export function detectFlowEntryPoints(
  symbols: readonly CodeGraphSymbolRecord[],
  edges: readonly CodeGraphEdgeLink[],
): CodeGraphFlowEntryPoint[] {
  const outgoingCallCount = new Map<string, number>();
  const incomingCallCount = new Map<string, number>();
  const ipcHandlerSourceIds = new Set<string>();

  for (const edge of edges) {
    if (edge.kind === 'CALLS') {
      if (edge.sourceSymbolId !== null) {
        outgoingCallCount.set(
          edge.sourceSymbolId,
          (outgoingCallCount.get(edge.sourceSymbolId) ?? 0) + 1,
        );
      }
      if (edge.targetSymbolId !== null) {
        incomingCallCount.set(
          edge.targetSymbolId,
          (incomingCallCount.get(edge.targetSymbolId) ?? 0) + 1,
        );
      }
    } else if (edge.kind === 'IPC_HANDLES' && edge.sourceSymbolId !== null) {
      ipcHandlerSourceIds.add(edge.sourceSymbolId);
    }
  }

  const claimed = new Set<string>();
  const ipcHandlerIds: string[] = [];
  const rootIds: string[] = [];
  const nameIds: string[] = [];

  for (const symbol of symbols) {
    if (ipcHandlerSourceIds.has(symbol.id)) {
      ipcHandlerIds.push(symbol.id);
      claimed.add(symbol.id);
    }
  }
  for (const symbol of symbols) {
    if (claimed.has(symbol.id)) {
      continue;
    }
    if (
      ENTRY_CALLABLE_KINDS.has(symbol.kind) &&
      (outgoingCallCount.get(symbol.id) ?? 0) >= 1 &&
      (incomingCallCount.get(symbol.id) ?? 0) === 0
    ) {
      rootIds.push(symbol.id);
      claimed.add(symbol.id);
    }
  }
  for (const symbol of symbols) {
    if (claimed.has(symbol.id)) {
      continue;
    }
    if (
      ENTRY_CALLABLE_KINDS.has(symbol.kind) &&
      CODE_GRAPH_FLOW_CONVENTIONAL_NAMES.has(symbol.name)
    ) {
      nameIds.push(symbol.id);
      claimed.add(symbol.id);
    }
  }

  const ordered = [
    ...toEntryPoints(ipcHandlerIds, 'ipc-handler'),
    ...toEntryPoints(rootIds, 'call-graph-root'),
    ...toEntryPoints(nameIds, 'conventional-name'),
  ];
  return ordered.slice(0, CODE_GRAPH_FLOW_ENTRY_POINT_MAX);
}

export const CODE_GRAPH_FLOW_MAX_DEPTH = 15;
export const CODE_GRAPH_FLOW_MAX_MEMBERS = 2000;
export const CODE_GRAPH_FLOW_GLOBAL_MEMBERSHIP_CAP = 200_000;

function buildForwardAdjacency(
  edges: readonly CodeGraphEdgeLink[],
): Map<string, string[]> {
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (
      edge.kind !== 'CALLS' ||
      edge.sourceSymbolId === null ||
      edge.targetSymbolId === null
    ) {
      continue;
    }
    const targets = adjacency.get(edge.sourceSymbolId);
    if (targets) {
      targets.add(edge.targetSymbolId);
    } else {
      adjacency.set(edge.sourceSymbolId, new Set([edge.targetSymbolId]));
    }
  }
  const sorted = new Map<string, string[]>();
  for (const [source, targets] of Array.from(adjacency)) {
    sorted.set(source, Array.from(targets).sort(compareStrings));
  }
  return sorted;
}

interface FlowTraceResult {
  depthBySymbolId: Map<string, number>;
  truncated: boolean;
  maxDepth: number;
}

function traceFlowFromEntry(
  entrySymbolId: string,
  adjacency: ReadonlyMap<string, readonly string[]>,
): FlowTraceResult {
  const depthBySymbolId = new Map<string, number>([[entrySymbolId, 0]]);
  let truncated = false;
  let maxDepth = 0;
  let frontier = [entrySymbolId];

  for (let depth = 0; depth < CODE_GRAPH_FLOW_MAX_DEPTH; depth++) {
    if (frontier.length === 0) {
      break;
    }
    const nextFrontier: string[] = [];
    for (const node of frontier) {
      const neighbors = adjacency.get(node) ?? [];
      for (const neighbor of neighbors) {
        if (depthBySymbolId.has(neighbor)) {
          continue;
        }
        if (depthBySymbolId.size >= CODE_GRAPH_FLOW_MAX_MEMBERS) {
          truncated = true;
          break;
        }
        depthBySymbolId.set(neighbor, depth + 1);
        maxDepth = depth + 1;
        nextFrontier.push(neighbor);
      }
      if (truncated) {
        break;
      }
    }
    if (truncated) {
      break;
    }
    frontier = nextFrontier.sort(compareStrings);
  }

  if (!truncated && frontier.length > 0) {
    const hasMoreBeyondDepthCap = frontier.some((node) =>
      (adjacency.get(node) ?? []).some(
        (neighbor) => !depthBySymbolId.has(neighbor),
      ),
    );
    if (hasMoreBeyondDepthCap) {
      truncated = true;
    }
  }

  return { depthBySymbolId, truncated, maxDepth };
}

const CRITICALITY_WEIGHT_FILE_SPREAD = 0.3;
const CRITICALITY_WEIGHT_EXTERNAL_CALL = 0.2;
const CRITICALITY_WEIGHT_SECURITY_KEYWORD = 0.25;
const CRITICALITY_WEIGHT_TEST_GAP = 0.15;
const CRITICALITY_WEIGHT_DEPTH = 0.1;

const CRITICALITY_ROUND_PLACES = 1000;

const TEST_GAP_KINDS = new Set<string>(['function', 'method']);

function roundCriticality(value: number): number {
  return (
    Math.round(value * CRITICALITY_ROUND_PLACES) / CRITICALITY_ROUND_PLACES
  );
}

export interface CodeGraphFlowCriticalityComponents {
  fileSpreadRatio: number;
  externalCallRatio: number;
  securityKeywordFraction: number;
  testGapFraction: number;
  depthRatio: number;
}

function buildOutgoingCallCounts(
  edges: readonly CodeGraphEdgeLink[],
): Map<string, { total: number; unresolved: number }> {
  const counts = new Map<string, { total: number; unresolved: number }>();
  for (const edge of edges) {
    if (edge.kind !== 'CALLS' || edge.sourceSymbolId === null) {
      continue;
    }
    const current = counts.get(edge.sourceSymbolId) ?? {
      total: 0,
      unresolved: 0,
    };
    current.total += 1;
    if (edge.targetSymbolId === null) {
      current.unresolved += 1;
    }
    counts.set(edge.sourceSymbolId, current);
  }
  return counts;
}

function buildTestedSourceIds(
  edges: readonly CodeGraphEdgeLink[],
): Set<string> {
  const ids = new Set<string>();
  for (const edge of edges) {
    if (edge.kind === 'TESTED_BY' && edge.sourceSymbolId !== null) {
      ids.add(edge.sourceSymbolId);
    }
  }
  return ids;
}

function computeCriticality(input: {
  memberIds: readonly string[];
  maxDepth: number;
  symbolsById: ReadonlyMap<string, CodeGraphSymbolRecord>;
  outgoingCallCounts: ReadonlyMap<
    string,
    { total: number; unresolved: number }
  >;
  testedSourceIds: ReadonlySet<string>;
}): {
  criticality: number;
  distinctFileCount: number;
  components: CodeGraphFlowCriticalityComponents;
} {
  const memberCount = input.memberIds.length;

  const distinctFiles = new Set<string>();
  let securityKeywordCount = 0;
  let functionMethodCount = 0;
  let untestedFunctionMethodCount = 0;

  for (const symbolId of input.memberIds) {
    const symbol = input.symbolsById.get(symbolId);
    if (symbol === undefined) {
      continue;
    }
    distinctFiles.add(symbol.fileId);
    if (CODE_GRAPH_SECURITY_KEYWORD_PATTERN.test(symbol.qualifiedName)) {
      securityKeywordCount += 1;
    }
    if (TEST_GAP_KINDS.has(symbol.kind)) {
      functionMethodCount += 1;
      if (!input.testedSourceIds.has(symbolId)) {
        untestedFunctionMethodCount += 1;
      }
    }
  }

  let totalOutgoing = 0;
  let unresolvedOutgoing = 0;
  for (const symbolId of input.memberIds) {
    const counts = input.outgoingCallCounts.get(symbolId);
    if (counts !== undefined) {
      totalOutgoing += counts.total;
      unresolvedOutgoing += counts.unresolved;
    }
  }

  const fileSpreadRatio =
    memberCount === 0 ? 0 : roundCriticality(distinctFiles.size / memberCount);
  const externalCallRatio =
    totalOutgoing === 0
      ? 0
      : roundCriticality(unresolvedOutgoing / totalOutgoing);
  const securityKeywordFraction =
    memberCount === 0
      ? 0
      : roundCriticality(securityKeywordCount / memberCount);
  const testGapFraction =
    functionMethodCount === 0
      ? 0
      : roundCriticality(untestedFunctionMethodCount / functionMethodCount);
  const depthRatio = roundCriticality(
    input.maxDepth / CODE_GRAPH_FLOW_MAX_DEPTH,
  );

  const components: CodeGraphFlowCriticalityComponents = {
    fileSpreadRatio,
    externalCallRatio,
    securityKeywordFraction,
    testGapFraction,
    depthRatio,
  };

  const criticality = roundCriticality(
    fileSpreadRatio * CRITICALITY_WEIGHT_FILE_SPREAD +
      externalCallRatio * CRITICALITY_WEIGHT_EXTERNAL_CALL +
      securityKeywordFraction * CRITICALITY_WEIGHT_SECURITY_KEYWORD +
      testGapFraction * CRITICALITY_WEIGHT_TEST_GAP +
      depthRatio * CRITICALITY_WEIGHT_DEPTH,
  );

  return { criticality, distinctFileCount: distinctFiles.size, components };
}

export interface FlowTracingInput {
  repoId: string;
  symbols: readonly CodeGraphSymbolRecord[];
  edges: readonly CodeGraphEdgeLink[];
  globalMembershipCap?: number;
}

export interface FlowTracingResult {
  entryPointCount: number;
  flows: CodeGraphFlowRecord[];
  memberships: CodeGraphFlowMembershipRecord[];
  globalCapReached: boolean;
}

export function traceFlows(input: FlowTracingInput): FlowTracingResult {
  const globalMembershipCap =
    input.globalMembershipCap ?? CODE_GRAPH_FLOW_GLOBAL_MEMBERSHIP_CAP;
  const symbolsById = new Map(
    input.symbols.map((symbol): [string, CodeGraphSymbolRecord] => [
      symbol.id,
      symbol,
    ]),
  );
  const entryPoints = detectFlowEntryPoints(input.symbols, input.edges);
  const adjacency = buildForwardAdjacency(input.edges);
  const outgoingCallCounts = buildOutgoingCallCounts(input.edges);
  const testedSourceIds = buildTestedSourceIds(input.edges);

  const flows: CodeGraphFlowRecord[] = [];
  const memberships: CodeGraphFlowMembershipRecord[] = [];
  let totalMembershipRows = 0;
  let globalCapReached = false;

  for (const entryPoint of entryPoints) {
    const entrySymbol = symbolsById.get(entryPoint.symbolId);
    if (entrySymbol === undefined) {
      continue;
    }

    const { depthBySymbolId, truncated, maxDepth } = traceFlowFromEntry(
      entryPoint.symbolId,
      adjacency,
    );
    const memberIds = Array.from(depthBySymbolId.keys()).sort(compareStrings);

    if (totalMembershipRows + memberIds.length > globalMembershipCap) {
      globalCapReached = true;
      break;
    }

    const { criticality, distinctFileCount, components } = computeCriticality({
      memberIds,
      maxDepth,
      symbolsById,
      outgoingCallCounts,
      testedSourceIds,
    });

    const flowId = flowRowId(input.repoId, entryPoint.symbolId);
    flows.push({
      id: flowId,
      repositoryId: input.repoId,
      entrySymbolId: entryPoint.symbolId,
      name: entrySymbol.qualifiedName,
      criticality,
      symbolCount: memberIds.length,
      fileSpread: distinctFileCount,
      maxDepth,
      extra: {
        entryPointEvidence: entryPoint.evidence,
        truncated,
        criticalityComponents: components,
      },
    });
    for (const symbolId of memberIds) {
      memberships.push({
        flowId,
        symbolId,
        depth: depthBySymbolId.get(symbolId) ?? 0,
      });
    }
    totalMembershipRows += memberIds.length;
  }

  flows.sort((a, b) => compareStrings(a.id, b.id));
  memberships.sort(
    (a, b) =>
      compareStrings(a.flowId, b.flowId) ||
      compareStrings(a.symbolId, b.symbolId),
  );

  return {
    entryPointCount: entryPoints.length,
    flows,
    memberships,
    globalCapReached,
  };
}
