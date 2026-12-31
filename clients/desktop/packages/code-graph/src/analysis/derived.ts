import type { CodeGraphDerivedRepoStats } from '../types/code-graph';
import type { CodeGraphStore } from '../store/graph-store';
import { detectCommunities } from './communities';
import { traceFlows } from './flows';

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(() => resolve());
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ComputeDerivedForRepoInput {
  store: CodeGraphStore;
  repoId: string;
  detectCommunitiesFn?: typeof detectCommunities;
  traceFlowsFn?: typeof traceFlows;
}

export async function computeDerivedForRepo(
  input: ComputeDerivedForRepoInput,
): Promise<CodeGraphDerivedRepoStats> {
  const { store, repoId } = input;
  const detect = input.detectCommunitiesFn ?? detectCommunities;
  const trace = input.traceFlowsFn ?? traceFlows;

  try {
    const symbols = store.listSymbolsForRepo(repoId);
    const edges = store.listEdgeLinks(repoId);
    const files = store.listFiles(repoId);
    const fileRelativePathById = new Map(
      files.map((file): [string, string] => [file.id, file.relativePath]),
    );
    const previousMemberships = store.listCommunityMemberships(repoId);

    const communityResult = detect({
      repoId,
      symbols,
      edges,
      fileRelativePathById,
      previousMemberships,
    });

    await yieldToEventLoop();

    const flowResult = trace({ repoId, symbols, edges });

    store.replaceDerivedForRepo(
      repoId,
      communityResult.communities,
      communityResult.memberships,
      flowResult.flows,
      flowResult.memberships,
    );

    const warnings: string[] = [];
    if (communityResult.skipped) {
      warnings.push(
        `community detection skipped for ${repoId}: ${communityResult.symbolCount} symbols; ${communityResult.skipReason ?? 'analysis work budget exceeded'}`,
      );
    }
    if (flowResult.globalCapReached) {
      warnings.push(
        `flow tracing stopped early for ${repoId}: the global membership-row cap was reached`,
      );
    }

    return {
      repoId,
      computed: true,
      communityCount: communityResult.communities.length,
      flowCount: flowResult.flows.length,
      communitiesSkipped: communityResult.skipped,
      flowsGlobalCapReached: flowResult.globalCapReached,
      warnings,
    };
  } catch (error) {
    const stats = store.getDerivedStats(repoId);
    return {
      repoId,
      computed: false,
      communityCount: stats.communityCount,
      flowCount: stats.flowCount,
      communitiesSkipped: false,
      flowsGlobalCapReached: false,
      warnings: [
        `derived analysis failed for ${repoId}: ${toErrorMessage(error)}`,
      ],
    };
  }
}
