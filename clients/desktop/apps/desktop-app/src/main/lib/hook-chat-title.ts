/** The longest title a hook chat starts with, as before. */
const HOOK_CHAT_TITLE_MAX_LENGTH = 40;

/**
 * A prompt that is only a skill invocation on one line, as hook actions write
 * them. A plugin-scoped skill (`/plugin:skill args`, `$plugin:skill args`)
 * takes any arguments; a bare one (`/simplify --fix`) only flags, so prose
 * such as `/tmp is filling up` or `$100 is the budget` is not read as one.
 */
const PLUGIN_SKILL = /^[/$][\w.-]+:([a-z][\w-]*)(?:[ \t][^\n]*)?$/i;
const BARE_SKILL = /^[/$]([a-z][\w-]*)(?:[ \t]+-[^\n]*)?$/i;

/**
 * The title a hook-started chat starts with. A skill invocation is named
 * after its skill (`/builtin-gh:handle-merge-conflicts --push` → "Handle
 * merge conflicts"), so a strip of helper runs reads as what they do; any
 * other prompt keeps its opening characters.
 */
export function buildHookChatTitle(prompt: string): string {
  // Every line break counts, not only LF.
  const text = prompt.trim().replace(/\r\n?|\u2028|\u2029/g, '\n');
  const skill = (PLUGIN_SKILL.exec(text) ?? BARE_SKILL.exec(text))?.[1];
  const title = skill === undefined ? prompt : humanizeSkillName(skill);
  return (
    title.slice(0, HOOK_CHAT_TITLE_MAX_LENGTH) +
    (title.length > HOOK_CHAT_TITLE_MAX_LENGTH ? '...' : '')
  );
}

/** Words a skill name spells in lower case that read as acronyms. */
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
