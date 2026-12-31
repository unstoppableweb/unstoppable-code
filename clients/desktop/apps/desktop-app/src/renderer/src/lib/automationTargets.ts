import * as shared from '@canopy/desktop-shared/lib/automation-share/automation-targets';
import type { AfterReadPort } from '@canopy/desktop-shared/lib/automation-share/port';
import { rendererPipelineReadPort } from './pipelineReadPort';

export {
  pipelineResolutionFromRaw,
  projectTypeToSessionTargetKind,
} from '@canopy/desktop-shared/lib/automation-share/automation-targets';

export function resolveSessionTargetKind(
  ...args: AfterReadPort<Parameters<typeof shared.resolveSessionTargetKind>>
): ReturnType<typeof shared.resolveSessionTargetKind> {
  return shared.resolveSessionTargetKind(rendererPipelineReadPort(), ...args);
}

export function resolveAutomationPipelineScopes(
  ...args: AfterReadPort<
    Parameters<typeof shared.resolveAutomationPipelineScopes>
  >
): ReturnType<typeof shared.resolveAutomationPipelineScopes> {
  return shared.resolveAutomationPipelineScopes(
    rendererPipelineReadPort(),
    ...args,
  );
}

export async function resolveAutomationProjectCreationContexts(): Promise<
  Array<'cowork' | 'worktree'>
> {
  const { context } = await window.api.workspaceContext.get();
  if (context.kind === 'personal') return ['cowork', 'worktree'];
  const [cowork, code] = await Promise.all([
    window.api.chatProject
      .getOrgDefaultCoworkEligibility(context.organizationId)
      .catch(() => 'ineligible'),
    window.api.orgProjects
      .getMemberCodeEligibility(context.organizationId)
      .catch(() => 'ineligible'),
  ]);
  if (cowork !== 'eligible') return [];
  return code === 'eligible' ? ['cowork', 'worktree'] : ['cowork'];
}
