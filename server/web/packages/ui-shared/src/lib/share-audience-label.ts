import type { ShareAudience } from '@canopy/protocol/sharing';

export type SelectableShareAudience = Exclude<ShareAudience, 'private'>;

const SHARE_AUDIENCE_LABELS: Record<SelectableShareAudience, string> = {
  team: 'Team',
  organization: 'Organization',
  public: 'Public',
};

export function shareAudienceLabel(audience: SelectableShareAudience): string {
  return SHARE_AUDIENCE_LABELS[audience];
}

export function shareAudienceLabelText(
  audience: SelectableShareAudience,
  teamName?: string | null,
  personal = false,
): string {
  if (audience === 'organization' && personal) return 'Personal';
  const label = shareAudienceLabel(audience);
  const name = teamName?.trim();
  return audience === 'team' && name ? `${label}: ${name}` : label;
}
