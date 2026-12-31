const HOOK_CHAT_TITLE_MAX_LENGTH = 40;

const PLUGIN_SKILL = /^[/$][\w.-]+:([a-z][\w-]*)(?:[ \t][^\n]*)?$/i;
const BARE_SKILL = /^[/$]([a-z][\w-]*)(?:[ \t]+-[^\n]*)?$/i;

export function buildHookChatTitle(prompt: string): string {
  const text = prompt.trim().replace(/\r\n?|\u2028|\u2029/g, '\n');
  const skill = (PLUGIN_SKILL.exec(text) ?? BARE_SKILL.exec(text))?.[1];
  const title = skill === undefined ? prompt : humanizeSkillName(skill);
  return (
    title.slice(0, HOOK_CHAT_TITLE_MAX_LENGTH) +
    (title.length > HOOK_CHAT_TITLE_MAX_LENGTH ? '...' : '')
  );
}

const ACRONYMS: ReadonlySet<string> = new Set(['api', 'ci', 'pr', 'ui', 'url']);

function humanizeSkillName(skill: string): string {
  const words = skill
    .split(/[-_]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase())
    .map((word) => (ACRONYMS.has(word) ? word.toUpperCase() : word))
    .join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
