// ---------------------------------------------------------------------------
// Whose agent wrote a Slack post (CAN-9800). Every Unstoppable post comes from
// one shared bot, so each one an agent writes starts with a small context
// line naming the owner: "Aaron's agent" for the Orchestrator, "Aaron's
// Design bot" for a named Bot, with a picture when there is one. The posting
// code adds it; the model never writes it.
//
// The name is the owner's Slack display name, or their full Slack name when
// the display name is blank (`users.info`, cached per workspace bot and Slack
// user). The picture is the agent's own (a named Bot's or the Orchestrator's),
// when its turn status carried one that is among the owner's Bot pictures in
// their cloud account (the signed-in desktop uploads a Bot's image avatar
// there; see `lib/bots/bot-avatar-image.ts`). Otherwise it is the owner's
// Unstoppable Code profile picture (`User.image`), never an
// organization-specific override. Either is shown only as an absolute https
// URL Slack can fetch.
//
// Pictures are judged one URL at a time: a Bot's picture is never cached in
// the owner's place, two Bots of one owner each show their own, and a picture
// Slack refused stays off for an hour while the next one in line (the
// owner's, after a Bot's) still shows.
//
// `resolve` looks the owner up (Slack and the database); `peek` reads only
// the cache, for a send that must not wait on either. The reply worker
// resolves before it reserves a post and peeks while it sends.
//
// A post is a context block, then the body in section blocks. Its plain
// `text`, which notifications and search show, is the line, a blank line and
// the body. A keyed read-back takes the body from the sections, never from
// that text (CAN-10211), so a status card's edit starts from its body and
// never doubles the line.
//
// Logs carry Slack error codes only: never names, picture URLs or IDs.
// ---------------------------------------------------------------------------

import 'server-only';
import type { ChannelPostAgent } from '@/lib/messaging-channels/core/contract';
import { escapeSlackText } from './dispatch-copy';
import type {
  SlackApiResult,
  SlackContextElement,
  SlackMessageBlock,
} from './web-api';

/** The longest text one section block takes. */
const SLACK_SECTION_TEXT_MAX = 3_000;
/** How long a looked-up owner is reused. */
const SLACK_ATTRIBUTION_CACHE_TTL_MS = 60 * 60_000;
/**
 * How long a failed lookup is reused. A lookup that can't succeed until
 * something changes (no `users:read`, no such user, no name) is retried as
 * rarely as a found owner; any other failure after a minute.
 */
const MISS_TTL_MS = 60_000;
const LASTING_MISSES: ReadonlySet<string> = new Set([
  'missing_scope',
  'user_not_found',
  'user_not_visible',
  'no_name',
]);
/**
 * `resolve` refreshes an entry this close to expiry, so a send that `peek`s
 * up to a reply attempt's length later still finds it.
 */
const REFRESH_AHEAD_MS = 2 * 60_000;
/** How long the owner's posts go out as the plain body after Slack refused
 * blocks that had no picture. */
const BLOCKS_REFUSED_TTL_MS = 10 * 60_000;
/** The picture read's bound; past it the line shows alone. */
const IMAGE_READ_TIMEOUT_MS = 2_000;
/** How many owners the cache holds; the oldest goes first. */
const CACHE_MAX_ENTRIES = 500;
/** Slack's display names stop at 80 characters. */
const NAME_MAX = 80;
const IMAGE_ALT_TEXT = 'Profile picture';
const CODE_FENCE = '```';

/** The line a post starts with, ready for Slack. */
export interface SlackAttribution {
  /** The line as escaped mrkdwn, such as `Aaron's agent`. */
  readonly text: string;
  /** An absolute https URL; null shows the line alone. */
  readonly imageUrl: string | null;
}

/**
 * Whether a URL is one of an owner's Bot pictures in their cloud account.
 * Pure and synchronous, so a cached owner answers without a lookup.
 */
export type SlackBotImageCheck = (url: string) => boolean;

/** The owner a post speaks for, as the egress knows them. */
export interface SlackAttributionOwner {
  readonly botToken: string;
  /** The install's bot user: one per workspace, so the cache's scope. */
  readonly botUserId: string;
  readonly slackUserId: string;
  /** The owner's account, for their profile picture. */
  readonly userId: number;
  readonly agent: ChannelPostAgent;
}

