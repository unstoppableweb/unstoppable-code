import type { CloudCopyAudience } from '@canopy/desktop-shared/types';
import type { SharedSkillDetail } from '@canopy/protocol/skills';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';

export function cloudCopyAudience(copy: {
  readonly shareScope: string;
  readonly public: boolean;
}): CloudCopyAudience {
  if (copy.shareScope === 'private')
    return copy.public ? 'public_link' : 'private';
  if (copy.shareScope === 'team') return 'team';
  return 'organization';
}

export async function readLinkedCopyAudience(
  skillId: string,
  context: CanopyCloudCredentialContext,
): Promise<CloudCopyAudience | null> {
  const detail = await readLinkedCopy(skillId, context);
  return detail === null ? null : linkedCopyAudience(detail);
}

export async function readLinkedCopy(
  skillId: string,
  context: CanopyCloudCredentialContext,
): Promise<SharedSkillDetail | null> {
  try {
    return await (
      await import('../skills/canopy-server-client')
    ).getSharedSkill(skillId, context);
  } catch (error) {
    if (error instanceof CanopyCloudClientError && error.status === 404)
      return null;
    throw error;
  }
}

export const linkedCopyAudience = (
  detail: SharedSkillDetail,
): CloudCopyAudience =>
  cloudCopyAudience({
    shareScope: detail.shareScope,
    public: detail.publicShare !== null,
  });
