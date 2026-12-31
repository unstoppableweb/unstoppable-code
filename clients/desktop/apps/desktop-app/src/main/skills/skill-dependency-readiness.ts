import type { PipelinePackageReadiness } from '@canopy/execution-engine/types/pipeline';
import type {
  SkillDependencyReadinessRequest,
  SkillDependencyRef,
} from '@canopy/desktop-shared/types/skills';
import {
  skillDependenciesToEnvironmentRequirements,
  type SkillDependency,
} from '@canopy/protocol/skills';
import { getMcpServerStatusByName } from '../mcp/connection-status';
import { loadCachedInventory } from '../plugins/invocable-inventory-service';
import {
  evaluatePipelinePackageRequirements,
  mcpRequirementAvailability,
  UNKNOWN_REQUIREMENT,
  type RequirementAvailability,
} from '../pipelines/pipeline-package-service';

const MAX_DEPENDENCIES = 50;
const MAX_NAME_LENGTH = 200;

function isDependencyKind(value: unknown): value is SkillDependencyRef['kind'] {
  return value === 'mcp' || value === 'plugin';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeSkillDependencyReadinessRequest(
  value: unknown,
): SkillDependencyReadinessRequest {
  if (
    !isRecord(value) ||
    !Array.isArray(value.dependencies) ||
    value.dependencies.length > MAX_DEPENDENCIES
  ) {
    throw new Error('Invalid skill dependency readiness request');
  }
  const dependencies = value.dependencies.flatMap(
    (entry): SkillDependencyRef[] => {
      if (!isRecord(entry) || !isDependencyKind(entry.kind)) return [];
      if (typeof entry.name !== 'string') return [];
      const name = entry.name.trim();
      if (name.length === 0 || name.length > MAX_NAME_LENGTH) return [];
      return [{ kind: entry.kind, name }];
    },
  );
  return { dependencies };
}

async function installedPluginNames(): Promise<Set<string> | null> {
  const inventory = await loadCachedInventory();
  if (!inventory) return null;
  return new Set(
    inventory.entries.flatMap((entry) =>
      entry.enableRef.kind === 'plugin'
        ? [entry.enableRef.pluginName.toLowerCase()]
        : [],
    ),
  );
}

export async function getSkillDependencyReadiness(
  request: SkillDependencyReadinessRequest,
): Promise<PipelinePackageReadiness> {
  const dependencies: SkillDependency[] = request.dependencies;
  const requirements = skillDependenciesToEnvironmentRequirements(dependencies);
  const plugins = requirements.some(
    (requirement) => requirement.kind === 'runtime',
  )
    ? await installedPluginNames().catch(() => null)
    : null;
  return evaluatePipelinePackageRequirements(
    requirements,
    async (requirement, batch): Promise<RequirementAvailability> => {
      if (requirement.kind === 'mcp') {
        try {
          return mcpRequirementAvailability(
            await getMcpServerStatusByName(requirement.displayName, {
              index: batch.mcpIndex,
              signal: batch.mcpReadSignal,
            }),
          );
        } catch {
          return UNKNOWN_REQUIREMENT;
        }
      }
      if (!plugins) return UNKNOWN_REQUIREMENT;
      return plugins.has(requirement.displayName.toLowerCase())
        ? { status: 'available', detail: 'Plugin is installed.' }
        : { status: 'missing', detail: 'Plugin is not installed.' };
    },
  );
}
