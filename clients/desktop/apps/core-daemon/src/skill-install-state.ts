import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

export type DaemonSkillInstallState =
  | 'installed'
  | 'absent'
  | 'damaged-entry'
  | 'newer-lock'
  | 'unreadable';

export type DaemonSkillInstallStateRead = (
  skill: { readonly sourceId: string; readonly skillName: string },
  context?: WorkspaceContext | null,
) => Promise<DaemonSkillInstallState>;
