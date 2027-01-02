import {
  isInstalledSkillSourceId,
  type InstalledSkillInfo,
} from '@canopy/protocol/skills';

export { isInstalledSkillSourceId };

export function parseInstalledSkillLocalId(
  localId: string,
): { sourceId: string; skillName: string } | null {
  const slash = localId.indexOf('/');
  if (slash <= 0 || localId.indexOf('/', slash + 1) !== -1) return null;
  const sourceId = localId.slice(0, slash);
  const skillName = localId.slice(slash + 1);
  if (skillName === '' || !isInstalledSkillSourceId(sourceId)) return null;
  return { sourceId, skillName };
}

export function parseInstalledSkillEntry(
  entryId: string,
): { sourceId: string; skillName: string } | null {
  return entryId.startsWith('skill:')
    ? parseInstalledSkillLocalId(entryId.slice('skill:'.length))
    : null;
}

export function isCopyableInstalledSkill(skill: InstalledSkillInfo): boolean {
  return (
    isInstalledSkillSourceId(skill.sourceId) &&
    skill.custom !== true &&
    skill.builtIn !== true &&
    skill.installedFromShare === undefined
  );
}
