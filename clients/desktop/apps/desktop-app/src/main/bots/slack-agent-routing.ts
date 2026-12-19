// ---------------------------------------------------------------------------
// Which agent answers a Slack message (CAN-9804): the Orchestrator or one of
// the owner's custom Bots, picked on the owner's own computer.
//
// - A new conversation from the owner that names a Bot routes to it with no
//   model call: the Bot's whole name, or a distinctive word of it (at least 4
//   letters, not a generic word such as "bot"), as a whole word,
//   case-insensitive. The longest match wins; a tie between Bots is no match.
// - Only when no custom Bot is named, a whole name of the Orchestrator's
//   (the person's name for it, or "Orchestrator", CAN-10062) that addresses
//   it (leads the message, or has several words) routes to it, a thread
//   included. A custom Bot whose name is one of those never routes by
//   name: the Orchestrator keeps it.
// - A thread stays with its agent. Only a new mention that addresses another
//   Bot moves it there: the Bot's whole name, or its name leading the
//   message ("design, mock the dark variant"). A word in passing ("can
//   @alice check the design?") and any untagged follow-up leave the thread
//   where it is.
// - A new conversation is scored by the background helper model, 0 to 100
//   per Bot on its name and description: the highest at or above
//   SLACK_BOT_ROUTING_MIN_SCORE answers, else the Orchestrator. A blocked
//   or failed helper picks the Orchestrator; nothing is substituted.
// - An ambient message (someone else's text, CAN-9801) is never routed by
//   its text and never moves a thread: it goes to the thread's agent, else
//   the Orchestrator, and its turn stays restricted wherever it runs. So a
//   teammate's words never choose the agent an owner's later, unrestricted
//   turn runs in.
// - A person with no Bots (or Bots off) skips all of this: the Orchestrator
//   answers with no added read, write or delay.
// - Telegram (CAN-10498) shares these rules under its own policy: only a
//   message that addresses a Bot (its whole name, or its name leading the
//   person's words) picks one for a new tab, never a word in passing and
//   never the helper model; any other new tab records the Orchestrator.
//
// Logs carry the routing reason only: never the message text, sender,
// channel, thread or a Bot's name.
// ---------------------------------------------------------------------------

import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import {
  SLACK_FOLLOW_UP_NOTE_PREFIX,
  TELEGRAM_NOTE_PREFIX,
} from '@canopy/protocol/remote-control/channels';
import { botNameKey, botNamesFor } from '@canopy/protocol/ui-labels';

/**
 * The lowest helper score that lets a Bot answer a new conversation; below
 * it the Orchestrator answers. The one place to tune it.
 */
export const SLACK_BOT_ROUTING_MIN_SCORE = 60;

/** Words of a Bot's name that never route on their own. */
const GENERIC_NAME_WORDS: ReadonlySet<string> = new Set([
  'bot',
  'bots',
  'agent',
  'agents',
  'assistant',
  'assistants',
  'helper',
  'helpers',
  'the',
  'my',
]);

/** The fewest letters a distinctive word of a Bot's name has. */
const MIN_DISTINCTIVE_LETTERS = 4;

/** One of the owner's custom Bots, as routing sees it. */
export interface SlackRoutingBot {
  readonly botId: BotId;
  readonly name: string;
  readonly description: string | null;
}

export interface SlackRoutingMessage {
  readonly chatId: string;
  /** The text the computer received, the web's bracketed notes included. */
  readonly text: string;
  readonly ambient: boolean;
}

/** Why an agent was picked, for logs and tests. */
export type SlackRoutingReason =
  | 'no_bots'
  | 'ambient'
  | 'name'
  | 'thread'
  | 'triage'
  | 'triage_below_cutoff'
  | 'triage_unavailable'
  /** A new conversation under `addressedOnly` that addresses no Bot. */
  | 'not_addressed'
  /** The chosen Bot's home can't take a turn now. */
  | 'unavailable';

export interface SlackAgentChoice {
  readonly botId: BotId;
  readonly reason: SlackRoutingReason;
  /** The Bot's home was checked for this choice; the caller needn't again. */
  readonly checked?: true;
}

