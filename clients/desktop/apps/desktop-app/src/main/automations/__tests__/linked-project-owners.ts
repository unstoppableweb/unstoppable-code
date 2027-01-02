import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import * as contexts from '../../lib/workspace-context-service';

export const RUN_ORG = {
  kind: 'organization',
  organizationId: '22222222-2222-4222-8222-222222222222',
} as const;
export const PERSONAL = { kind: 'personal' } as const;

export const contextOf = (owner: WorkOwner): string =>
  owner.kind === 'organization' ? `org:${owner.organizationId}` : 'personal';

export async function linkedProjectViewedBy(
  projectId: string,
  viewer: WorkOwner,
  {
    readable = true,
    linked = true,
  }: { readonly readable?: boolean; readonly linked?: boolean } = {},
): Promise<{ restore: () => void }> {
  const [background, targets] = await Promise.all([
    import('../../services/background-execution-context'),
    import('../../services/workspace-target'),
  ]);
  const persisted = jest.spyOn(background, 'resolveBackgroundWorkspaceTarget');
  if (readable)
    persisted.mockResolvedValue({
      workspaceOwner: PERSONAL,
      linkedPersonalCandidate: true,
      ownershipTransferred: false,
      privateMemory: false,
      memoryMalformed: false,
    });
  else persisted.mockRejectedValue(new Error('The project is unreadable.'));
  const spies = [
    persisted,
    jest
      .spyOn(targets, 'resolveWorkspaceTarget')
      .mockImplementation((id, options) =>
        Promise.resolve({
          workspaceOwner: PERSONAL,
          linkedOrganizationIds:
            linked && id === projectId && options?.organizationId
              ? [options.organizationId]
              : [],
        }),
      ),
    jest.spyOn(contexts, 'getWorkspaceContextService').mockReturnValue({
      getState: () => ({ context: viewer }),
    } as never),
  ];
  return {
    restore: (): void => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}
