import {
  isProjectOwnerAllowedAppAdvisorAccess,
  normalizeAppAdvisorProjectAgentAccess,
  type PreferencesData,
} from '@canopy/protocol/preferences';
import { createDaemonPipelineLocalMetadataStore } from './pipeline-local-metadata';
import type { WorkAccount } from './resource-context-ports';
import { readWorkspaceConfigDetailedFromDataRoot } from './telemetry-sync/data-root-readers';

export type DaemonAgentWorkflowHiddenReader = (
  projectId: string,
  definitionId: string,
) => Promise<boolean>;

export function createDaemonAgentWorkflowHiddenReader(options: {
  readonly dataRoot: string;
  readonly readPreferences: () => Promise<PreferencesData>;
  readonly account: () => Promise<WorkAccount>;
}): DaemonAgentWorkflowHiddenReader {
  const metadata = createDaemonPipelineLocalMetadataStore(options.dataRoot);

  const mayUseOrchestrator = async (projectId: string): Promise<boolean> => {
    const project = await readWorkspaceConfigDetailedFromDataRoot(
      options.dataRoot,
      projectId,
    );
    if (project.authority !== 'ok' || project.ownerMalformed) return false;
    const organizationId = project.owner?.organizationId;
    const access = normalizeAppAdvisorProjectAgentAccess(
      (await options.readPreferences()).appAdvisorProjectAgentAccess,
    );
    if (
      !isProjectOwnerAllowedAppAdvisorAccess(
        access,
        organizationId === undefined
          ? { kind: 'personal' }
          : { kind: 'organization', organizationId },
      )
    )
      return false;
    if (access.mode !== 'selected-owners' || organizationId === undefined)
      return true;
    const { status, entry } = await options.account();
    return (
      status === 'ok' &&
      entry?.organizations?.some(
        ({ id }) => id.toLowerCase() === organizationId.toLowerCase(),
      ) === true
    );
  };

  return async (projectId, definitionId) => {
    try {
      const file = metadata.read();
      if (file.unreadable === true) return true;
      const entry = file.entries[metadata.userPipelineKey(definitionId)];
      if (entry?.agentHidden !== true && entry?.ownerAutomationId === undefined)
        return false;
      return !(await mayUseOrchestrator(projectId));
    } catch {
      return true;
    }
  };
}
