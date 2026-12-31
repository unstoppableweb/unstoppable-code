import type { CatalogMcpServerStatusEntry } from '@canopy/protocol/canopy-core';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import {
  skillDependenciesToEnvironmentRequirements,
  type SkillDependency,
} from '@canopy/protocol/skills';

/*
 * CAN-9911: `core.catalog.skill.dependencyReadiness.get`, the local readiness
 * of what a shared skill names (Electron main's skills/skill-dependency-
 * readiness.ts). An MCP server is matched by name as main's
 * `getMcpServerStatusByName` (mcp/connection-status.ts) matches it, a plugin
 * against the cached invocable inventory. Nothing is required, so an unmet
 * requirement warns and never makes the skill read as unusable.
 *
 * DEBT (CAN-9911): `evaluateRequirements`, `UNKNOWN_REQUIREMENT` and
 * `mcpRequirementAvailability` are copies of main's
 * `evaluatePipelinePackageRequirements`, `UNKNOWN_REQUIREMENT` and
 * `mcpRequirementAvailability` (pipelines/pipeline-package-service.ts), which
 * L4 owns and has open (#14115). Fold both copies into one shared module when
 * L4 lets the originals move; until then a change to either side changes both.
 */

type Requirement = PipelinePackageEnvironmentRequirement;
type RequirementAvailability = {
  status: 'available' | 'missing' | 'unknown';
  detail?: string;
};
export type SkillDependencyReadiness = {
  status: 'ready' | 'setup_required';
  requirements: Array<Requirement & RequirementAvailability>;
};

/** A local MCP index row, as far as matching by name needs it. */
export interface McpServerNameRow {
  readonly id: string;
  readonly name: string;
  readonly curatedKey?: string;
}

export interface SkillDependencyReadinessPorts {
  /** The local MCP index rows, in index order. */
  readonly mcpIndex: () => Promise<readonly McpServerNameRow[]>;
  /** Every local MCP server's status, as `core.catalog.mcpServer.status.list` answers. */
  readonly mcpStatuses: () => Promise<readonly CatalogMcpServerStatusEntry[]>;
  /** The cached inventory's plugin names, lowercased; null without a cache. */
  readonly pluginNames: () => Promise<ReadonlySet<string> | null>;
}

const UNKNOWN_REQUIREMENT: RequirementAvailability = {
  status: 'unknown',
  detail: 'Availability could not be verified automatically.',
};

async function evaluateRequirements(
  requirements: readonly Requirement[],
  probe: (requirement: Requirement) => Promise<RequirementAvailability>,
): Promise<SkillDependencyReadiness> {
  const resolved = await Promise.all(
    requirements.map(async (requirement) => ({
      ...requirement,
      ...(await probe(requirement)),
    })),
  );
  return {
    status: resolved.some(
      (requirement) => requirement.required && requirement.status === 'missing',
    )
      ? 'setup_required'
      : 'ready',
    requirements: resolved,
  };
}

function mcpRequirementAvailability(
  status: CatalogMcpServerStatusEntry | null,
): RequirementAvailability {
  if (!status) {
    return { status: 'missing', detail: 'MCP server is not installed.' };
  }
  if (status.connectionStatus === 'connected') {
    return { status: 'available', detail: 'MCP server is connected.' };
  }
  if (
    status.connectionStatus === 'auth_required' ||
    status.connectionStatus === 'unreachable'
  ) {
    return {
      status: 'missing',
      detail:
        status.connectionStatus === 'auth_required'
          ? 'MCP server authentication is required.'
          : 'MCP server is unreachable.',
    };
  }
  return UNKNOWN_REQUIREMENT;
}

/** `connection-status.ts` normalizeServerName. */
export function normalizeMcpServerName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** `getMcpServerStatusByName`'s match: id, name or catalog key, ignoring case and separators. */
export function findMcpServerByName(
  rows: readonly McpServerNameRow[],
  name: string,
): McpServerNameRow | undefined {
  const wanted = normalizeMcpServerName(name);
  if (wanted.length === 0) return undefined;
  return rows.find((candidate) =>
    [candidate.id, candidate.name, candidate.curatedKey].some(
      (value) =>
        value !== undefined && normalizeMcpServerName(value) === wanted,
    ),
  );
}

export async function readSkillDependencyReadiness(
  dependencies: readonly SkillDependency[],
  ports: SkillDependencyReadinessPorts,
): Promise<{
  readiness: SkillDependencyReadiness;
  mcpStatuses: CatalogMcpServerStatusEntry[];
}> {
  const requirements = skillDependenciesToEnvironmentRequirements(dependencies);
  const plugins = requirements.some(
    (requirement) => requirement.kind === 'runtime',
  )
    ? await ports.pluginNames().catch(() => null)
    : null;
  // One read of the index and statuses for every MCP requirement; a failed
  // read is unknown for each, as main's per-name read fails.
  let local:
    | Promise<{
        index: readonly McpServerNameRow[];
        statuses: readonly CatalogMcpServerStatusEntry[];
      }>
    | undefined;
  const read = async (): Promise<{
    index: readonly McpServerNameRow[];
    statuses: readonly CatalogMcpServerStatusEntry[];
  }> => {
    const [index, statuses] = await Promise.all([
      ports.mcpIndex(),
      ports.mcpStatuses(),
    ]);
    return { index, statuses };
  };
  const matched = new Map<string, CatalogMcpServerStatusEntry>();
  let incomplete = false;
  const readiness = await evaluateRequirements(
    requirements,
    async (requirement): Promise<RequirementAvailability> => {
      if (requirement.kind === 'mcp') {
        try {
          local ??= read();
          const { index, statuses } = await local;
          const entry = findMcpServerByName(index, requirement.displayName);
          if (!entry) return mcpRequirementAvailability(null);
          const status = statuses.find((row) => row.serverId === entry.id);
          // Listed without a status: the index moved between reads.
          if (!status) {
            incomplete = true;
            return UNKNOWN_REQUIREMENT;
          }
          matched.set(status.serverId, status);
          return mcpRequirementAvailability(status);
        } catch {
          return UNKNOWN_REQUIREMENT;
        }
      }
      // The only other kind a skill dependency produces is a plugin.
      if (!plugins) return UNKNOWN_REQUIREMENT;
      return plugins.has(requirement.displayName.toLowerCase())
        ? { status: 'available', detail: 'Plugin is installed.' }
        : { status: 'missing', detail: 'Plugin is not installed.' };
    },
  );
  if (incomplete) throw new Error('The MCP servers changed during the read.');
  return { readiness, mcpStatuses: [...matched.values()] };
}
