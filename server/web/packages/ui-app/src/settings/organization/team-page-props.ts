import type { OrganizationTeamPageData } from '@canopy/protocol/settings';
import type { TeamPageProps } from './team-page';

export type TeamPageDataProps = Pick<
  TeamPageProps,
  | 'initialDetail'
  | 'viewerEmail'
  | 'billingEnabled'
  | 'memoryEnabled'
  | 'projectsEnabled'
  | 'mobileBrowser'
>;

export function teamPagePropsFromData(
  data: OrganizationTeamPageData,
): TeamPageDataProps {
  return {
    initialDetail: data.detail,
    viewerEmail: data.viewerEmail,
    billingEnabled: data.billingEnabled,
    memoryEnabled: data.memoryEnabled,
    projectsEnabled: data.projectsEnabled,
    mobileBrowser: data.mobileBrowser,
  };
}

export function searchFlagIsSet(
  values: readonly string[],
  options: { readonly allowRepeated: boolean },
): boolean {
  return options.allowRepeated
    ? values.includes('1')
    : values.length === 1 && values[0] === '1';
}