export interface SlackAttributionResolver {
  /**
   * The owner's line, looked up when the cache has no fresh answer; null
   * when Slack names nobody. Concurrent lookups of one owner share one.
   * Never throws.
   */
  resolve(owner: SlackAttributionOwner): Promise<SlackAttribution | null>;
  /** The cached line, with no lookup; null when none is cached. */
  peek(owner: SlackAttributionOwner): SlackAttribution | null;
  /**
   * Slack refused `imageUrl`, the picture a post of the owner's line showed:
   * leave that picture out for an hour, even across refreshes. The line then
   * shows the next picture in line (the owner's, after a Bot's), or none. A
   * changed picture is a new URL, so it shows.
   */
  forgetImage(owner: SlackAttributionOwner, imageUrl: string): void;
  /**
   * Slack refused blocks that had no picture: the owner's posts go out as
   * the plain body for a while.
   */
  refuseBlocks(owner: SlackAttributionOwner): void;
  /** Whether the owner's posts go out as the plain body. */
  blocksRefused(owner: SlackAttributionOwner): boolean;
}

/** A post's plain text and blocks; no blocks for an empty post. */
export interface SlackAttributedMessage {
  readonly text: string;
  readonly blocks?: readonly SlackMessageBlock[];
}

export interface SlackAttributionDeps {
  /** `users.info`; needs `users:read`. Never throws. */
  userInfo(token: string, user: string): Promise<SlackApiResult>;
  /** The owner's `User.image`; null when they have none. */
  ownerImage(userId: number): Promise<string | null>;
  /**
   * Which URLs are the owner's own Bot pictures; null when none can be
   * (no such account, or storage unavailable).
   */
  ownerBotImages(userId: number): Promise<SlackBotImageCheck | null>;
  now(): Date;
  readonly logger: {
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

interface CachedOwner {
  /** The owner's name, unescaped; empty after a failed lookup. */
  readonly name: string;
  /** The owner's profile picture. */
  readonly imageUrl: string | null;
  readonly botImages: SlackBotImageCheck | null;
  readonly expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: unknown, field: string): string {
  if (!isRecord(record)) return '';
  const value = record[field];
  return typeof value === 'string' ? oneLine(value) : '';
}

/** Whitespace runs as single spaces, trimmed and cut to Slack's name limit. */
function oneLine(value: string): string {
  // Cut by code points, so an emoji at the limit is never split in half.
  return Array.from(value.replace(/\s+/g, ' ').trim())
    .slice(0, NAME_MAX)
    .join('')
    .trim();
}

/**
 * The name `users.info` gives: the display name, else the full name, else
 * the username. Empty when Slack gives none.
 */
function slackOwnerName(body: Record<string, unknown>): string {
  const user = body.user;
  const profile = isRecord(user) ? user.profile : undefined;
  return (
    stringField(profile, 'display_name') ||
    stringField(profile, 'real_name') ||
    stringField(user, 'real_name') ||
    stringField(user, 'name')
  );
}

/** A picture Slack can fetch: an absolute https URL, or none. */
function slackImageUrl(image: string | null): string | null {
  if (image === null) return null;
  let url: URL;
  try {
    url = new URL(image);
  } catch {
    return null;
  }
  return url.protocol === 'https:' ? url.toString() : null;
}

/**
 * The agent's label: "agent" for the Orchestrator (and a Bot with no name);
 * a named Bot's name with "bot" after it, unless the name already ends in
 * the word "bot" or "bots" ("Design bots" stays as written, CAN-9804).
 */
function agentLabel(agent: ChannelPostAgent): string {
  if (agent.kind === 'orchestrator') return 'agent';
  const name = oneLine(agent.name);
  if (name === '') return 'agent';
  return /\bbots?$/i.test(name) ? name : `${name} bot`;
}

/**
 * The line's words, escaped: `Aaron's agent`, `Aaron's Design bot`. Slack's
 * three reserved characters are escaped and the context text is verbatim, so
 * a name can't broadcast, mention or link anyone.
 */
export function slackAttributionText(
  ownerName: string,
  agent: ChannelPostAgent,
): string {
  return escapeSlackText(`${oneLine(ownerName)}'s ${agentLabel(agent)}`);
}

/** The cache's key: one per workspace bot, Slack user and account. */
function keyOf(owner: SlackAttributionOwner): string {
  return `${owner.botUserId}/${owner.slackUserId}/${owner.userId}`;
}

/**
 * The pictures a line may show, best first: the agent's own, a named Bot's or
 * the Orchestrator's (only one of the owner's Bot pictures), then the owner's.
 */
function picturesOf(found: CachedOwner, agent: ChannelPostAgent): string[] {
  const pictures: string[] = [];
  if (agent.imageUrl !== undefined) {
    const botImage = slackImageUrl(agent.imageUrl);
    if (botImage !== null && found.botImages?.(botImage) === true) {
      pictures.push(botImage);
    }
  }
  if (found.imageUrl !== null) pictures.push(found.imageUrl);
  return pictures;
}

/** Resolves after `ms` with `fallback`, unless `work` settles first. */
async function within<R>(
  work: Promise<R>,
  ms: number,
  fallback: R,
): Promise<R> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<R>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Looks owners up once per workspace bot and Slack user, for an hour. */
export function createSlackAttributionResolver(
  deps: SlackAttributionDeps,
): SlackAttributionResolver {
  const cache = new Map<string, CachedOwner>();
  const inFlight = new Map<string, Promise<CachedOwner>>();
  const blocksRefusedUntil = new Map<string, number>();
  /**
   * When each picture Slack refused for an owner shows again, by owner and
   * URL, so a refresh doesn't bring it back.
   */
  const refusedImages = new Map<string, number>();

  /** Sets a bounded, oldest-first map's entry. */
  function bounded<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    if (map.size >= CACHE_MAX_ENTRIES) {
      const oldest = map.keys().next();
      if (oldest.done !== true) map.delete(oldest.value);
    }
    map.set(key, value);
  }

  function refusedKey(key: string, url: string): string {
    return `${key}\n${url}`;
  }

  function refused(key: string, url: string): boolean {
    const until = refusedImages.get(refusedKey(key, url));
    return until !== undefined && until > deps.now().getTime();
  }

  /** The picture the owner's line shows: the first one Slack hasn't refused. */
  function pictureOf(
    key: string,
    found: CachedOwner,
    agent: ChannelPostAgent,
  ): string | null {
    return picturesOf(found, agent).find((url) => !refused(key, url)) ?? null;
  }

  function lineOf(
    key: string,
    found: CachedOwner,
    agent: ChannelPostAgent,
  ): SlackAttribution | null {
    if (found.name === '') return null;
    return {
      text: slackAttributionText(found.name, agent),
      imageUrl: pictureOf(key, found, agent),
    };
  }

  async function botImagesOf(
    userId: number,
  ): Promise<SlackBotImageCheck | null> {
    try {
      return await within(
        deps.ownerBotImages(userId),
        IMAGE_READ_TIMEOUT_MS,
        null,
      );
    } catch {
      deps.logger.warn('slack_attribution.bot_images_unavailable');
      return null;
    }
  }

  async function imageOf(userId: number): Promise<string | null> {
    try {
      return slackImageUrl(
        await within(deps.ownerImage(userId), IMAGE_READ_TIMEOUT_MS, null),
      );
    } catch {
      deps.logger.warn('slack_attribution.image_unavailable');
      return null;
    }
  }

  function remember(key: string, entry: CachedOwner): CachedOwner {
    bounded(cache, key, entry);
    return entry;
  }

  function missed(key: string, slackError: string): CachedOwner {
    deps.logger.warn('slack_attribution.name_unavailable', { slackError });
    const ttl = LASTING_MISSES.has(slackError)
      ? SLACK_ATTRIBUTION_CACHE_TTL_MS
      : MISS_TTL_MS;
    return remember(key, {
      name: '',
      imageUrl: null,
      botImages: null,
      expiresAt: deps.now().getTime() + ttl,
    });
  }

  /**
   * The cached entry while it has more than `ahead` ms left. A miss keeps
   * its own short life: looking ahead would retry it on every call.
   */
  function fresh(key: string, ahead = 0): CachedOwner | null {
    const cached = cache.get(key);
    if (cached === undefined) return null;
    const margin = cached.name === '' ? 0 : ahead;
    return cached.expiresAt - margin > deps.now().getTime() ? cached : null;
  }

  async function lookUp(
    key: string,
    owner: SlackAttributionOwner,
  ): Promise<CachedOwner> {
    try {
      const [info, imageUrl, botImages] = await Promise.all([
        deps.userInfo(owner.botToken, owner.slackUserId),
        imageOf(owner.userId),
        botImagesOf(owner.userId),
      ]);
      if (!info.ok) return missed(key, info.error);
      const name = slackOwnerName(info.body);
      if (name === '') return missed(key, 'no_name');
      return remember(key, {
        name,
        imageUrl,
        botImages,
        expiresAt: deps.now().getTime() + SLACK_ATTRIBUTION_CACHE_TTL_MS,
      });
    } catch {
      return missed(key, 'lookup_failed');
    }
  }

  return {
    resolve: async (owner) => {
      const key = keyOf(owner);
      const cached = fresh(key, REFRESH_AHEAD_MS);
      if (cached !== null) return lineOf(key, cached, owner.agent);
      let pending = inFlight.get(key);
      if (pending === undefined) {
        pending = lookUp(key, owner).finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      return lineOf(key, await pending, owner.agent);
    },
    peek: (owner) => {
      const key = keyOf(owner);
      const cached = fresh(key);
      return cached === null ? null : lineOf(key, cached, owner.agent);
    },
    forgetImage: (owner, imageUrl) => {
      bounded(
        refusedImages,
        refusedKey(keyOf(owner), imageUrl),
        deps.now().getTime() + SLACK_ATTRIBUTION_CACHE_TTL_MS,
      );
    },
    refuseBlocks: (owner) => {
      bounded(
        blocksRefusedUntil,
        keyOf(owner),
        deps.now().getTime() + BLOCKS_REFUSED_TTL_MS,
      );
    },
    blocksRefused: (owner) => {
      const until = blocksRefusedUntil.get(keyOf(owner));
      return until !== undefined && until > deps.now().getTime();
    },
  };
}

/** Code, and entities Slack already reads (`<…>`): left as they are. */
const PROTECTED_RUN = /(```[\s\S]*?```|`[^`\n]*`|<[^>\n]*>)/;
/**
 * A bare http(s) link after a line start, a space or an opening mark. A `|`
 * ends it: inside `<…>` it would start a label, which could show one address
 * and open another.
 */
const BARE_LINK = /(^|[\s(*_~])(https?:\/\/[^\s<>|]+)/g;
/** What a sentence puts after a link, which is not part of it. */
const LINK_TAIL = /[.,;:!?'")\]]+$/;

/**
 * Wraps bare links in Slack's explicit `<url>` form, outside code and
 * existing entities. A section skips Slack's automatic parsing (so a plain
 * `@here` stays text), which would otherwise leave a bare link unlinked.
 */
function linkBareUrls(text: string): string {
  return text
    .split(PROTECTED_RUN)
    .map((run, index) =>
      index % 2 === 1
        ? run
        : run.replace(BARE_LINK, (_match, lead: string, url: string) => {
            let link = url.slice(
              0,
              url.length - (LINK_TAIL.exec(url)?.[0] ?? '').length,
            );
            // Keep a `)` that closes a `(` inside the link (`…/Foo_(bar)`).
            while (
              url.charAt(link.length) === ')' &&
              link.split('(').length > link.split(')').length
            ) {
              link = url.slice(0, link.length + 1);
            }
            // A formatting mark closes the link only when it also opened it.
            if ('*_~'.includes(lead) && lead !== '' && link.endsWith(lead)) {
              link = link.slice(0, -1);
            }
            return `${lead}<${link}>${url.slice(link.length)}`;
          }),
    )
    .join('');
}

/**
 * A body section. `verbatim` keeps Slack's automatic parsing off, as the
 * plain `text` posts had it: no plain `@here` broadcast, no channel links.
 */
function section(text: string): SlackMessageBlock {
  return { type: 'section', text: { type: 'mrkdwn', text, verbatim: true } };
}

/**
 * Where to cut `text` at or before `max`: a newline, else a space, and never
 * inside a `<…>` entity (a link with a label).
 */
function cutAt(text: string, max: number): number {
  const newline = text.lastIndexOf('\n', max);
  const space = text.lastIndexOf(' ', max);
  const at = newline > 0 ? newline : space > 0 ? space : max;
  const open = text.lastIndexOf('<', at);
  return open > 0 && open > text.lastIndexOf('>', at) ? open : at;
}

/**
 * How many code-block fences `chunk` opens or closes: lines that start with
 * a fence and hold no second one (a one-line code block neither opens nor
 * closes one).
 */
function fenceCount(chunk: string): number {
  return chunk.split('\n').filter((line) => {
    const trimmed = line.trimStart();
    return (
      trimmed.startsWith(CODE_FENCE) &&
      !trimmed.slice(CODE_FENCE.length).includes(CODE_FENCE)
    );
  }).length;
}

/**
 * The body as section texts of at most `max` characters, cut at line breaks
 * (else spaces, else hard). A cut inside a code block closes it and opens it
 * again, so each section renders on its own.
 */
function slackBodySections(
  body: string,
  max: number = SLACK_SECTION_TEXT_MAX,
): string[] {
  const sections: string[] = [];
  let rest = body;
  let reopen = false;
  while (rest.length > 0) {
    const head = reopen ? `${CODE_FENCE}\n` : '';
    // Room for a closing fence, in case this cut lands inside a code block.
    const room = max - head.length - CODE_FENCE.length - 1;
    if (head.length + rest.length <= max) {
      sections.push(head + rest);
      break;
    }
    const at = cutAt(rest, room);
    let chunk = rest.slice(0, at);
    rest = rest.slice(at).replace(/^[\n ]/, '');
    const inFence: boolean = reopen !== (fenceCount(chunk) % 2 === 1);
    if (inFence) chunk = `${chunk}\n${CODE_FENCE}`;
    if (chunk.trim() !== '') sections.push(head + chunk);
    reopen = inFence;
  }
  return sections;
}

/**
 * A post's blocks and plain text: the line (when there is one), then the
 * body. The text starts with the same words, for notifications and search.
 * A post with neither a line nor a body sends no blocks.
 */
export function slackAttributedMessage(
  attribution: SlackAttribution | null,
  body: string,
): SlackAttributedMessage {
  const sections =
    body.trim() === '' ? [] : slackBodySections(linkBareUrls(body));
  const blocks = sections.map(section);
  if (attribution === null) {
    return blocks.length === 0 ? { text: body } : { text: body, blocks };
  }
  const elements: SlackContextElement[] = [
    { type: 'mrkdwn', text: attribution.text, verbatim: true },
  ];
  if (attribution.imageUrl !== null) {
    elements.unshift({
      type: 'image',
      image_url: attribution.imageUrl,
      alt_text: IMAGE_ALT_TEXT,
    });
  }
  return {
    text: body === '' ? attribution.text : `${attribution.text}\n\n${body}`,
    blocks: [{ type: 'context', elements }, ...blocks],
  };
}

/** The line a posted message's first block shows, when it is the line's. */
function postedLine(blocks: readonly unknown[] | undefined): string | null {
  const first = blocks?.[0];
  if (!isRecord(first) || first.type !== 'context') return null;
  const elements = first.elements;
  if (!Array.isArray(elements)) return null;
  for (const element of elements) {
    if (
      isRecord(element) &&
      element.type === 'mrkdwn' &&
      typeof element.text === 'string'
    ) {
      return element.text;
    }
  }
  return null;
}

/** A section block's mrkdwn text, or null for any other block. */
function sectionText(block: unknown): string | null {
  if (!isRecord(block) || block.type !== 'section') return null;
  const text = block.text;
  if (!isRecord(text) || text.type !== 'mrkdwn') return null;
  return typeof text.text === 'string' ? text.text : null;
}

/**
 * The body a message's blocks hold, when they are the ones
 * `slackAttributedMessage` sends: an optional context line, then sections.
 * The sections are joined where `slackBodySections` cut them, and a code
 * block it closed at a cut and opened again is one block again, so an edit
 * that sends the body back never grows it. Null for any other blocks, and
 * for none after the line (an empty body's text is the line alone).
 */
function postedSectionsBody(
  blocks: readonly unknown[] | undefined,
): string | null {
  if (blocks === undefined) return null;
  const rest = postedLine(blocks) === null ? blocks : blocks.slice(1);
  if (rest.length === 0) return null;
  const close = `\n${CODE_FENCE}`;
  const reopen = `${CODE_FENCE}\n`;
  let body: string | null = null;
  for (const block of rest) {
    const text = sectionText(block);
    if (text === null) return null;
    if (body === null) body = text;
    else if (body.endsWith(close) && text.startsWith(reopen)) {
      body = `${body.slice(0, -close.length)}\n${text.slice(reopen.length)}`;
    } else body = `${body}\n${text}`;
  }
  return body;
}

/**
 * A posted message's body, without the attribution line (CAN-10211). For a
 * message we sent as blocks it is the sections' text: Slack returns such a
 * message's `text` fallback with its line breaks as spaces, so that copy
 * can't give back the line, the blank lines or a card's status line. A
 * message with other blocks (Slack's own, on a plain post) or none is read
 * from its text, and loses the line only when its first block is a context
 * line that its text starts with (then a blank line).
 */
export function slackPostedBody(
  text: string,
  blocks: readonly unknown[] | undefined,
): string {
  const sections = postedSectionsBody(blocks);
  if (sections !== null) return sections;
  const line = postedLine(blocks);
  if (line === null) return text;
  if (text === line) return '';
  return text.startsWith(`${line}\n\n`) ? text.slice(line.length + 2) : text;
}