export interface SlackAgentRoutingDeps {
  /** The owner's custom Bots that can answer now; empty while Bots are off. */
  bots(): Promise<readonly SlackRoutingBot[]>;
  /** The Orchestrator's stored name (CAN-10062), null when unreadable. */
  orchestratorName(): Promise<string | null>;
  /** The agent the chat's owner messages go to now, or null for a new one. */
  threadAgent(chatId: string): Promise<BotId | null>;
  recordThreadAgent(chatId: string, botId: BotId): Promise<void>;
  /**
   * Notes that the chat's message went to the Orchestrator without a routing
   * decision (an ambient message, or a helper that couldn't score), so the
   * Orchestrator's record of the chat doesn't make it read as routed there.
   */
  markUnrouted(chatId: string): Promise<void>;
  /**
   * Whether a Bot's home can take a turn now. A Bot that can't is never
   * recorded as a thread's agent; its message goes to the Orchestrator.
   */
  available(botId: BotId): Promise<boolean>;
  /**
   * The helper model's score per Bot for the request, or null when it can't
   * score: blocked by the organization's model policy, failed or timed out.
   */
  score(
    request: string,
    bots: readonly SlackRoutingBot[],
  ): Promise<ReadonlyMap<BotId, number> | null>;
}

/**
 * The person's own words: the text without the bracketed notes the web puts
 * ahead of it, each its own paragraph starting with the channel's
 * `notePrefix` (`[Slack follow-up: …]`, `[Telegram group: …]`), so a note's
 * wording never matches a Bot's name.
 */
function channelRequestText(text: string, notePrefix: string): string {
  const paragraphs = text.split('\n\n');
  let start = 0;
  while (start < paragraphs.length) {
    const paragraph = (paragraphs[start] ?? '').trim();
    if (!(paragraph.startsWith(notePrefix) && paragraph.endsWith(']'))) break;
    start += 1;
  }
  return paragraphs.slice(start).join('\n\n').trim();
}

/**
 * Whether the text is an untagged follow-up (CAN-7832): the web sends one
 * with its `[Slack follow-up: …]` note first. A follow-up never moves a
 * thread to another agent.
 */
export function isSlackFollowUpText(text: string): boolean {
  return text.trimStart().startsWith(SLACK_FOLLOW_UP_NOTE_PREFIX);
}

/**
 * Where the request's own words start: past leading Slack mentions
 * (`<@U123>`, which is how Slack sends them) and punctuation, so
 * "<@U123> design, mock it" leads with "design".
 */
