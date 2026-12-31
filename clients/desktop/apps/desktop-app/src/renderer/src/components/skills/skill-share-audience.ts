import type { ShareAudience } from '@canopy/protocol/sharing';
import type { SharedSkillDetail } from '@canopy/protocol/skills';
import type {
  CreateSharedSkillRequest,
  UpdateSharedSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import { classifyShareFailure } from '@canopy/ui-app/sharing';

export function skillShareCreateAudience(
  scope: ShareAudience,
): Pick<CreateSharedSkillRequest, 'expectedAudience'> {
  return scope === 'private' ? { expectedAudience: 'private' } : {};
}

function skillAudience(
  detail: Pick<SharedSkillDetail, 'shareScope' | 'publicShare'>,
): NonNullable<UpdateSharedSkillRequest['expectedAudience']> {
  if (detail.shareScope === 'private')
    return detail.publicShare ? 'public_link' : 'private';
  return detail.shareScope;
}

export function skillShareUpdateAudience(
  scope: ShareAudience,
  loaded: Pick<SharedSkillDetail, 'shareScope' | 'publicShare'> | null,
): Pick<UpdateSharedSkillRequest, 'expectedAudience'> {
  if (scope !== 'private') return {};
  return { expectedAudience: loaded ? skillAudience(loaded) : 'private' };
}

export function skillShareKeepsStoredPackage(input: {
  readonly scope: ShareAudience;
  readonly linked: boolean;
  readonly outgoingRawSkill: string;
  readonly stored: Pick<
    SharedSkillDetail,
    'rawSkill' | 'shareScope' | 'publicShare'
  > | null;
}): boolean {
  const { stored } = input;
  return (
    input.linked &&
    input.scope === 'private' &&
    stored !== null &&
    skillAudience(stored) !== 'private' &&
    input.outgoingRawSkill === stored.rawSkill
  );
}

export const SKILL_SHARE_AUDIENCE_WIDER_MESSAGE =
  "This skill is already in your cloud account and shared by link, with a team or with an organization, so sharing it with only you can't use it. Stop sharing it in the cloud, or change this skill, then share it again.";

export function skillShareCreateRefusal(error: unknown): string | null {
  return classifyShareFailure(error)?.serverCode === 'audience_changed'
    ? SKILL_SHARE_AUDIENCE_WIDER_MESSAGE
    : null;
}
