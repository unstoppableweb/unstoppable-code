import { useEffect, useState } from 'react';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  installedShareUpdateAvailable,
  sharedSkillDisplayNames,
  type InstalledShareDisplayNames,
  type InstalledShareProvenanceOptions,
  type InstalledShareSource,
} from '@canopy/ui-app/capability';
import { sharedResourceInstallLink } from '@/lib/sharedResourceInstallLink';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

type SourceRead =
  | {
      readonly key: string | null;
      readonly status: 'loaded';
      readonly names: InstalledShareDisplayNames;
      readonly sourceHash: string;
    }
  | { readonly key: string | null; readonly status: 'failed' | 'pending' };

export function useInstalledShareProvenance(
  installedSkill:
    | Pick<InstalledSkillInfo, 'sourceId' | 'name' | 'installedFromShare'>
    | undefined,
): InstalledShareProvenanceOptions | undefined {
  const origin = installedSkill?.installedFromShare;
  const remoteId = origin?.remoteId;
  const installedHash = origin?.contentHash;
  const accountEpoch = useWorkspaceContextStore((s) => s.accountEpoch);
  const contextKey = useWorkspaceContextStore((s) =>
    serializeWorkspaceContext(s.state.context),
  );
  const organizations = useWorkspaceContextStore((s) => s.state.organizations);
  const key =
    remoteId === undefined
      ? null
      : JSON.stringify([
          installedSkill?.sourceId,
          installedSkill?.name,
          remoteId,
          accountEpoch,
          contextKey,
          installedHash,
          origin?.authorizedAt,
          origin?.packageDigest,
          origin?.shareScope,
          origin?.ownerContext,
          origin?.ownerName,
          origin?.teamName,
          origin?.sharedByName,
        ]);
  const [read, setRead] = useState<SourceRead>({ key, status: 'pending' });
  if (read.key !== key) setRead({ key, status: 'pending' });

  useEffect(() => {
    if (key === null || remoteId === undefined) return undefined;
    let cancelled = false;
    window.skills.getShared(remoteId).then(
      (detail) => {
        if (cancelled) return;
        setRead({
          key,
          status: 'loaded',
          names: sharedSkillDisplayNames(detail),
          sourceHash: detail.contentHash,
        });
      },
      () => {
        if (!cancelled) setRead({ key, status: 'failed' });
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [key, remoteId]);

  if (!origin || remoteId === undefined) return undefined;
  const current = read.key === key ? read : null;
  const source: InstalledShareSource = {
    kind: 'action',
    onSelect: (): void =>
      useNavigationStore
        .getState()
        .openSkillViewer({ kind: 'shared', skillId: remoteId }),
  };
  if (current?.status === 'loaded') {
    const updateAvailable = installedShareUpdateAvailable(
      origin,
      current.sourceHash,
    );
    const updateLink = updateAvailable
      ? sharedResourceInstallLink({
          entity: 'skill',
          externalId: remoteId,
          scope: origin.shareScope,
        })
      : null;
    return {
      names: current.names,
      updateAvailable,
      ...(updateLink && installedSkill
        ? {
            onUpdate: (): void =>
              useNavigationStore
                .getState()
                .openShareInstall(updateLink, 'in-app', {
                  sourceId: installedSkill.sourceId,
                  skillName: installedSkill.name,
                }),
          }
        : {}),
      source,
    };
  }
  const ownerContext = origin.ownerContext;
  const fallbackOwnerName =
    !origin.ownerName?.trim() && ownerContext?.kind === 'organization'
      ? organizations.find((org) => org.id === ownerContext.organizationId)
          ?.name
      : undefined;
  return {
    names: {
      ...(origin.ownerName?.trim()
        ? { ownerName: origin.ownerName.trim() }
        : fallbackOwnerName
          ? { ownerName: fallbackOwnerName }
          : {}),
      ...(origin.teamName ? { teamName: origin.teamName } : {}),
      ...(origin.sharedByName ? { sharedByName: origin.sharedByName } : {}),
    },
    source,
  };
}
