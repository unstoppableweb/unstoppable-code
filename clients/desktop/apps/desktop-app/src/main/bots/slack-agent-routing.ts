import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import {
  SLACK_FOLLOW_UP_NOTE_PREFIX,
  TELEGRAM_NOTE_PREFIX,
} from '@canopy/protocol/remote-control/channels';
import {
  ORCHESTRATOR_LABEL,
  botNameKey,
  botNamesFor,
} from '@canopy/protocol/ui-labels';

export const SLACK_BOT_ROUTING_MIN_SCORE = 60;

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

const MIN_DISTINCTIVE_LETTERS = 4;

export interface SlackRoutingBot {
  readonly botId: BotId;
  readonly name: string;
  readonly description: string | null;
}

export interface SlackRoutingMessage {
  readonly userMessageId: string;
  readonly chatId: string;
  readonly text: string;
  readonly ambient: boolean;
  readonly startedBy?: string;
}

export type SlackRoutingReason =
  | 'no_bots'
  | 'ambient'
  | 'name'
  | 'thread'
  | 'triage'
  | 'triage_below_cutoff'
  | 'triage_unavailable'
  | 'not_addressed'
  | 'unavailable';

export interface SlackAgentChoice {
  readonly botId: BotId;
  readonly reason: SlackRoutingReason;
  readonly checked?: true;
}

export interface SlackAgentRoutingDeps {
  bots(): Promise<readonly SlackRoutingBot[]>;
  orchestratorName(): Promise<string | null>;
  threadAgent(chatId: string): Promise<BotId | null>;
  recordThreadAgent(chatId: string, botId: BotId): Promise<void>;
  markUnrouted(
    chatId: string,
    userMessageId: string,
    options?: { readonly pairOnly: true },
  ): Promise<void>;
  available(botId: BotId): Promise<boolean>;
  score(
    request: string,
    bots: readonly SlackRoutingBot[],
  ): Promise<ReadonlyMap<BotId, number> | null>;
}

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

export function isSlackFollowUpText(text: string): boolean {
  return text.trimStart().startsWith(SLACK_FOLLOW_UP_NOTE_PREFIX);
}

