// ---------------------------------------------------------------------------
// Whose agent wrote a Slack post (CAN-9800). Every Unstoppable post comes from
// one shared bot, so each one an agent writes starts with a small context
// line naming the owner: "Aaron's agent" for the Orchestrator, "Aaron's
// Design bot" for a named Bot, with the owner's own profile picture when
// they have one. The posting code adds it; the model never writes it.
//
// The name is the owner's Slack display name, or their full Slack name when
// the display name is blank (`users.info`, cached per workspace bot and Slack
// user). The picture is the owner's Unstoppable Code profile picture
// (`User.image`), never an organization-specific override, and only when it
// is an absolute https URL Slack can fetch.
//
// `resolve` looks the owner up (Slack and the database); `peek` reads only
// the cache, for a send that must not wait on either. The reply worker
// resolves before it reserves a post and peeks while it sends.
//
// A post is a context block, then the body in section blocks. Its plain
// `text`, which notifications and search show, is the line, a blank line and
// the body. A keyed read-back drops the line again, so a status card's edit
// starts from its body and never doubles it.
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
   * Slack refused the owner's picture: show the line alone, for an hour even
   * across refreshes, unless the owner changes their picture.
   */
  forgetImage(owner: SlackAttributionOwner): void;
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
  now(): Date;
  readonly logger: {
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

interface CachedOwner {
  /** The owner's name, unescaped; empty after a failed lookup. */
  readonly name: string;
  readonly imageUrl: string | null;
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

function lineOf(
  found: CachedOwner,
  agent: ChannelPostAgent,
): SlackAttribution | null {
  if (found.name === '') return null;
  return {
    text: slackAttributionText(found.name, agent),
    imageUrl: found.imageUrl,
  };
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
  /** Pictures Slack refused, by owner, so a refresh doesn't bring them back. */
  const refusedImages = new Map<string, { url: string; until: number }>();

  /** Sets a bounded, oldest-first map's entry. */
  function bounded<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    if (map.size >= CACHE_MAX_ENTRIES) {
      const oldest = map.keys().next();
      if (oldest.done !== true) map.delete(oldest.value);
    }
    map.set(key, value);
  }

  function refused(key: string, imageUrl: string | null): boolean {
    const record = refusedImages.get(key);
    return (
      record !== undefined &&
      record.url === imageUrl &&
      record.until > deps.now().getTime()
    );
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
      const [info, imageUrl] = await Promise.all([
        deps.userInfo(owner.botToken, owner.slackUserId),
        imageOf(owner.userId),
      ]);
      if (!info.ok) return missed(key, info.error);
      const name = slackOwnerName(info.body);
      if (name === '') return missed(key, 'no_name');
      return remember(key, {
        name,
        imageUrl: refused(key, imageUrl) ? null : imageUrl,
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
      if (cached !== null) return lineOf(cached, owner.agent);
      let pending = inFlight.get(key);
      if (pending === undefined) {
        pending = lookUp(key, owner).finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      return lineOf(await pending, owner.agent);
    },
    peek: (owner) => {
      const cached = fresh(keyOf(owner));
      return cached === null ? null : lineOf(cached, owner.agent);
    },
    forgetImage: (owner) => {
      const key = keyOf(owner);
      const cached = cache.get(key);
      if (cached === undefined || cached.imageUrl === null) return;
      bounded(refusedImages, key, {
        url: cached.imageUrl,
        until: deps.now().getTime() + SLACK_ATTRIBUTION_CACHE_TTL_MS,
      });
      cache.set(key, { ...cached, imageUrl: null });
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

/**
 * A posted message's body: its text without the attribution line. Only a
 * message whose first block is a context line that its text starts with
 * (then a blank line) loses it, so no other text is ever cut.
 */
export function slackPostedBody(
  text: string,
  blocks: readonly unknown[] | undefined,
): string {
  const line = postedLine(blocks);
  if (line === null) return text;
  if (text === line) return '';
  return text.startsWith(`${line}\n\n`) ? text.slice(line.length + 2) : text;
}
