import { randomUUID } from 'node:crypto';
import type { PipelinePackageAnalysisSummary } from '@canopy/execution-engine/types/pipeline';
import type {
  CatalogPackageAnalysisSubject,
  CatalogPackageAnalysisAnalyzeSubjectParams,
} from '@canopy/protocol/canopy-core';
import type {
  PipelinePackageEnvironmentRequirement,
  PipelinePackageInvocationDismissal,
} from '@canopy/protocol/pipelines';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { analyzeSubjectPackageInDaemon } from '../lib/daemon-package-analysis-route';
import {
  mcpSelectionToEnvironmentRequirement,
  portableMcpMetadataLookupOnce,
} from '../mcp/share-requirement';
import { loadPipelinePackageInventory } from '../plugins/invocable-inventory-service';
import { resolveEffectivePluginSelectionRefs } from '../plugins/plugin-resolver';

/**
 * A Blueprint, Collection or shared plugin reference package analysis (CAN-9911), run
 * by `core-daemon` through `core.catalog.packageAnalysis.analyzeSubject`.
 *
 * Electron main answers only what it alone decides today, as data: the
 * selections its installed-item policy and account connector resolution
 * leave, their connector requirements, and its skill resource-context
 * decision as the inventory skills the analysis may read. The daemon loads the
 * inventory, resolves every source folder, keeps the dismissals, scans the
 * files and registers the result. There is no in-process fallback: an
 * unreachable daemon is the typed `unavailable` failure.
 */
export interface SubjectPackageAnalysisInput {
  subject: CatalogPackageAnalysisSubject;
  /** From `beginSubjectPackageAnalysis()`, taken where the request starts. */
  order: SubjectPackageAnalysisOrder;
  rawContent: string;
  selections: ChatTabPluginSelections;
  environmentRequirements?: PipelinePackageEnvironmentRequirement[];
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  mode: 'package' | 'reference';
}

/**
 * This process's request order for the daemon (see `order` in the
 * operation's params): fixed when a request starts, before any await, so the
 * daemon keeps the dismissals of the request started last, as main's own
 * analysis did, whatever order the requests reach it in.
 */
const ORDER_EPOCH = randomUUID();
let nextOrderSequence = 0;

export interface SubjectPackageAnalysisOrder {
  readonly epoch: string;
  readonly sequence: number;
}

/**
 * Takes a request's place in this process's order. Call it synchronously
 * where the IPC or operation handler starts, before its first await, so a
 * request that started later always holds a higher sequence.
 */
export function beginSubjectPackageAnalysis(): SubjectPackageAnalysisOrder {
  return { epoch: ORDER_EPOCH, sequence: nextOrderSequence++ };
}

export async function analyzeSubjectPackageOnDaemon(
  input: SubjectPackageAnalysisInput,
): Promise<PipelinePackageAnalysisSummary> {
  const order = { epoch: input.order.epoch, sequence: input.order.sequence };
  const { inventory, includeDisabled, extraDisabledPluginRefs } =
    await loadPipelinePackageInventory();
  const allowedSkillKeys = Array.from(
    new Set(
      inventory.entries.flatMap((entry) =>
        entry.enableRef.kind === 'skill'
          ? [`${entry.enableRef.sourceId}/${entry.enableRef.skillName}`]
          : [],
      ),
    ),
  );
  const effective = await resolveEffectivePluginSelectionRefs(input.selections);
  // One device index read for the analysis's MCP selections (CAN-10595).
  const mcpLookup = portableMcpMetadataLookupOnce();
  const environmentRequirements = await Promise.all(
    effective.mcpServerRefs.map((server) =>
      mcpSelectionToEnvironmentRequirement(server, mcpLookup),
    ),
  );
  const params: CatalogPackageAnalysisAnalyzeSubjectParams = {
    subject: input.subject,
    order,
    rawContent: input.rawContent,
    mode: input.mode,
    selections: {
      skillRefs: effective.skillRefs.map(({ sourceId, skillName }) => ({
        sourceId,
        skillName,
      })),
      pluginRefs: effective.pluginRefs.map(({ marketplaceId, pluginName }) => ({
        marketplaceId,
        pluginName,
      })),
    },
    environmentRequirements: [
      ...(input.environmentRequirements ?? []),
      ...environmentRequirements,
    ],
    unpackageableSelectionLabels: effective.warnings,
    inventory: {
      includeDisabled,
      extraDisabledPluginRefs,
      allowedSkillKeys,
    },
    ...(input.dismissedInvocations !== undefined
      ? {
          dismissedInvocations: input.dismissedInvocations.map(
            ({ provider, token }) => ({ provider, token }),
          ),
        }
      : {}),
  };
  return await analyzeSubjectPackageInDaemon(params);
}
