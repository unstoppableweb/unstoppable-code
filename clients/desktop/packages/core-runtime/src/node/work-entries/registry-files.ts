export const WORK_ENTRIES_FILE_NAME = 'work-entries.json';

const TEMP_PREFIX = '.work-entries-';
const TEMP_SUFFIX = '.tmp';

export function workEntryRegistryTempName(token: string): string {
  return `${TEMP_PREFIX}${token}${TEMP_SUFFIX}`;
}

export function isWorkEntryRegistryArtifactName(name: string): boolean {
  return (
    name === WORK_ENTRIES_FILE_NAME ||
    /^\.work-entries\.(json\.lock(\.reclaim|-.+\.tmp)?|retired(-.+\.tmp)?)$/.test(
      name,
    ) ||
    (name.startsWith(TEMP_PREFIX) && name.endsWith(TEMP_SUFFIX))
  );
}
