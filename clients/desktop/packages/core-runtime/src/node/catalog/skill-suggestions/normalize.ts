export const MAX_PROMPT_EXCERPT_CHARS = 1000;
export const MAX_PROMPT_INPUT_CHARS = MAX_PROMPT_EXCERPT_CHARS + 256;

export const SLOT_TOKENS = [
  '<url>',
  '<path>',
  '<ticket>',
  '<num>',
  '<sha>',
  '<quote>',
] as const;
const SLOT_TOKEN_SET: ReadonlySet<string> = new Set(SLOT_TOKENS);

const PROMPT_WEIGHT = 0.75;
const TOOL_WEIGHT = 0.25;

const SLOT_PASSES: ReadonlyArray<{ pattern: RegExp; slot: string }> = [
  { pattern: /\bhttps?:\/\/[^\s<>"'`]+/gi, slot: ' <url> ' },
  { pattern: /"[^"\n]{1,200}"|`[^`\n]{1,200}`/g, slot: ' <quote> ' },
  {
    pattern:
      /(?:~|\.{1,2})?(?:\/[\w.@-]+){2,}\/?|\b[\w-]+(?:\/[\w.@-]+)+\.[a-z0-9]{1,8}\b|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|rb|go|rs|java|kt|swift|yml|yaml|toml|css|scss|html|sql|sh|txt)\b/gi,
    slot: ' <path> ',
  },
  { pattern: /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g, slot: ' <ticket> ' },
  { pattern: /(?:^|\s)#\d+\b/g, slot: ' <ticket> ' },
  {
    pattern: /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi,
    slot: ' <sha> ',
  },
  { pattern: /\b\d+(?:[.,:]\d+)*\b/g, slot: ' <num> ' },
];

const STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'but',
  'by',
  'can',
  'could',
  'do',
  'for',
  'from',
  'have',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'just',
  'me',
  'my',
  'of',
  'on',
  'or',
  'our',
  'please',
  's',
  'so',
  't',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'this',
  'to',
  'up',
  'us',
  'was',
  'we',
  'what',
  'when',
  'with',
  'would',
  'you',
  'your',
]);

const TOKEN_PATTERN =
  /<(?:url|path|ticket|num|sha|quote)>|[a-z0-9\u00c0-\u1fff\u2070-\u2dff\u3040-\ufeff]+/g;
const LEADING_SKILL_PATTERN = /^\s*[/$]([a-z][\w.:-]{0,79})(?=\s|$)/i;

export interface PromptShape {
  tokens: readonly string[];
  tools: readonly string[];
}

export function leadingSkillInvocation(text: string): string | null {
  const match = LEADING_SKILL_PATTERN.exec(
    text.slice(0, MAX_PROMPT_EXCERPT_CHARS),
  );
  const name = match?.[1];
  return name ? name.toLowerCase() : null;
}

export function normalizePromptTokens(text: string): string[] {
  let working = text.slice(0, MAX_PROMPT_EXCERPT_CHARS);
  working = working.replace(LEADING_SKILL_PATTERN, ' ');
  for (const { pattern, slot } of SLOT_PASSES) {
    working = working.replace(pattern, slot);
  }
  const tokens = new Set<string>();
  const lowered = working.toLowerCase();
  const pattern = new RegExp(TOKEN_PATTERN.source, TOKEN_PATTERN.flags);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(lowered)) !== null) {
    const token = match[0];
    if (!STOPWORDS.has(token)) tokens.add(token);
  }
  return Array.from(tokens).sort();
}

export function isSlotToken(token: string): boolean {
  return SLOT_TOKEN_SET.has(token);
}

export function countContentTokens(tokens: readonly string[]): number {
  let count = 0;
  for (const token of tokens) if (!isSlotToken(token)) count += 1;
  return count;
}

export function sharedContentTokenCount(
  a: readonly string[],
  b: readonly string[],
): number {
  const right = new Set(b);
  let shared = 0;
  for (const token of Array.from(new Set(a))) {
    if (!isSlotToken(token) && right.has(token)) shared += 1;
  }
  return shared;
}

export const MIN_SHARED_CONTENT_TOKENS = 3;

export function jaccard(a: readonly string[], b: readonly string[]): number {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const token of Array.from(left)) {
    if (right.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function pairScore(a: PromptShape, b: PromptShape): number {
  return (
    PROMPT_WEIGHT * jaccard(a.tokens, b.tokens) +
    TOOL_WEIGHT * jaccard(a.tools, b.tools)
  );
}

export function appendToolShape(tools: string[], entry: string): void {
  if (!tools.includes(entry)) tools.push(entry);
}

export function toolShapeEntry(
  name: string,
  input?: { skill?: unknown },
): string | null {
  if (name === 'Task' || name === 'Agent' || name === 'spawnAgent') return null;
  if (name === 'Skill') {
    const skill =
      typeof input?.skill === 'string' ? input.skill.trim().toLowerCase() : '';
    return skill ? `skill:${skill}` : null;
  }
  if (name.startsWith('mcp__')) {
    const server = name.split('__')[1];
    return server ? `mcp:${server}` : null;
  }
  return name;
}

export function skillsInToolShape(tools: readonly string[]): string[] {
  const skills: string[] = [];
  for (const entry of tools) {
    if (entry.startsWith('skill:')) skills.push(entry.slice('skill:'.length));
  }
  return skills;
}
