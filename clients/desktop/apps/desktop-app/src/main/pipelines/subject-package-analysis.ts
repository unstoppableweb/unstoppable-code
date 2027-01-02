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

export interface SubjectPackageAnalysisInput {
  subject: CatalogPackageAnalysisSubject;
  order: SubjectPackageAnalysisOrder;
  rawContent: string;
  selections: ChatTabPluginSelections;
  environmentRequirements?: PipelinePackageEnvironmentRequirement[];
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  mode: 'package';
}

const ORDER_EPOCH = randomUUID();
let nextOrderSequence = 0;

export interface SubjectPackageAnalysisOrder {
  readonly epoch: string;
  readonly sequence: number;
}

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