function leadIndex(request: string): number {
  const lead = /^(?:\s|<[@#!][^<>]*>|[^\p{L}\p{N}<])*/u.exec(request);
  return lead === null ? 0 : lead[0].length;
}

/**
 * The request's own prose for name matching: a link reads as its label
 * (`<url|label>` keeps `label`, a bare `<url>` reads as nothing), and a
 * mention of a person, channel or group (`<@…>`, `<#…>`, `<!…>`) reads as
 * nothing, labels included. So a word inside a URL, a channel name like
 * `#design-bot-feedback` or a group like `@design-team` never names a Bot.
 */
function proseOf(request: string): string {
  return request.replace(/<([^<>]*)>/g, (_match, inner: string) => {
    if (/^[@#!]/.test(inner)) return ' ';
    const bar = inner.indexOf('|');
    return bar === -1 ? ' ' : inner.slice(bar + 1);
  });
}

/** A name's words: runs of letters and digits, lowercased. */
function nameWords(name: string): string[] {
  return name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function letterCount(word: string): number {
  return word.match(/\p{L}/gu)?.length ?? 0;
}

/** The phrases a Bot answers to: its whole name, and its distinctive words. */
function namePhrases(name: string): string[][] {
  const words = nameWords(name);
  if (words.length === 0) return [];
  const phrases: string[][] = [words];
  for (const word of words) {
    if (
      letterCount(word) >= MIN_DISTINCTIVE_LETTERS &&
      !GENERIC_NAME_WORDS.has(word)
    )
      phrases.push([word]);
  }
  return phrases;
}

/** Where `phrase` first appears as whole words in `text`, if it does. */
function findPhrase(
  text: string,
  phrase: readonly string[],
): { readonly index: number; readonly length: number } | null {
  // The words are letters and digits only, so they need no escaping.
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])${phrase.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`,
    'iu',
  );
  const found = pattern.exec(text);
  return found === null
    ? null
    : { index: found.index, length: found[0].length };
}

export type SlackNameMatch =
  | {
      readonly kind: 'match';
      readonly botId: BotId;
      /**
       * The request addresses the Bot: its whole name, or its name leading
       * the request. Only such a match moves a thread that has an agent.
       */
      readonly addressed: boolean;
    }
  | { readonly kind: 'tie' }
  | { readonly kind: 'none' };

/**
 * The Bot a request names: the Bot with the longest whole-word match of its
 * name or a distinctive word of it. Two Bots with the same longest match
 * are a tie, which the caller settles without the names. A Bot whose name is
 * only generic words ("Helper Bot") never routes by name, since those words
 * appear in ordinary messages; the helper's score can still pick it.
 */
export function matchBotByName(
  rawRequest: string,
  bots: readonly SlackRoutingBot[],
  /** Words no Bot routes by on their own: the Orchestrator's (CAN-10062). */
  reservedWords: ReadonlySet<string> = new Set(),
): SlackNameMatch {
  const request = proseOf(rawRequest);
  const lead = leadIndex(request);
  let best = 0;
  let winners: { botId: BotId; addressed: boolean }[] = [];
  for (const bot of bots) {
    const words = nameWords(bot.name);
    // A name made only of generic words would match ordinary messages.
    if (words.every((word) => GENERIC_NAME_WORDS.has(word))) continue;
    let length = 0;
    let addressed = false;
    for (const [index, phrase] of namePhrases(bot.name).entries()) {
      if (
        index > 0 &&
        phrase.length === 1 &&
        reservedWords.has(phrase[0] ?? '')
      )
        continue;
      const found = findPhrase(request, phrase);
      if (found === null || found.length <= length) continue;
      length = found.length;
      // The first phrase is the whole name. A one-word name is also one of
      // its distinctive words, so like them it addresses the Bot only when
      // it leads the request.
      addressed = (index === 0 && words.length > 1) || found.index === lead;
    }
    if (length === 0 || length < best) continue;
    if (length > best) {
      best = length;
      winners = [{ botId: bot.botId, addressed }];
    } else if (!winners.some((winner) => winner.botId === bot.botId)) {
      winners.push({ botId: bot.botId, addressed });
    }
  }
  const [only] = winners;
  if (only === undefined) return { kind: 'none' };
  return winners.length === 1
    ? { kind: 'match', botId: only.botId, addressed: only.addressed }
    : { kind: 'tie' };
}

/**
 * The agent a request names (CAN-10062): a custom Bot as matchBotByName
 * finds it, else the Orchestrator by one of its whole names. A custom Bot
 * whose name is one of the Orchestrator's is left out, and no custom Bot
 * matches by a word of its name that is one of them, so the Orchestrator
 * keeps those names. Only a whole name that addresses it (leads the request,
 * or has several words) counts: "the orchestrator failed" in passing, or a
 * word of its custom name, leaves the message to the thread or the scores.
 */
export function matchSlackAgentByName(
  rawRequest: string,
  bots: readonly SlackRoutingBot[],
  orchestratorNames: readonly string[],
): SlackNameMatch {
  const reserved = new Set(orchestratorNames.map(botNameKey));
  // Its one-word names ("Orchestrator", "Jarvis") route to no custom Bot by
  // a word of that Bot's name ("Orchestrator 2", "Jarvis Design").
  const reservedWords = new Set(
    orchestratorNames.flatMap((name) => {
      const words = nameWords(name);
      return words.length === 1 ? words : [];
    }),
  );
  const custom = matchBotByName(
    rawRequest,
    bots.filter((bot) => !reserved.has(botNameKey(bot.name))),
    reservedWords,
  );
  if (custom.kind !== 'none') return custom;
  const request = proseOf(rawRequest);
  const addressed = orchestratorNames.some((name) => {
    const words = nameWords(name);
    if (words.every((word) => GENERIC_NAME_WORDS.has(word))) return false;
    const found = findPhrase(request, words);
    return (
      found !== null && (words.length > 1 || found.index === leadIndex(request))
    );
  });
  return addressed
    ? { kind: 'match', botId: APP_ADVISOR_BOT_ID, addressed: true }
    : { kind: 'none' };
}

/**
 * The Bot the helper's scores pick: the single highest at or above the
 * cutoff. A tie at the top, or nothing that high, picks none.
 */
export function pickByScore(
  scores: ReadonlyMap<BotId, number>,
  bots: readonly SlackRoutingBot[],
): BotId | null {
  let best = -1;
  let winners: BotId[] = [];
  for (const bot of bots) {
    const score = scores.get(bot.botId);
    if (score === undefined || !Number.isFinite(score)) continue;
    if (score > best) {
      best = score;
      winners = [bot.botId];
    } else if (score === best) {
      winners.push(bot.botId);
    }
  }
  const [only] = winners;
  return best >= SLACK_BOT_ROUTING_MIN_SCORE &&
    winners.length === 1 &&
    only !== undefined
    ? only
    : null;
}

/**
 * How one channel routes (CAN-10498): the same thread rules everywhere, with
 * what differs per channel here, so Slack's routing stays as it shipped.
 */
export interface ChannelRoutingPolicy {
  /** The person's own words in the text the computer received. */
  requestText(text: string): string;
  /** A follow-up the web marks as such never moves its thread. */
  isFollowUp(text: string): boolean;
  /**
   * A new conversation goes to a Bot only when it addresses one; anything
   * else records the Orchestrator, with no helper call. Telegram's rule: its
   * direct message is one tab forever, so a word in passing must not bind it.
   */
  readonly addressedOnly: boolean;
}

export const SLACK_ROUTING_POLICY: ChannelRoutingPolicy = {
  requestText: (text) => channelRequestText(text, '[Slack '),
  isFollowUp: isSlackFollowUpText,
  addressedOnly: false,
};

/**
 * Telegram's routing (CAN-10498): only a message that addresses a Bot or the
 * Orchestrator picks or moves the tab, past the web's `[Telegram …]` notes.
 * A Telegram handle (`@design_lead`, `/cmd@somebot`) reads as nothing, so a
 * person's or another bot's username never names a Bot.
 */
export const TELEGRAM_ROUTING_POLICY: ChannelRoutingPolicy = {
  requestText: (text) =>
    channelRequestText(text, TELEGRAM_NOTE_PREFIX).replace(
      /@[A-Za-z0-9_]+/g,
      ' ',
    ),
  isFollowUp: () => false,
  addressedOnly: true,
};

/** The agent that answers a Slack message; see the module comment. */
export function chooseSlackAgent(
  message: SlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
): Promise<SlackAgentChoice> {
  return chooseChannelAgent(message, deps, SLACK_ROUTING_POLICY);
}

/**
 * The agent that answers a channel's message under its policy. The caller
 * runs it one at a time per chat, so two deliveries of one message pick the
 * same agent: the first records it before the second reads it.
 */
export async function chooseChannelAgent(
  message: SlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
  policy: ChannelRoutingPolicy,
): Promise<SlackAgentChoice> {
  const bots = await deps.bots();
  if (bots.length === 0)
    return { botId: APP_ADVISOR_BOT_ID, reason: 'no_bots' };
  const recorded = await deps.threadAgent(message.chatId);
  // A thread whose Bot is gone (deleted, archived or unavailable) is routed
  // again like a new conversation.
  const thread =
    recorded !== null &&
    (recorded === APP_ADVISOR_BOT_ID ||
      bots.some((bot) => bot.botId === recorded))
      ? recorded
      : null;
  if (message.ambient) {
    if (thread === null) await deps.markUnrouted(message.chatId);
    return { botId: thread ?? APP_ADVISOR_BOT_ID, reason: 'ambient' };
  }
  const request = policy.requestText(message.text);
  const orchestratorNames = botNamesFor({
    botId: APP_ADVISOR_BOT_ID,
    name: (await deps.orchestratorName().catch(() => null)) ?? '',
  });
  const named = matchSlackAgentByName(request, bots, orchestratorNames);
  // A new conversation goes to any Bot it names (only one it addresses,
  // under `addressedOnly`); a thread moves only on a new mention that
  // addresses another Bot.
  if (
    named.kind === 'match' &&
    (thread === null
      ? named.addressed || !policy.addressedOnly
      : named.botId === thread ||
        (named.addressed && !policy.isFollowUp(message.text)))
  ) {
    if (named.botId === thread) return { botId: thread, reason: 'name' };
    // The Orchestrator has no Bot home to check.
    if (
      named.botId === APP_ADVISOR_BOT_ID ||
      (await deps.available(named.botId))
    ) {
      await deps.recordThreadAgent(message.chatId, named.botId);
      return { botId: named.botId, reason: 'name', checked: true };
    }
    // A Bot that can't take a turn now leaves the thread as it was.
    if (thread !== null) return { botId: thread, reason: 'thread' };
    await deps.markUnrouted(message.chatId);
    return { botId: APP_ADVISOR_BOT_ID, reason: 'unavailable' };
  }
  if (thread !== null) return { botId: thread, reason: 'thread' };
  if (policy.addressedOnly) {
    await deps.recordThreadAgent(message.chatId, APP_ADVISOR_BOT_ID);
    return { botId: APP_ADVISOR_BOT_ID, reason: 'not_addressed' };
  }
  const scores = await deps.score(request, bots).catch(() => null);
  const picked = scores === null ? null : pickByScore(scores, bots);
  // A helper that couldn't score, or a Bot that can't take a turn now,
  // leaves the thread unrouted, so its next message is routed again. A score
  // under the cutoff is an answer: the thread stays with the Orchestrator,
  // as any thread stays with its agent.
  if (scores === null || (picked !== null && !(await deps.available(picked)))) {
    await deps.markUnrouted(message.chatId);
    return {
      botId: APP_ADVISOR_BOT_ID,
      reason: scores === null ? 'triage_unavailable' : 'unavailable',
    };
  }
  const botId = picked ?? APP_ADVISOR_BOT_ID;
  await deps.recordThreadAgent(message.chatId, botId);
  return picked === null
    ? { botId, reason: 'triage_below_cutoff' }
    : { botId, reason: 'triage', checked: true };
}
