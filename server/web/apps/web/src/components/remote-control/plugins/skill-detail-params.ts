import { validateRemoteControlCatalogParam } from './plugin-detail-params';

export interface RemoteControlSkillIdParts {
  sourceId: string;
  skillName: string;
}

export function parseRemoteControlSkillIdParam(
  value: string,
): RemoteControlSkillIdParts | null {
  const segments = value.split(/\/|%2F/i);
  if (segments.length !== 2) {
    return null;
  }
  const sourceId = validateRemoteControlCatalogParam(segments[0]);
  const skillName = validateRemoteControlCatalogParam(segments[1]);
  if (sourceId === null || skillName === null) {
    return null;
  }
  return { sourceId, skillName };
}
