export function getSkillSourceDirectoryName(
  sourceId: string,
  platform: NodeJS.Platform | null,
): string {
  if (platform !== 'win32') return sourceId;
  const escaped = Array.from(sourceId, (character) => {
    const codePoint = character.charCodeAt(0);
    return codePoint < 32 || '%<>:"/\\|?*'.includes(character)
      ? `%${codePoint.toString(16).toUpperCase().padStart(2, '0')}`
      : character;
  }).join('');
  return escaped.replace(/[. ]+$/, (value) =>
    Array.from(
      value,
      (character) =>
        `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    ).join(''),
  );
}

export const SKILL_REPLACEMENT_JOURNAL = '.canopy-shared-update.json';