function leadIndex(request: string): number {
  const lead = /^(?:\s|<[@#!][^<>]*>|[^\p{L}\p{N}<])*/u.exec(request);
  return lead === null ? 0 : lead[0].length;
}

function proseOf(request: string): string {
  return request.replace(/<([^<>]*)>/g, (_match, inner: string) => {
    if (/^[@#!]/.test(inner)) return ' ';
    const bar = inner.indexOf('|');
    return bar === -1 ? ' ' : inner.slice(bar + 1);
  });
}

function nameWords(name: string): string[] {
  return name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function letterCount(word: string): number {
  return word.match(/\p{L}/gu)?.length ?? 0;
}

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

function phraseSource(phrase: readonly string[]): string {
  return `(?<![\\p{L}\\p{N}])${phrase.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`;
}

function findPhrase(
  text: string,
  phrase: readonly string[],
): { readonly index: number; readonly length: number } | null {
  const found = new RegExp(phraseSource(phrase), 'iu').exec(text);
  return found === null
    ? null
    : { index: found.index, length: found[0].length };
}

export type SlackNameMatch =
  | {
      readonly kind: 'match';
      readonly botId: BotId;
      readonly addressed: boolean;
    }
  | { readonly kind: 'tie' }
  | { readonly kind: 'none' };

export function matchBotByName(
  rawRequest: string,
  bots: readonly SlackRoutingBot[],
): SlackNameMatch {
  return matchBotInProse(proseOf(rawRequest), bots, new Set());
}

function matchBotInProse(
  request: string,
  bots: readonly SlackRoutingBot[],
  reservedWords: ReadonlySet<string>,
): SlackNameMatch {
  const lead = leadIndex(request);
  let best = 0;
  let winners: { botId: BotId; addressed: boolean }[] = [];
  for (const bot of bots) {
    const words = nameWords(bot.name);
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

const COVERED_NAME = '<';

function coverName(
  request: string,
  name: string,
  others: readonly string[],
): string {
  const covered = nameWords(name);
  if (covered.every((word) => GENERIC_NAME_WORDS.has(word))) return request;
  const sources = [covered, ...others.map(nameWords)]
    .filter((words) => words.length > 0)
    .sort((a, b) => b.join(' ').length - a.join(' ').length)
    .map(phraseSource);
  return request.replace(new RegExp(sources.join('|'), 'giu'), (found) =>
    nameWords(found).join(' ') === covered.join(' ') ? COVERED_NAME : found,
  );
}

export function matchSlackAgentByName(
  rawRequest: string,
  bots: readonly SlackRoutingBot[],
  orchestratorNames: readonly string[],
): SlackNameMatch {
  const request = proseOf(rawRequest);
  const reserved = new Set(orchestratorNames.map(botNameKey));
  const reservedWords = new Set(
    orchestratorNames.flatMap((name) => {
      const words = nameWords(name);
      return words.length === 1 ? words : [];
    }),
  );
  const others = bots.filter((bot) => !reserved.has(botNameKey(bot.name)));
  const chosenNames = orchestratorNames.filter(
    (name) => botNameKey(name) !== botNameKey(ORCHESTRATOR_LABEL),
  );
  const custom = matchBotInProse(
    chosenNames.reduce(
      (text, name) =>
        coverName(
          text,
          name,
          others.map((bot) => bot.name),
        ),
      request,
    ),
    others,
    reservedWords,
  );
  if (custom.kind !== 'none') return custom;
  const defaultWords = nameWords(ORCHESTRATOR_LABEL);
  const chosen = matchBotInProse(
    request,
    chosenNames.map((name) => ({
      botId: APP_ADVISOR_BOT_ID,
      name,
      description: null,
    })),
    new Set(defaultWords),
  );
  return findPhrase(request, defaultWords)?.index === leadIndex(request)
    ? { kind: 'match', botId: APP_ADVISOR_BOT_ID, addressed: true }
    : chosen;
}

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

export interface ChannelRoutingPolicy {
  requestText(text: string): string;
  isFollowUp(text: string): boolean;
  readonly addressedOnly: boolean;
}

export const SLACK_ROUTING_POLICY: ChannelRoutingPolicy = {
  requestText: (text) => channelRequestText(text, '[Slack '),
  isFollowUp: isSlackFollowUpText,
  addressedOnly: false,
};

export const TELEGRAM_ROUTING_POLICY: ChannelRoutingPolicy = {
  requestText: (text) =>
    channelRequestText(text, TELEGRAM_NOTE_PREFIX).replace(
      /@[A-Za-z0-9_]+/g,
      ' ',
    ),
  isFollowUp: () => false,
  addressedOnly: true,
};

export function chooseSlackAgent(
  message: SlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
): Promise<SlackAgentChoice> {
  return chooseChannelAgent(message, deps, SLACK_ROUTING_POLICY);
}

export async function chooseChannelAgent(
  message: SlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
  policy: ChannelRoutingPolicy,
): Promise<SlackAgentChoice> {
  const bots = await deps.bots();
  if (bots.length === 0)
    return { botId: APP_ADVISOR_BOT_ID, reason: 'no_bots' };
  const known = (botId: string | null): BotId | null =>
    botId === APP_ADVISOR_BOT_ID
      ? APP_ADVISOR_BOT_ID
      : (bots.find((bot) => bot.botId === botId)?.botId ?? null);
  const recorded = known(await deps.threadAgent(message.chatId));
  const started =
    message.startedBy === undefined
      ? null
      : (known(message.startedBy) ?? APP_ADVISOR_BOT_ID);
  if (recorded === null && started !== null)
    await deps.recordThreadAgent(message.chatId, started);
  if (message.ambient) {
    const agent = started ?? recorded;
    if (agent === null)
      await deps.markUnrouted(message.chatId, message.userMessageId);
    return { botId: agent ?? APP_ADVISOR_BOT_ID, reason: 'ambient' };
  }
  const thread = recorded ?? started;
  const request = policy.requestText(message.text);
  const orchestratorNames = botNamesFor({
    botId: APP_ADVISOR_BOT_ID,
    name: (await deps.orchestratorName().catch(() => null)) ?? '',
  });
  const named = matchSlackAgentByName(request, bots, orchestratorNames);
  if (
    named.kind === 'match' &&
    (thread === null
      ? named.addressed || !policy.addressedOnly
      : named.botId === thread ||
        (named.addressed && !policy.isFollowUp(message.text)))
  ) {
    if (named.botId === thread) return { botId: thread, reason: 'name' };
    if (
      named.botId === APP_ADVISOR_BOT_ID ||
      (await deps.available(named.botId))
    ) {
      await deps.recordThreadAgent(message.chatId, named.botId);
      return { botId: named.botId, reason: 'name', checked: true };
    }
    if (thread === APP_ADVISOR_BOT_ID)
      await deps.markUnrouted(message.chatId, message.userMessageId, {
        pairOnly: true,
      });
    if (thread !== null) return { botId: thread, reason: 'thread' };
    await deps.markUnrouted(message.chatId, message.userMessageId);
    return { botId: APP_ADVISOR_BOT_ID, reason: 'unavailable' };
  }
  if (thread !== null) return { botId: thread, reason: 'thread' };
  if (policy.addressedOnly) {
    await deps.recordThreadAgent(message.chatId, APP_ADVISOR_BOT_ID);
    return { botId: APP_ADVISOR_BOT_ID, reason: 'not_addressed' };
  }
  const scores = await deps.score(request, bots).catch(() => null);
  const picked = scores === null ? null : pickByScore(scores, bots);
  if (scores === null || (picked !== null && !(await deps.available(picked)))) {
    await deps.markUnrouted(message.chatId, message.userMessageId);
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
