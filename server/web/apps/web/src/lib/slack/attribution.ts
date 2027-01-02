import 'server-only';
import type { ChannelPostAgent } from '@/lib/messaging-channels/core/contract';
import { escapeSlackText } from './dispatch-copy';
import type {
  SlackApiResult,
  SlackContextElement,
  SlackMessageBlock,
} from './web-api';

const SLACK_SECTION_TEXT_MAX = 3_000;
const SLACK_ATTRIBUTION_CACHE_TTL_MS = 60 * 60_000;
const MISS_TTL_MS = 60_000;
const LASTING_MISSES: ReadonlySet<string> = new Set([
  'missing_scope',
  'user_not_found',
  'user_not_visible',
  'no_name',
]);
const REFRESH_AHEAD_MS = 2 * 60_000;
const BLOCKS_REFUSED_TTL_MS = 10 * 60_000;
const IMAGE_READ_TIMEOUT_MS = 2_000;
const CACHE_MAX_ENTRIES = 500;
const NAME_MAX = 80;
const IMAGE_ALT_TEXT = 'Profile picture';
const CODE_FENCE = '```';

export interface SlackAttribution {
  readonly name: string;
  readonly text: string;
  readonly imageUrl: string | null;
}

export type SlackBotImageCheck = (url: string) => boolean;

export interface SlackAttributionOwner {
  readonly botToken: string;
  readonly botUserId: string;
  readonly slackUserId: string;
  readonly userId: number;
  readonly agent: ChannelPostAgent;
}

export interface SlackAttributionResolver {
  resolve(owner: SlackAttributionOwner): Promise<SlackAttribution | null>;
  peek(owner: SlackAttributionOwner): SlackAttribution | null;
  forgetImage(owner: SlackAttributionOwner, imageUrl: string): void;
  refuseBlocks(owner: SlackAttributionOwner): void;
  blocksRefused(owner: SlackAttributionOwner): boolean;
}

export interface SlackAttributedMessage {
  readonly text: string;
  readonly blocks?: readonly SlackMessageBlock[];
}

export interface SlackAttributionDeps {
  userInfo(token: string, user: string): Promise<SlackApiResult>;
  ownerImage(userId: number): Promise<string | null>;
  ownerBotImages(userId: number): Promise<SlackBotImageCheck | null>;
  now(): Date;
  readonly logger: {
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

interface CachedOwner {
  readonly name: string;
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

function oneLine(value: string): string {
  return Array.from(value.replace(/\s+/g, ' ').trim())
    .slice(0, NAME_MAX)
    .join('')
    .trim();
}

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

function agentLabel(agent: ChannelPostAgent): string {
  if (agent.kind === 'orchestrator') return 'agent';
  const name = oneLine(agent.name);
  if (name === '') return 'agent';
  return /\bbots?$/i.test(name) ? name : `${name} bot`;
}

function slackAgentName(ownerName: string, agent: ChannelPostAgent): string {
  return `${oneLine(ownerName)}'s ${agentLabel(agent)}`;
}

export function slackAttributionText(
  ownerName: string,
  agent: ChannelPostAgent,
): string {
  return escapeSlackText(slackAgentName(ownerName, agent));
}

function keyOf(owner: SlackAttributionOwner): string {
  return `${owner.botUserId}/${owner.slackUserId}/${owner.userId}`;
}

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

export function createSlackAttributionResolver(
  deps: SlackAttributionDeps,
): SlackAttributionResolver {
  const cache = new Map<string, CachedOwner>();
  const inFlight = new Map<string, Promise<CachedOwner>>();
  const blocksRefusedUntil = new Map<string, number>();
  const refusedImages = new Map<string, number>();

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
      name: slackAgentName(found.name, agent),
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

const PROTECTED_RUN = /(```[\s\S]*?```|`[^`\n]*`|<[^>\n]*>)/;
const BARE_LINK = /(^|[\s(*_~])(https?:\/\/[^\s<>|]+)/g;
const LINK_TAIL = /[.,;:!?'")\]]+$/;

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
            while (
              url.charAt(link.length) === ')' &&
              link.split('(').length > link.split(')').length
            ) {
              link = url.slice(0, link.length + 1);
            }
            if ('*_~'.includes(lead) && lead !== '' && link.endsWith(lead)) {
              link = link.slice(0, -1);
            }
            return `${lead}<${link}>${url.slice(link.length)}`;
          }),
    )
    .join('');
}

function section(text: string): SlackMessageBlock {
  return { type: 'section', text: { type: 'mrkdwn', text, verbatim: true } };
}

function cutAt(text: string, max: number): number {
  const newline = text.lastIndexOf('\n', max);
  const space = text.lastIndexOf(' ', max);
  const at = newline > 0 ? newline : space > 0 ? space : max;
  const open = text.lastIndexOf('<', at);
  return open > 0 && open > text.lastIndexOf('>', at) ? open : at;
}

function fenceCount(chunk: string): number {
  return chunk.split('\n').filter((line) => {
    const trimmed = line.trimStart();
    return (
      trimmed.startsWith(CODE_FENCE) &&
      !trimmed.slice(CODE_FENCE.length).includes(CODE_FENCE)
    );
  }).length;
}

function slackBodySections(
  body: string,
  max: number = SLACK_SECTION_TEXT_MAX,
): string[] {
  const sections: string[] = [];
  let rest = body;
  let reopen = false;
  while (rest.length > 0) {
    const head = reopen ? `${CODE_FENCE}\n` : '';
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

function sectionText(block: unknown): string | null {
  if (!isRecord(block) || block.type !== 'section') return null;
  const text = block.text;
  if (!isRecord(text) || text.type !== 'mrkdwn') return null;
  return typeof text.text === 'string' ? text.text : null;
}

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
