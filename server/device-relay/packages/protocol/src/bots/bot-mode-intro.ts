/**
 * Bot modes release (CAN-10161): the one-time "switch to Autopilot?" card
 * offered in a Bot's chat when its saved instructions already let it act on
 * its own. Two pure rules live here: the instruction check and when the card
 * is offered. Neither writes anything; only the person's typed AUTOPILOT
 * confirmation switches a Bot. Pure: no I/O.
 */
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

/** Lower case, straight quotes, no markdown emphasis, one space. */
function normalizeInstructions(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[*_`]/g, '');
}

/**
 * Whether a Bot's saved instructions already grant it autonomy: they say it
 * merges or ships without asking, or that a recommendation is a decision.
 * A small allow-list read clause by clause; a clause that holds a negation
 * never counts. It is a heuristic: a miss only means no card, and a false
 * match only offers one.
 */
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
  /** `canopy-desktop-bot-modes`. */
  readonly enabled: boolean;
  /** False for the Orchestrator: the intro's seen stamp is a custom Bot setting. */
  readonly customBot: boolean;
  /** When the card was first shown, or `null` if never. */
  readonly seenAt: string | null;
  /** The Bot's own stored mode, or `null` when it follows a default. */
  readonly override: BotMode | null;
  readonly effective: EffectiveBotMode;
  /**
   * The workspace organization's policy as read: `null` in Personal.
   * `known` is false when it could not be read.
   */
  readonly org: {
    readonly known: boolean;
    readonly maxMode: BotMode | null;
  } | null;
  readonly instructions: string;
}

/**
 * Whether to offer the card: Bot modes on, a custom Bot that has never been
 * shown it, follows a default that is Decides small things, may be switched
 * to Autopilot here, and whose instructions grant autonomy. Anything unknown
 * offers nothing.
 */
export function shouldOfferAutopilotIntro(input: AutopilotIntroInput): boolean {
  if (!input.enabled || !input.customBot || input.seenAt !== null) return false;
  if (input.override !== null) return false;
  if (input.effective.mode !== 'decides-small-things') return false;
  if (!mayOfferAutopilot(input.org)) return false;
  return instructionsGrantAutonomy(input.instructions);
}

/**
 * Whether a card may offer Autopilot in the workspace context: Personal
 * (`null`), or an organization whose policy was read and whose maximum is
 * not below Autopilot. The one check the release card and the approval
 * streak card (CAN-10160) offer by.
 */
export function mayOfferAutopilot(org: AutopilotIntroInput['org']): boolean {
  if (org === null) return true;
  return (
    org.known &&
    (org.maxMode === null || !isBotModeAbove('autopilot', org.maxMode))
  );
}

/**
 * A stored "first shown" time as read: an ISO 8601 UTC string exactly as
 * `Date.toISOString()` writes it, else `null`.
 */
export function parseBotModeIntroSeenAt(value: unknown): string | null {
  // Four-digit years only, as the protocol's ISO datetime schema accepts.
  if (typeof value !== 'string' || !/^\d{4}-/.test(value)) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString() === value ? value : null;
}
