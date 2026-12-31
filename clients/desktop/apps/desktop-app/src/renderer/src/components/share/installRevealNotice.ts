import type {
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/desktop-shared/types';
import {
  shareInstallCopyText,
  shareInstallProjectAddedParts,
  shareInstallProjectOpenFailureParts,
  shareInstallProjectSwitchedParts,
  type ShareInstallCopyPart,
  type ShareInstallProjectDestination,
} from '@canopy/ui-app/sharing/share-install-copy';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import { MODEL_PRESET_LABEL } from '@canopy/ui-shared/lib/model-preset-labels';
import { workspaceContextLabel } from '@/lib/automationContextScope';
import type { PublicShareInstalledTarget } from './usePublicShareLanding';

export type InstallRevealOutcome = 'installed' | 'updated';

const ENTITY_TITLE: Readonly<
  Record<Exclude<PublicShareInstalledTarget['entity'], 'automation'>, string>
> = {
  skill: 'Skill',
  plugin: 'Plugin',
  pipeline: WORKFLOW_ITEM_LABEL,
  agent: MODEL_PRESET_LABEL,
  collection: 'Collection',
  workspace: 'Project',
};

const UNSCOPED: ShareInstallProjectDestination = { kind: 'unscoped' };

export function installRevealNotice(
  entity: Exclude<PublicShareInstalledTarget['entity'], 'automation'>,
  outcome: InstallRevealOutcome,
  status = '',
): string {
  if (status.trim() !== '') return status;
  if (entity === 'workspace') {
    return shareInstallCopyText(
      shareInstallProjectAddedParts('', UNSCOPED, { switched: false }),
    );
  }
  return `${ENTITY_TITLE[entity]} ${outcome}.`;
}

export function projectInstallDestination(
  owner: WorkspaceContext | null,
  organizations: readonly Pick<WorkspaceContextOrganization, 'id' | 'name'>[],
): ShareInstallProjectDestination {
  if (owner === null) return UNSCOPED;
  if (owner.kind === 'personal') return { kind: 'personal' };
  const name = workspaceContextLabel(owner, organizations, '');
  return { kind: 'organization', name: name || null };
}

export interface ProjectRevealNotice {
  readonly message: string;
  readonly blockMessageFromReplay: boolean;
}

function noticeFromParts(
  parts: readonly ShareInstallCopyPart[],
): ProjectRevealNotice {
  return {
    message: shareInstallCopyText(parts),
    blockMessageFromReplay: parts.some((part) => part.kind === 'name'),
  };
}

export interface ProjectRevealFacts {
  readonly projectName: string;
  readonly destination: ShareInstallProjectDestination;
  readonly switched: boolean;
  readonly added: boolean;
  readonly status?: string;
}

export function projectOpenedNotice({
  projectName,
  destination,
  switched,
  added,
  status = '',
}: ProjectRevealFacts): ProjectRevealNotice | null {
  if (!added && !switched) return null;
  if (added && status.trim() !== '') {
    return noticeFromParts([
      { kind: 'copy', text: status },
      ...(switched ? shareInstallProjectSwitchedParts(destination) : []),
    ]);
  }
  return noticeFromParts(
    shareInstallProjectAddedParts(projectName, destination, { switched }),
  );
}

export function projectOpenFailureNotice({
  projectName,
  destination,
  added,
  status = '',
}: Omit<ProjectRevealFacts, 'switched'>): ProjectRevealNotice {
  return noticeFromParts(
    shareInstallProjectOpenFailureParts(projectName, destination, {
      added,
      status,
    }),
  );
}
