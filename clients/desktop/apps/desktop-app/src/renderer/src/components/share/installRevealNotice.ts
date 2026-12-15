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

/**
 * Copy for the short notice after a shared resource installs and its result
 * opens (CAN-3710). Automations keep their own Library notice
 * (`automationRevealNotice`), which follows the copy's enabled state.
 */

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

/**
 * The notice after an install. A non-empty `status` from the install (a
 * partial success such as `Collection installed with 2 items unavailable.`)
 * replaces the default, so the user still hears about what did not land.
 */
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

/**
 * Names a project copy's owning context for copy (CAN-9810). `owner` is the
 * copy's resolved owner, or `null` when scoping is off or the owner could not
 * be resolved; both name no context.
 */
export function projectInstallDestination(
  owner: WorkspaceContext | null,
  organizations: readonly Pick<WorkspaceContextOrganization, 'id' | 'name'>[],
): ShareInstallProjectDestination {
  if (owner === null) return UNSCOPED;
  if (owner.kind === 'personal') return { kind: 'personal' };
  const name = workspaceContextLabel(owner, organizations, '');
  return { kind: 'organization', name: name || null };
}

/** A project notice; names are blocked from replay when the text has any. */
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
  /** The reveal entered the copy's context and opened it. */
  readonly switched: boolean;
  /** This reveal follows a fresh install, not an existing copy. */
  readonly added: boolean;
  /** The install's own terminal status, which leads when present. */
  readonly status?: string;
}

/**
 * The notice once a project copy opened. A fresh install always reports;
 * an existing copy reports only when the reveal switched context, and opens
 * in place silently (`null`).
 */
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

/** The one warning when a copy exists but could not be opened. */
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
