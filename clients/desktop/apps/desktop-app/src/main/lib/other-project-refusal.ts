import { classifyError } from '@canopy/protocol/app-errors';
import {
  CHAT_UNIT_LABEL_PLURAL,
  isDefaultCoworkWorkspaceId,
} from '@canopy/protocol/ui-labels';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { getWorkspaceType, isWorkEntryWorkspace } from './workspace-registry';

export class OtherProjectRefusedError extends Error {
  readonly fixedCopy: { readonly title: string; readonly description: string };

  constructor(owner: string) {
    const title = `Couldn't change this because it belongs to ${owner}.`;
    super(`${title} Change it there.`);
    this.fixedCopy = { title, description: 'Change it there.' };
    classifyError(this, 'input.not_accepted', { copy: this.fixedCopy });
  }
}

export function otherProjectRefusal(
  projectId: string,
  known?: string,
): OtherProjectRefusedError | undefined {
  const owner = known ?? resolveCoworkWorkspaceId(projectId);
  const repository =
    known === undefined &&
    getWorkspaceType(projectId) !== null &&
    ![projectId, owner].some(isWorkEntryWorkspace);
  if (owner === projectId || repository) return undefined;
  return new OtherProjectRefusedError(
    isDefaultCoworkWorkspaceId(owner)
      ? `“${CHAT_UNIT_LABEL_PLURAL}”`
      : 'another project',
  );
}

export function refuseForOtherProject(projectId: string, owner?: string): void {
  const refusal = otherProjectRefusal(projectId, owner);
  if (refusal) throw refusal;
}
