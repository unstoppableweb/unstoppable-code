import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';

export type ShareLanding = 'marketplace';

export interface ShareAudienceHelperOptions {
  readonly includesDependencies?: boolean;
  readonly landing?: ShareLanding;
  readonly targetName?: string;
}

export function shareAudienceHelper(
  noun: string,
  audience: 'public',
  options?: ShareAudienceHelperOptions,
): string;
export function shareAudienceHelper(
  noun: string,
  audience: 'team' | 'organization',
  options: ShareAudienceHelperOptions & { readonly landing: ShareLanding },
): string;
export function shareAudienceHelper(
  noun: string,
  audience: 'team' | 'organization' | 'public',
  options: ShareAudienceHelperOptions = {},
): string {
  if (audience === 'public') {
    return options.includesDependencies === true
      ? `Anyone can view this ${noun} and download its included dependency files. It may appear in public discovery and search.`
      : `Anyone can view this ${noun}. It may appear in public discovery and search.`;
  }
  const targetName = options.targetName?.trim();
  if (audience === 'team') {
    return targetName
      ? `Members of ${targetName} can find this ${noun} in ${CUSTOMIZE_LABEL}.`
      : `Team members can find this ${noun} in ${CUSTOMIZE_LABEL}.`;
  }
  return targetName
    ? `Everyone in ${targetName} can find this ${noun} in ${CUSTOMIZE_LABEL}.`
    : `Everyone in the organization can find this ${noun} in ${CUSTOMIZE_LABEL}.`;
}

export function shareLandingDescription(
  noun: string,
  access:
    | { readonly kind: 'team' | 'organization'; readonly name: string }
    | { readonly kind: 'public' },
): string {
  if (access.kind === 'public')
    return 'Anyone with the link can view it, and it may appear in public discovery and search';
  const name = access.name.trim();
  if (access.kind === 'team')
    return name
      ? `Members of ${name} can find this ${noun} in ${CUSTOMIZE_LABEL}`
      : `Team members can find this ${noun} in ${CUSTOMIZE_LABEL}`;
  return name
    ? `Everyone at ${name} can find this ${noun} in ${CUSTOMIZE_LABEL}`
    : `Everyone in the organization can find this ${noun} in ${CUSTOMIZE_LABEL}`;
}

export function publicShareDegradedLabel(noun: string): string {
  return `The public link could not be created. Only you can see this ${noun} until you retry.`;
}

export const PUBLIC_SHARE_RETRY_LABEL = 'Try the public link again';
