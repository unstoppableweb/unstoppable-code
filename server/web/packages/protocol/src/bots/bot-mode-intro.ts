import {
  isBotModeAbove,
  type BotMode,
  type EffectiveBotMode,
} from './bot-mode';

const NEGATION =
  /\b(?:never|not|don't|dont|no|cannot|can't|shouldn't|mustn't|forbidden|prohibited|avoid)\b/;

const ACTS_ON_ITS_OWN = new RegExp(
  [
    String.raw`\b(?:merge[sd]?|merging|auto-?merge[sd]?|ship(?:s|ped|ping)?|deploy(?:s|ed|ing)?|releas(?:e|es|ed|ing))\b`,
    String.raw`.*?`,
    '(?:',
    [
      String.raw`\bwithout (?:asking|(?:my |your )?approval|waiting|confirmation|permission|checking|(?:a |human )?review)\b`,
      String.raw`\bautonomously\b`,
      String.raw`\bon (?:its|your) own(?:$| (?:when|if|after|once|and|as)\b)`,
    ].join('|'),
    ')',
  ].join(''),
);

const RECOMMENDATION_IS_A_DECISION = /\brecommendation is a decision\b/;

function normalizeInstructions(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[*_`]/g, '');
}

export function instructionsGrantAutonomy(instructions: string): boolean {
  const clauses = normalizeInstructions(instructions)
    .split(/[.!?;:\n]+/)
    .map((clause) => clause.replace(/\s+/g, ' ').trim())
    .filter((clause) => clause.length > 0);
  return clauses.some(
    (clause) =>
      !NEGATION.test(clause) &&
      (RECOMMENDATION_IS_A_DECISION.test(clause) ||
        ACTS_ON_ITS_OWN.test(clause)),
  );
}

export interface AutopilotIntroInput {
  readonly enabled: boolean;
  readonly customBot: boolean;
  readonly seenAt: string | null;
  readonly override: BotMode | null;
  readonly effective: EffectiveBotMode;
  readonly org: {
    readonly known: boolean;
    readonly maxMode: BotMode | null;
  } | null;
  readonly instructions: string;
}

export function shouldOfferAutopilotIntro(input: AutopilotIntroInput): boolean {
  if (!input.enabled || !input.customBot || input.seenAt !== null) return false;
  if (input.override !== null) return false;
  if (input.effective.mode !== 'decides-small-things') return false;
  if (!mayOfferAutopilot(input.org)) return false;
  return instructionsGrantAutonomy(input.instructions);
}

export function mayOfferAutopilot(org: AutopilotIntroInput['org']): boolean {
  if (org === null) return true;
  return (
    org.known &&
    (org.maxMode === null || !isBotModeAbove('autopilot', org.maxMode))
  );
}

export function parseBotModeIntroSeenAt(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-/.test(value)) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString() === value ? value : null;
}
