// ---------------------------------------------------------------------------
// Slack thread context (CAN-7749, web side).
//
// The Orchestrator in a person's Slack tab asks their own desktop to read the
// thread behind the request; the desktop calls two routes with its `csk_`
// key. Neither takes a channel, thread or Slack id: every Slack call is
// pinned to the `slack_mention_dispatches` row recorded for the caller's own
// tab, and bounded by that row's message (`latest = message_ts`, inclusive).
// Cursors and handles are this service's own signed tokens, pinned to the
// row that minted them; channel and `ts` are never read from them.
//
// Order of work on every call. Nothing past step 8 runs unless every earlier
// step passed, so a refused call costs no Slack call and no budget:
//   1. the account key, refusing a guest (`unauthorized`);
//   2. the body's shape (`invalid_request`);
//   3. a cursor or handle: signature, kind and strict shape
//      (`invalid_request`), then its expiry (`expired`);
//   4. the row: the latest for the caller and tab, or the one a token names,
//      which must be the caller's and this tab's (`not_available`);
//   5. a row more than 2 hours past `sent_at` (`not_available`);
//   6. the row's sender, live: the link is still active, the caller's and
//      the sender's, `evaluateSlackLink` passes, and it still selects the
//      row's computer (`not_available`);
//   7. the configured app is the row's, and its install is enabled;
//   8. the bot token (waits out a refresh), the stored scopes, the page
//      limit and the signer;
//   9. a thread read only: claim the workspace's budget, then call Slack.
//
// Nothing is stored. Log lines carry the row and event ids, the outcome
// class, the page, counts, a file's kind and size bucket; never text, names,
// file names, bytes, cursors, handles, URLs, or Slack user, channel or file
// ids.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  SLACK_THREAD_CONTEXT_WINDOW_MS,
  SLACK_THREAD_CUT_MARKER,
  SLACK_THREAD_FILE_DEADLINE_MS,
  SLACK_THREAD_IMAGE_MAX_BYTES,
  SLACK_THREAD_IMAGE_MAX_PIXELS,
  SLACK_THREAD_MAX_PAGES,
  SLACK_THREAD_MESSAGE_TEXT_CAP,
  SLACK_THREAD_NAME_CAP,
  SLACK_THREAD_PAGE_SIZE,
  SLACK_THREAD_READ_DEADLINE_MS,
  SLACK_THREAD_RESULT_TEXT_CAP,
  SLACK_THREAD_TEXT_FILE_CHAR_CAP,
  SLACK_THREAD_TEXT_FILE_MAX_BYTES,
  SLACK_THREAD_UNTRUSTED_NOTICE,
  slackThreadFileRequestSchema,
  slackThreadReadRequestSchema,
  type SlackThreadContextRefusal,
  type SlackThreadFile,
  type SlackThreadFileKind,
  type SlackThreadFileResponse,
  type SlackThreadImageMimeType,
  type SlackThreadMessage,
  type SlackThreadNameState,
  type SlackThreadPageOrder,
  type SlackThreadReadResponse,
  type SlackThreadRole,
} from '@canopy/protocol/slack-thread-context';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import {
  readSignedGitHubSetupState,
  signGitHubSetupState,
} from '@/lib/github/setup-state';
import { loggerFor } from '@/lib/logger';
import { getSlackBotToken, type SlackBotToken } from './bot-token';
import { slackEventKeyOf } from './channel-tables/keys';
import { loadChannelSlackLinkById } from './channel-tables/links';
import { readSlackTableMode, type SlackTableMode } from './channel-tables/mode';
import { readSlackLinkConfig } from './config';
import {
  evaluateSlackLink,
  isSlackInstallEnabled,
  SLACK_LINK_EVALUATION_SELECT,
  type SlackLinkEvaluation,
} from './link/resolve';
import {
  createPrismaSlackRepliesBudget,
  noteWindowSeconds,
  type SlackRepliesBudget,
} from './replies-budget';
import {
  downloadSlackFile,
  fileInfo,
  readThreadPage,
  userInfo,
  type SlackApiOptions,
  type SlackApiResult,
  type SlackFileDownloadResult,
  type SlackThreadPageResult,
} from './web-api';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Which way pages run (decision 3, step 0). Newest first is the target: page
 * 1 holds the request message. Flip only this constant if Slack's paging
 * proves to run oldest first.
 */
export const SLACK_THREAD_PAGE_ORDER: SlackThreadPageOrder = 'newest_first';

/** Each Slack Web API call's own timeout. */
export const SLACK_THREAD_SLACK_CALL_TIMEOUT_MS = 8_000;
/** Each `users.info` lookup's timeout. */
export const SLACK_THREAD_NAME_LOOKUP_TIMEOUT_MS = 2_000;
/** Name lookups a page, authors first. */
export const SLACK_THREAD_NAME_LOOKUPS_MAX = 20;
/** A 429 this short is waited out once, under the claim already held. */
export const SLACK_THREAD_RATE_LIMIT_RETRY_MAX_MS = 3_000;

export const SLACK_THREAD_CURSOR_KIND = 'slack-thread-cursor';
export const SLACK_THREAD_FILE_HANDLE_KIND = 'slack-thread-file';
export const SLACK_THREAD_TOKEN_VERSION = 1;

const ROW_ID_PATTERN = /^[1-9][0-9]{0,18}$/;
const FILE_ID_PATTERN = /^F[A-Z0-9]{1,31}$/;
const SLACK_CURSOR_PATTERN = /^[A-Za-z0-9+/=_-]{1,1024}$/;
const MESSAGE_TS_PATTERN = /^\d{1,16}\.\d{1,9}$/;
const USER_ID_PATTERN = /^[UW][A-Z0-9]{1,31}$/;

/** Slack scopes this reads with, as the install stored them. */
export const SLACK_USERS_READ_SCOPE = 'users:read';
export const SLACK_FILES_READ_SCOPE = 'files:read';

/** Message subtypes that carry a person's or app's words; others drop. */
const KEPT_SUBTYPES: ReadonlySet<string> = new Set([
  'bot_message',
  'thread_broadcast',
  'file_share',
  'me_message',
]);

/** Slack errors on a thread read that mean "this thread, not now". */
const NOT_AVAILABLE_SLACK_ERRORS: ReadonlySet<string> = new Set([
  'thread_not_found',
  'channel_not_found',
  'not_in_channel',
  'account_inactive',
  'token_revoked',
  'invalid_auth',
  'not_authed',
  'missing_scope',
]);

const FILE_GONE_SLACK_ERRORS: ReadonlySet<string> = new Set([
  'file_not_found',
  'file_deleted',
]);

const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);

const TEXT_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/x-sh',
  'application/sql',
  'image/svg+xml',
]);

/** Slack `filetype`s for snippets and code posted as files. */
const TEXT_FILETYPES: ReadonlySet<string> = new Set([
  'text',
  'markdown',
  'post',
  'javascript',
  'typescript',
  'python',
  'json',
  'yaml',
  'xml',
  'html',
  'css',
  'shell',
  'sql',
  'go',
  'rust',
  'java',
  'kotlin',
  'swift',
  'ruby',
  'php',
  'c',
  'cpp',
  'csharp',
  'diff',
  'svg',
  'csv',
]);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The mapping row columns this reads. */
export interface SlackThreadContextRow {
  readonly id: bigint;
  readonly teamId: string;
  readonly appId: string;
  readonly eventId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly messageTs: string;
  readonly senderUserId: string;
  readonly userId: number;
  readonly slackAccountLinkId: number;
  readonly remoteId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly sentAt: Date;
}

/** The row's Slack account link, loaded live with its evaluation. */
export interface SlackThreadContextLink {
  readonly unlinkedAt: Date | null;
  readonly userId: number;
  readonly slackUserId: string;
  /** `evaluateSlackLink` over the loaded link. */
  evaluate(now: Date): Promise<SlackLinkEvaluation>;
}

export type SlackThreadContextOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: SlackThreadContextRefusal;
      /** `rate_limited` only. */
      readonly retryAfterSeconds?: number;
    };

/** A request body as the route read it: JSON, or unreadable. */
export type SlackThreadContextBody =
  | { readonly ok: true; readonly json: unknown }
  | { readonly ok: false };

export interface SlackThreadContextLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface SlackThreadContextSlack {
  readThreadPage(
    token: string,
    target: Parameters<typeof readThreadPage>[1],
  ): Promise<SlackThreadPageResult>;
  userInfo(token: string, user: string): Promise<SlackApiResult>;
  fileInfo(token: string, file: string): Promise<SlackApiResult>;
  downloadFile(
    token: string,
    url: string,
    options: { readonly maxBytes: number; readonly signal: AbortSignal },
  ): Promise<SlackFileDownloadResult>;
}

export interface SlackThreadContextDeps {
  readonly authenticate: (
    request: Request,
  ) => ReturnType<typeof getCurrentCanopyApiUser>;
  readonly findLatestRow: (
    userId: number,
    chatId: string,
  ) => Promise<SlackThreadContextRow | null>;
  readonly findRow: (id: bigint) => Promise<SlackThreadContextRow | null>;
  readonly loadLink: (linkId: number) => Promise<SlackThreadContextLink | null>;
  readonly readConfig: () => { readonly appId: string } | null;
  readonly isInstallEnabled: (
    teamId: string,
    appId: string,
  ) => Promise<boolean>;
  /** `null` without an enabled install; throws when a refresh failed. */
  readonly botToken: (
    teamId: string,
    appId: string,
  ) => Promise<SlackBotToken | null>;
  readonly budget: SlackRepliesBudget;
  readonly slack: SlackThreadContextSlack;
  /** `null` when no signing secret is configured. */
  readonly sign: (payload: object) => string | null;
  readonly readSigned: (token: string) => { payload: unknown } | null;
  readonly logger: SlackThreadContextLogger;
  readonly now: () => Date;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly pageOrder: SlackThreadPageOrder;
  readonly readDeadlineMs: number;
  readonly fileDeadlineMs: number;
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

const ROW_SELECT = {
  id: true,
  teamId: true,
  appId: true,
  eventId: true,
  channelId: true,
  threadTs: true,
  messageTs: true,
  senderUserId: true,
  userId: true,
  slackAccountLinkId: true,
  remoteId: true,
  chatId: true,
  userMessageId: true,
  sentAt: true,
} as const;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function slackCallOptions(timeoutMs: number): SlackApiOptions {
  return { timeoutMs };
}

const CHANNEL_ROW_SELECT = {
  id: true,
  channel: true,
  realm: true,
  eventKey: true,
  conversationId: true,
  threadId: true,
  messageId: true,
  senderId: true,
  userId: true,
  channelAccountLinkId: true,
  remoteId: true,
  chatId: true,
  userMessageId: true,
  sentAt: true,
} as const;

/** A Slack `channel_dispatches` row as the route reads it, or null. */
function threadRowOfChannel(
  row: {
    readonly id: bigint;
    readonly channel: string;
    readonly realm: string;
    readonly eventKey: string;
    readonly conversationId: string;
    readonly threadId: string;
    readonly messageId: string;
    readonly senderId: string;
    readonly userId: number;
    readonly channelAccountLinkId: number;
    readonly remoteId: string;
    readonly chatId: string;
    readonly userMessageId: string;
    readonly sentAt: Date;
  } | null,
): SlackThreadContextRow | null {
  if (row === null) return null;
  const key = slackEventKeyOf(row);
  if (key === null) return null;
  return {
    id: row.id,
    ...key,
    channelId: row.conversationId,
    threadTs: row.threadId,
    messageTs: row.messageId,
    senderUserId: row.senderId,
    userId: row.userId,
    slackAccountLinkId: row.channelAccountLinkId,
    remoteId: row.remoteId,
    chatId: row.chatId,
    userMessageId: row.userMessageId,
    sentAt: row.sentAt,
  };
}

/**
 * The reads that differ by table set (CAN-9008): a request reads its row and
 * the row's link from one set, since the row names the link by that set's
 * id. A cursor or file handle names its row by id too; one minted before the
 * flag flipped finds no row of the caller's in the other set (or another
 * row of the same tab, which is the same Slack thread) and is refused as
 * `not_available`, as an expired one is.
 */
const CHANNEL_READS: Pick<
  SlackThreadContextDeps,
  'findLatestRow' | 'findRow' | 'loadLink'
> = {
  findLatestRow: async (userId, chatId) => {
    const { prisma } = await import('@/lib/prisma');
    return threadRowOfChannel(
      await prisma.channelDispatch.findFirst({
        where: { userId, chatId, channel: 'slack' },
        orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
        select: CHANNEL_ROW_SELECT,
      }),
    );
  },
  findRow: async (id) => {
    const { prisma } = await import('@/lib/prisma');
    return threadRowOfChannel(
      await prisma.channelDispatch.findUnique({
        where: { id },
        select: CHANNEL_ROW_SELECT,
      }),
    );
  },
  loadLink: async (linkId) => {
    const link = await loadChannelSlackLinkById(linkId);
    if (link === null) return null;
    return {
      unlinkedAt: link.unlinkedAt,
      userId: link.userId,
      slackUserId: link.slackUserId,
      evaluate: (now) => evaluateSlackLink(link, { now }),
    };
  },
};

let prismaDeps: SlackThreadContextDeps | null = null;
let channelDeps: SlackThreadContextDeps | null = null;

function productionDeps(mode: SlackTableMode): SlackThreadContextDeps {
  if (mode === 'channel') {
    channelDeps ??= { ...productionDeps('slack'), ...CHANNEL_READS };
    return channelDeps;
  }
  prismaDeps ??= {
    authenticate: (request) => getCurrentCanopyApiUser(request),
    findLatestRow: async (userId, chatId) => {
      const { prisma } = await import('@/lib/prisma');
      return prisma.slackMentionDispatch.findFirst({
        where: { userId, chatId },
        orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
        select: ROW_SELECT,
      });
    },
    findRow: async (id) => {
      const { prisma } = await import('@/lib/prisma');
      return prisma.slackMentionDispatch.findUnique({
        where: { id },
        select: ROW_SELECT,
      });
    },
    loadLink: async (linkId) => {
      const { prisma } = await import('@/lib/prisma');
      const link = await prisma.slackAccountLink.findUnique({
        where: { id: linkId },
        select: { ...SLACK_LINK_EVALUATION_SELECT, unlinkedAt: true },
      });
      if (link === null) return null;
      return {
        unlinkedAt: link.unlinkedAt,
        userId: link.userId,
        slackUserId: link.slackUserId,
        evaluate: (now) => evaluateSlackLink(link, { now }),
      };
    },
    readConfig: readSlackLinkConfig,
    isInstallEnabled: isSlackInstallEnabled,
    botToken: (teamId, appId) => getSlackBotToken(teamId, appId),
    budget: createPrismaSlackRepliesBudget(),
    slack: {
      readThreadPage: (token, target) =>
        readThreadPage(
          token,
          target,
          slackCallOptions(SLACK_THREAD_SLACK_CALL_TIMEOUT_MS),
        ),
      userInfo: (token, user) =>
        userInfo(
          token,
          user,
          slackCallOptions(SLACK_THREAD_NAME_LOOKUP_TIMEOUT_MS),
        ),
      fileInfo: (token, file) =>
        fileInfo(
          token,
          file,
          slackCallOptions(SLACK_THREAD_SLACK_CALL_TIMEOUT_MS),
        ),
      downloadFile: (token, url, options) =>
        downloadSlackFile(token, url, options),
    },
    sign: signGitHubSetupState,
    readSigned: readSignedGitHubSetupState,
    logger: loggerFor('slack/thread-context'),
    now: () => new Date(),
    sleep: defaultSleep,
    pageOrder: SLACK_THREAD_PAGE_ORDER,
    readDeadlineMs: SLACK_THREAD_READ_DEADLINE_MS,
    fileDeadlineMs: SLACK_THREAD_FILE_DEADLINE_MS,
  };
  return prismaDeps;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function refuse<T>(
  refusal: SlackThreadContextRefusal,
  retryAfterSeconds?: number,
): SlackThreadContextOutcome<T> {
  return retryAfterSeconds === undefined
    ? { ok: false, refusal }
    : { ok: false, refusal, retryAfterSeconds };
}

/** Compares two Slack `ts` values numerically. */
const ZERO = BigInt(0);

export function compareSlackTs(a: string, b: string): number {
  const [aSec = '0', aFrac = ''] = a.split('.');
  const [bSec = '0', bFrac = ''] = b.split('.');
  const secDiff = BigInt(aSec) - BigInt(bSec);
  if (secDiff !== ZERO) return secDiff < ZERO ? -1 : 1;
  const width = Math.max(aFrac.length, bFrac.length);
  const fracDiff =
    BigInt(aFrac.padEnd(width, '0') || '0') -
    BigInt(bFrac.padEnd(width, '0') || '0');
  if (fracDiff === ZERO) return 0;
  return fracDiff < ZERO ? -1 : 1;
}

/**
 * Strips control, format and line-separator characters from a name someone
 * else chose, collapses whitespace, and cuts it at 80 UTF-16 code units, the
 * unit the shared response schema counts, without splitting a character.
 */
export function sanitizeSlackName(value: string): string {
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let cut = '';
  for (const char of cleaned) {
    if (cut.length + char.length > SLACK_THREAD_NAME_CAP) break;
    cut += char;
  }
  return cut;
}

function cutText(text: string, cap: number): { text: string; cut: boolean } {
  if (text.length <= cap) return { text, cut: false };
  return {
    text: `${text.slice(0, cap)} ${SLACK_THREAD_CUT_MARKER}`,
    cut: true,
  };
}

function sizeBucket(bytes: number): string {
  if (bytes < 100 * 1024) return 'lt_100kb';
  if (bytes < 1024 * 1024) return 'lt_1mb';
  return 'lt_5mb';
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

const DEADLINE = Symbol('deadline');

/** Races `work` against the route's overall deadline. */
async function withDeadline<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | typeof DEADLINE> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof DEADLINE>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(DEADLINE);
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Text decoding
// ---------------------------------------------------------------------------

const SPECIAL_MENTIONS: ReadonlySet<string> = new Set([
  'here',
  'channel',
  'everyone',
]);

function splitPipe(inner: string): { head: string; label: string | null } {
  const index = inner.indexOf('|');
  return index === -1
    ? { head: inner, label: null }
    : { head: inner.slice(0, index), label: inner.slice(index + 1) };
}

/**
 * Slack's message markup as plain text: `<@U…>` becomes `@name`,
 * `<#C…|name>` becomes `#name`, `<url|label>` becomes `label (url)`,
 * `<!here>` and friends become `@here`, and `&amp;`, `&lt;` and `&gt;` are
 * unescaped.
 */
export function decodeSlackText(
  text: string,
  nameOf: (userId: string) => string,
): string {
  const replaced = text.replace(/<([^<>]*)>/g, (_match, inner: string) => {
    if (inner.startsWith('@')) {
      const { head } = splitPipe(inner.slice(1));
      return `@${nameOf(head)}`;
    }
    if (inner.startsWith('#')) {
      const { label } = splitPipe(inner.slice(1));
      return label !== null && label !== '' ? `#${label}` : '#channel';
    }
    if (inner.startsWith('!')) {
      const { head, label } = splitPipe(inner.slice(1));
      if (SPECIAL_MENTIONS.has(head)) return `@${head}`;
      if (head.startsWith('subteam^')) return label ?? '@group';
      return label ?? '';
    }
    const { head, label } = splitPipe(inner);
    return label !== null && label !== '' && label !== head
      ? `${label} (${head})`
      : head;
  });
  return replaced
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** User ids mentioned in `text`, in order, once each. */
export function mentionedUserIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(/<@([UW][A-Z0-9]{1,31})(?:\|[^>]*)?>/g)) {
    const id = match[1];
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Signed cursors and handles
// ---------------------------------------------------------------------------

interface CursorPayload {
  readonly v: typeof SLACK_THREAD_TOKEN_VERSION;
  readonly kind: typeof SLACK_THREAD_CURSOR_KIND;
  readonly rowId: string;
  readonly page: number;
  readonly slackCursor: string;
  readonly exp: number;
}

interface HandlePayload {
  readonly v: typeof SLACK_THREAD_TOKEN_VERSION;
  readonly kind: typeof SLACK_THREAD_FILE_HANDLE_KIND;
  readonly rowId: string;
  readonly fileId: string;
  readonly exp: number;
}

const CURSOR_KEYS = ['exp', 'kind', 'page', 'rowId', 'slackCursor', 'v'];
const HANDLE_KEYS = ['exp', 'fileId', 'kind', 'rowId', 'v'];

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return (
    actual.length === keys.length &&
    actual.every((key, index) => key === keys[index])
  );
}

function isExp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isCursorPayload(value: unknown): value is CursorPayload {
  if (!isRecord(value) || !hasExactKeys(value, CURSOR_KEYS)) return false;
  const rowId = value.rowId;
  const page = value.page;
  const slackCursor = value.slackCursor;
  return (
    value.v === SLACK_THREAD_TOKEN_VERSION &&
    value.kind === SLACK_THREAD_CURSOR_KIND &&
    typeof rowId === 'string' &&
    ROW_ID_PATTERN.test(rowId) &&
    typeof page === 'number' &&
    Number.isSafeInteger(page) &&
    page >= 2 &&
    page <= 99 &&
    typeof slackCursor === 'string' &&
    SLACK_CURSOR_PATTERN.test(slackCursor) &&
    isExp(value.exp)
  );
}

function isHandlePayload(value: unknown): value is HandlePayload {
  if (!isRecord(value) || !hasExactKeys(value, HANDLE_KEYS)) return false;
  const rowId = value.rowId;
  const fileId = value.fileId;
  return (
    value.v === SLACK_THREAD_TOKEN_VERSION &&
    value.kind === SLACK_THREAD_FILE_HANDLE_KIND &&
    typeof rowId === 'string' &&
    ROW_ID_PATTERN.test(rowId) &&
    typeof fileId === 'string' &&
    FILE_ID_PATTERN.test(fileId) &&
    isExp(value.exp)
  );
}

type TokenRead<P> =
  | { readonly ok: true; readonly payload: P }
  | { readonly ok: false; readonly refusal: 'invalid_request' | 'expired' };

function readToken<P extends { readonly exp: number }>(
  token: string,
  guard: (value: unknown) => value is P,
  deps: SlackThreadContextDeps,
): TokenRead<P> {
  const read = deps.readSigned(token);
  if (read === null || !guard(read.payload)) {
    return { ok: false, refusal: 'invalid_request' };
  }
  if (read.payload.exp <= deps.now().getTime()) {
    return { ok: false, refusal: 'expired' };
  }
  return { ok: true, payload: read.payload };
}

function tokenExpiryOf(row: SlackThreadContextRow): number {
  return row.sentAt.getTime() + SLACK_THREAD_CONTEXT_WINDOW_MS;
}

// ---------------------------------------------------------------------------
// Steps 1 to 8: the caller, the row, the link, the install, the token
// ---------------------------------------------------------------------------

interface AuthorizedRow {
  readonly user: CurrentCanopyApiUser;
  readonly row: SlackThreadContextRow;
  readonly bot: SlackBotToken;
}

function logIdsOf(row: SlackThreadContextRow): Record<string, string> {
  return { rowId: row.id.toString(), eventId: row.eventId };
}

async function authenticate(
  request: Request,
  deps: SlackThreadContextDeps,
): Promise<SlackThreadContextOutcome<CurrentCanopyApiUser>> {
  const auth = await deps.authenticate(request);
  if (!auth.ok || isGuestPrincipal(auth.user)) return refuse('unauthorized');
  return { ok: true, value: auth.user };
}

/**
 * Steps 4 to 8 for a row: `rowId` set for a token's row, which must be the
 * caller's and this tab's; otherwise the latest row for the tab.
 */
async function authorizeRow(
  user: CurrentCanopyApiUser,
  chatId: string,
  rowId: string | null,
  deps: SlackThreadContextDeps,
): Promise<SlackThreadContextOutcome<AuthorizedRow>> {
  // 4. The row.
  const row =
    rowId === null
      ? await deps.findLatestRow(user.id, chatId)
      : await deps.findRow(BigInt(rowId));
  if (row === null || row.userId !== user.id || row.chatId !== chatId) {
    return refuse('not_available');
  }
  // 5. Stale: the same instant a token for the row expires.
  const now = deps.now();
  if (tokenExpiryOf(row) <= now.getTime()) return refuse('not_available');
  // 6. The sender, live.
  const link = await deps.loadLink(row.slackAccountLinkId);
  if (
    link === null ||
    link.unlinkedAt !== null ||
    link.userId !== user.id ||
    link.slackUserId !== row.senderUserId
  ) {
    return refuse('not_available');
  }
  const evaluation = await link.evaluate(now);
  if (!evaluation.ok || evaluation.desktop.remoteId !== row.remoteId) {
    return refuse('not_available');
  }
  // 7. The app and its install.
  const config = deps.readConfig();
  if (config === null || config.appId !== row.appId) {
    return refuse('not_available');
  }
  if (!(await deps.isInstallEnabled(row.teamId, row.appId))) {
    return refuse('not_available');
  }
  // 8. The bot token, which waits out a refresh.
  let bot: SlackBotToken | null;
  try {
    bot = await deps.botToken(row.teamId, row.appId);
  } catch (error) {
    deps.logger.warn('slack.thread_context.token_failed', {
      ...logIdsOf(row),
      errorName: errorNameOf(error),
    });
    return refuse('unavailable');
  }
  if (bot === null) return refuse('not_available');
  return { ok: true, value: { user, row, bot } };
}

// ---------------------------------------------------------------------------
// Thread read
// ---------------------------------------------------------------------------

function threadTsOf(row: SlackThreadContextRow): string {
  return row.threadTs === '' ? row.messageTs : row.threadTs;
}

function roleOf(
  message: Record<string, unknown>,
  row: SlackThreadContextRow,
  bot: SlackBotToken,
): SlackThreadRole {
  const user = stringOf(message.user);
  if (user !== undefined && user === bot.botUserId) return 'you';
  if (message.bot_id !== undefined || message.subtype === 'bot_message') {
    return 'app';
  }
  if (user !== undefined && user === row.senderUserId) return 'asker';
  return 'person';
}

function appNameOf(message: Record<string, unknown>): string {
  const profile = message.bot_profile;
  const fromProfile = isRecord(profile) ? stringOf(profile.name) : undefined;
  const name = stringOf(message.username) ?? fromProfile ?? '';
  const cleaned = sanitizeSlackName(name);
  return cleaned === '' ? 'an app' : cleaned;
}

function isKeptMessage(message: Record<string, unknown>): boolean {
  const ts = stringOf(message.ts);
  if (ts === undefined || !MESSAGE_TS_PATTERN.test(ts)) return false;
  const subtype = message.subtype;
  if (subtype === undefined) return true;
  return typeof subtype === 'string' && KEPT_SUBTYPES.has(subtype);
}

/** A stable label for one person in one request: never their Slack id. */
function labelFor(row: SlackThreadContextRow, slackUserId: string): string {
  if (slackUserId === row.senderUserId) return 'the asker';
  const digest = createHash('sha256')
    .update(`${row.id.toString()}\u001f${slackUserId}`, 'utf8')
    .digest('hex');
  return `person ${digest.slice(0, 4)}`;
}

function resolvedNameOf(body: Record<string, unknown>): string | null {
  const user = body.user;
  if (!isRecord(user)) return null;
  const profile = isRecord(user.profile) ? user.profile : {};
  const candidates = [
    stringOf(profile.display_name),
    stringOf(profile.real_name),
    stringOf(user.real_name),
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const cleaned = sanitizeSlackName(candidate);
    if (cleaned !== '') return cleaned;
  }
  return null;
}

/**
 * Names for `userIds` (authors first), at most 20 lookups in parallel, each
 * with its own short timeout. A miss, error or 429 labels that person only;
 * no lookup touches the thread-read budget.
 */
async function resolveNames(
  userIds: readonly string[],
  row: SlackThreadContextRow,
  bot: SlackBotToken,
  deps: SlackThreadContextDeps,
): Promise<{ names: Map<string, string>; state: SlackThreadNameState }> {
  const names = new Map<string, string>();
  if (!bot.scopes.includes(SLACK_USERS_READ_SCOPE)) {
    for (const id of userIds) names.set(id, labelFor(row, id));
    return { names, state: 'labels' };
  }
  const looked = userIds.slice(0, SLACK_THREAD_NAME_LOOKUPS_MAX);
  let missed = userIds.length > looked.length;
  const results = await Promise.all(
    looked.map(async (id) => {
      try {
        const result = await deps.slack.userInfo(bot.botToken, id);
        return result.ok ? resolvedNameOf(result.body) : null;
      } catch {
        return null;
      }
    }),
  );
  looked.forEach((id, index) => {
    const name = results[index] ?? null;
    if (name === null) missed = true;
    names.set(id, name ?? labelFor(row, id));
  });
  for (const id of userIds.slice(looked.length)) {
    names.set(id, labelFor(row, id));
  }
  return { names, state: missed ? 'partial' : 'resolved' };
}

function fileKindOf(file: Record<string, unknown>): SlackThreadFileKind {
  const mode = stringOf(file.mode);
  if (
    mode === 'external' ||
    mode === 'tombstone' ||
    mode === 'hidden_by_limit' ||
    file.is_external === true ||
    file.file_access === 'check_file_info'
  ) {
    return 'other';
  }
  const mime = (stringOf(file.mimetype) ?? '').toLowerCase();
  const filetype = (stringOf(file.filetype) ?? '').toLowerCase();
  if (mime === 'image/svg+xml' || filetype === 'svg') return 'text';
  if (IMAGE_MIME_TYPES.has(mime)) return 'image';
  if (
    mode === 'snippet' ||
    mime.startsWith('text/') ||
    TEXT_MIME_TYPES.has(mime) ||
    TEXT_FILETYPES.has(filetype)
  ) {
    return 'text';
  }
  return 'other';
}

function fileNameOf(file: Record<string, unknown>): string {
  const name = sanitizeSlackName(
    stringOf(file.name) ?? stringOf(file.title) ?? '',
  );
  return name === '' ? 'file' : name;
}

function sizeOf(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function listFiles(
  message: Record<string, unknown>,
  handleFor: (fileId: string) => string,
): SlackThreadFile[] {
  const raw = message.files;
  if (!Array.isArray(raw)) return [];
  const files: SlackThreadFile[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = stringOf(entry.id);
    if (id === undefined || !FILE_ID_PATTERN.test(id)) continue;
    files.push({
      handle: handleFor(id),
      name: fileNameOf(entry),
      type: (stringOf(entry.mimetype) ?? '').slice(0, 128),
      sizeBytes: sizeOf(entry.size),
      kind: fileKindOf(entry),
    });
  }
  return files;
}

function hasFiles(message: Record<string, unknown>): boolean {
  return Array.isArray(message.files) && message.files.length > 0;
}

function rawTextOf(message: Record<string, unknown>): string {
  const text = stringOf(message.text) ?? '';
  if (text !== '') return text;
  const attachments = message.attachments;
  if (Array.isArray(attachments)) {
    const first: unknown = attachments[0];
    if (isRecord(first)) return stringOf(first.fallback) ?? '';
  }
  return '';
}

/**
 * Keeps whole messages within the result text cap, dropping the oldest
 * first; the request message and the thread's first message stay.
 */
function fitResult(
  messages: SlackThreadMessage[],
  rootTs: string,
): { messages: SlackThreadMessage[]; omitted: number } {
  let total = messages.reduce((sum, message) => sum + message.text.length, 0);
  if (total <= SLACK_THREAD_RESULT_TEXT_CAP) return { messages, omitted: 0 };
  const kept = [...messages];
  let omitted = 0;
  for (
    let index = 0;
    index < kept.length && total > SLACK_THREAD_RESULT_TEXT_CAP;
  ) {
    const message = kept[index];
    if (message === undefined) break;
    if (message.isRequest || message.ts === rootTs) {
      index += 1;
      continue;
    }
    total -= message.text.length;
    kept.splice(index, 1);
    omitted += 1;
  }
  return { messages: kept, omitted };
}

type SlackReadOutcome =
  | {
      readonly ok: true;
      readonly page: Extract<SlackThreadPageResult, { ok: true }>;
    }
  | {
      readonly ok: false;
      readonly refusal: SlackThreadContextRefusal;
      readonly retryAfterSeconds?: number;
      readonly slackError?: string;
    };

/**
 * One `conversations.replies` call under the claim, and at most one retry
 * under the same claim after a 429 of 3 seconds or less. Every 429 is noted.
 */
async function callRepliesUnderClaim(
  authorized: AuthorizedRow,
  target: Parameters<typeof readThreadPage>[1],
  signal: AbortSignal,
  deps: SlackThreadContextDeps,
): Promise<SlackReadOutcome> {
  const { row, bot } = authorized;
  let result = await deps.slack.readThreadPage(bot.botToken, target);
  if (!result.ok && result.error === 'ratelimited') {
    await deps.budget.note(row.teamId, row.appId, result.retryAfterMs);
    const first = result.retryAfterMs;
    if (first !== undefined && first <= SLACK_THREAD_RATE_LIMIT_RETRY_MAX_MS) {
      await deps.sleep(first, signal);
      // The route already answered its deadline: no second Slack call.
      if (signal.aborted) return { ok: false, refusal: 'unavailable' };
      result = await deps.slack.readThreadPage(bot.botToken, target);
      if (!result.ok && result.error === 'ratelimited') {
        await deps.budget.note(row.teamId, row.appId, result.retryAfterMs);
        return {
          ok: false,
          refusal: 'rate_limited',
          retryAfterSeconds: noteWindowSeconds(
            Math.max(first, result.retryAfterMs ?? 0),
          ),
          slackError: 'ratelimited',
        };
      }
    } else {
      return {
        ok: false,
        refusal: 'rate_limited',
        retryAfterSeconds: noteWindowSeconds(first),
        slackError: 'ratelimited',
      };
    }
  }
  if (!result.ok) {
    return {
      ok: false,
      refusal: NOT_AVAILABLE_SLACK_ERRORS.has(result.error)
        ? 'not_available'
        : 'unavailable',
      slackError: result.error,
    };
  }
  return { ok: true, page: result };
}

async function readAuthorized(
  authorized: AuthorizedRow,
  page: number,
  slackCursor: string | undefined,
  signal: AbortSignal,
  deps: SlackThreadContextDeps,
): Promise<SlackThreadContextOutcome<SlackThreadReadResponse>> {
  const { row, bot } = authorized;
  const ids = logIdsOf(row);

  // 9. The budget, then Slack. Work still running after the route answered
  // its deadline must not spend the workspace's read.
  if (signal.aborted) return refuse('unavailable');
  const claim = await deps.budget.claim(row.teamId, row.appId);
  if (claim.kind !== 'claimed') {
    deps.logger.info('slack.thread_context.read', {
      ...ids,
      page,
      outcome: `claim:${claim.kind}`,
    });
    return claim.kind === 'rate_limited'
      ? refuse('rate_limited', claim.retryAfterSeconds)
      : refuse(claim.kind);
  }

  const threadTs = threadTsOf(row);
  const read = await callRepliesUnderClaim(
    authorized,
    {
      channel: row.channelId,
      threadTs,
      latest: row.messageTs,
      limit: SLACK_THREAD_PAGE_SIZE,
      ...(slackCursor === undefined ? {} : { cursor: slackCursor }),
    },
    signal,
    deps,
  );
  if (!read.ok) {
    deps.logger.info('slack.thread_context.read', {
      ...ids,
      page,
      outcome: read.refusal,
      ...(read.slackError === undefined ? {} : { slackError: read.slackError }),
    });
    return refuse(read.refusal, read.retryAfterSeconds);
  }

  const order = deps.pageOrder;
  const exp = tokenExpiryOf(row);
  const rowId = row.id.toString();

  // Messages: kept subtypes, inside the request's bound, the thread's first
  // message on page 1 only, oldest to newest.
  const raw = read.page.messages.filter(isKeptMessage).filter((message) => {
    const ts = stringOf(message.ts) ?? '';
    if (compareSlackTs(ts, row.messageTs) > 0) return false;
    return page === 1 || ts !== threadTs;
  });
  const seen = new Set<string>();
  const unique = raw.filter((message) => {
    const ts = stringOf(message.ts) ?? '';
    if (seen.has(ts)) return false;
    seen.add(ts);
    return true;
  });
  unique.sort((a, b) =>
    compareSlackTs(stringOf(a.ts) ?? '0.0', stringOf(b.ts) ?? '0.0'),
  );

  const hasMore = read.page.hasMore;
  const requestIncluded = unique.some(
    (message) => message.ts === row.messageTs,
  );
  const mustHoldRequest = order === 'newest_first' ? page === 1 : !hasMore;
  const requestMissing = mustHoldRequest && !requestIncluded;
  const source = requestMissing ? [] : unique;

  // Names: authors first, then mentioned people, within the lookup cap.
  const people: string[] = [];
  for (const message of source) {
    const user = stringOf(message.user);
    if (
      user !== undefined &&
      USER_ID_PATTERN.test(user) &&
      roleOf(message, row, bot) !== 'app' &&
      user !== bot.botUserId &&
      !people.includes(user)
    ) {
      people.push(user);
    }
  }
  for (const message of source) {
    for (const id of mentionedUserIds(rawTextOf(message))) {
      if (id !== bot.botUserId && !people.includes(id)) people.push(id);
    }
  }
  const { names, state } = await resolveNames(people, row, bot, deps);
  const nameOf = (id: string): string =>
    id === bot.botUserId ? 'you' : (names.get(id) ?? labelFor(row, id));

  const filesReadable = bot.scopes.includes(SLACK_FILES_READ_SCOPE);
  let handleFailed = false;
  const handleFor = (fileId: string): string => {
    const handle = deps.sign({
      v: SLACK_THREAD_TOKEN_VERSION,
      kind: SLACK_THREAD_FILE_HANDLE_KIND,
      rowId,
      fileId,
      exp,
    });
    if (handle === null) {
      handleFailed = true;
      return 'x.x';
    }
    return handle;
  };

  let replyCount: number | undefined;
  const messages: SlackThreadMessage[] = source.map((message) => {
    const ts = stringOf(message.ts) ?? '';
    const role = roleOf(message, row, bot);
    if (ts === threadTs) {
      const count = message.reply_count;
      replyCount =
        typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
          ? count
          : 0;
    }
    const user = stringOf(message.user);
    const author =
      role === 'app'
        ? appNameOf(message)
        : role === 'you'
          ? 'you'
          : user !== undefined
            ? nameOf(user)
            : 'someone';
    const decoded = decodeSlackText(rawTextOf(message), nameOf);
    const text = cutText(decoded, SLACK_THREAD_MESSAGE_TEXT_CAP).text;
    const withFiles = hasFiles(message);
    return {
      ts,
      author,
      role,
      isRequest: ts === row.messageTs,
      text,
      files: filesReadable ? listFiles(message, handleFor) : [],
      ...(withFiles && !filesReadable ? { filesOmitted: true as const } : {}),
    };
  });
  if (handleFailed) return refuse('unavailable');

  const fitted = fitResult(messages, threadTs);
  let nextCursor: string | undefined;
  if (hasMore && page < SLACK_THREAD_MAX_PAGES && read.page.nextCursor !== '') {
    const minted = deps.sign({
      v: SLACK_THREAD_TOKEN_VERSION,
      kind: SLACK_THREAD_CURSOR_KIND,
      rowId,
      page: page + 1,
      slackCursor: read.page.nextCursor,
      exp,
    });
    if (minted === null) return refuse('unavailable');
    nextCursor = minted;
  }

  const fileCount = fitted.messages.reduce(
    (sum, message) => sum + message.files.length,
    0,
  );
  deps.logger.info('slack.thread_context.read', {
    ...ids,
    page,
    outcome: 'ok',
    messageCount: fitted.messages.length,
    omittedMessages: fitted.omitted,
    fileCount,
    names: state,
    requestIncluded,
    requestMissing,
  });

  return {
    ok: true,
    value: {
      requestKey: row.userMessageId,
      order,
      page,
      hasMore,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(replyCount === undefined ? {} : { replyCount }),
      requestIncluded,
      requestMissing,
      names: state,
      omittedMessages: fitted.omitted,
      notice: SLACK_THREAD_UNTRUSTED_NOTICE,
      messages: fitted.messages,
    },
  };
}

/** `POST /api/v1/slack/thread-context`. */
export async function readSlackThreadContext(
  request: Request,
  body: SlackThreadContextBody,
  given?: SlackThreadContextDeps,
): Promise<SlackThreadContextOutcome<SlackThreadReadResponse>> {
  const deps = given ?? productionDeps(await readSlackTableMode());
  try {
    const result = await withDeadline(deps.readDeadlineMs, async (signal) => {
      // 1. The caller.
      const auth = await authenticate(request, deps);
      if (!auth.ok) return auth;
      // 2. The body.
      if (!body.ok) return refuse<SlackThreadReadResponse>('invalid_request');
      const parsed = slackThreadReadRequestSchema.safeParse(body.json);
      if (!parsed.success) {
        return refuse<SlackThreadReadResponse>('invalid_request');
      }
      // 3. The cursor.
      let page = 1;
      let rowId: string | null = null;
      let slackCursor: string | undefined;
      if (parsed.data.cursor !== undefined) {
        const cursor = readToken(parsed.data.cursor, isCursorPayload, deps);
        if (!cursor.ok) return refuse<SlackThreadReadResponse>(cursor.refusal);
        page = cursor.payload.page;
        rowId = cursor.payload.rowId;
        slackCursor = cursor.payload.slackCursor;
      }
      // 4 to 8.
      const authorized = await authorizeRow(
        auth.value,
        parsed.data.chatId,
        rowId,
        deps,
      );
      if (!authorized.ok) return authorized;
      if (page > SLACK_THREAD_MAX_PAGES) {
        return refuse<SlackThreadReadResponse>('page_limit');
      }
      if (deps.sign({ v: 0 }) === null) {
        return refuse<SlackThreadReadResponse>('unavailable');
      }
      return readAuthorized(authorized.value, page, slackCursor, signal, deps);
    });
    if (result === DEADLINE) {
      deps.logger.warn('slack.thread_context.read_deadline', {});
      return refuse('unavailable');
    }
    return result;
  } catch (error) {
    deps.logger.warn('slack.thread_context.read_failed', {
      errorName: errorNameOf(error),
    });
    return refuse('unavailable');
  }
}

// ---------------------------------------------------------------------------
// File open
// ---------------------------------------------------------------------------

/** The image type from the bytes' magic number, or null. */
export function sniffImageMimeType(
  bytes: Uint8Array,
): SlackThreadImageMimeType | null {
  const at = (index: number): number => bytes[index] ?? -1;
  if (
    at(0) === 0x89 &&
    at(1) === 0x50 &&
    at(2) === 0x4e &&
    at(3) === 0x47 &&
    at(4) === 0x0d &&
    at(5) === 0x0a &&
    at(6) === 0x1a &&
    at(7) === 0x0a
  ) {
    return 'image/png';
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (
    at(0) === 0x47 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x38 &&
    (at(4) === 0x37 || at(4) === 0x39) &&
    at(5) === 0x61
  ) {
    return 'image/gif';
  }
  if (
    at(0) === 0x52 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x46 &&
    at(8) === 0x57 &&
    at(9) === 0x45 &&
    at(10) === 0x42 &&
    at(11) === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/** Whether the bytes look like an HTML page: Slack's sign-in page. */
function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 512))
    .toString('utf8')
    .trimStart()
    .toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

function channelsSharedIn(file: Record<string, unknown>): Set<string> {
  const channels = new Set<string>();
  for (const key of ['channels', 'groups', 'ims']) {
    const list = file[key];
    if (!Array.isArray(list)) continue;
    for (const id of list) if (typeof id === 'string') channels.add(id);
  }
  const shares = file.shares;
  if (isRecord(shares)) {
    for (const scope of ['public', 'private']) {
      const byChannel = shares[scope];
      if (!isRecord(byChannel)) continue;
      for (const id of Object.keys(byChannel)) channels.add(id);
    }
  }
  return channels;
}

function dimensionOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

async function openAuthorized(
  authorized: AuthorizedRow,
  fileId: string,
  signal: AbortSignal,
  deps: SlackThreadContextDeps,
): Promise<SlackThreadContextOutcome<SlackThreadFileResponse>> {
  const { row, bot } = authorized;
  const ids = logIdsOf(row);
  const finish = (
    outcome: SlackThreadContextOutcome<SlackThreadFileResponse>,
    fields: Record<string, unknown> = {},
  ): SlackThreadContextOutcome<SlackThreadFileResponse> => {
    deps.logger.info('slack.thread_context.file', {
      ...ids,
      outcome: outcome.ok ? 'ok' : outcome.refusal,
      ...fields,
    });
    return outcome;
  };

  if (!bot.scopes.includes(SLACK_FILES_READ_SCOPE)) {
    return finish(refuse('missing_scope'));
  }
  const info = await deps.slack.fileInfo(bot.botToken, fileId);
  if (!info.ok) {
    if (FILE_GONE_SLACK_ERRORS.has(info.error)) {
      return finish(refuse('file_unavailable'), { slackError: info.error });
    }
    if (info.error === 'missing_scope') {
      return finish(refuse('missing_scope'), { slackError: info.error });
    }
    if (info.error === 'ratelimited') {
      // `files.info` keeps its own tier: no budget note.
      return finish(
        refuse(
          'rate_limited',
          Math.max(1, Math.ceil((info.retryAfterMs ?? 1000) / 1000)),
        ),
        { slackError: info.error },
      );
    }
    return finish(
      refuse(
        NOT_AVAILABLE_SLACK_ERRORS.has(info.error)
          ? 'not_available'
          : 'unavailable',
      ),
      { slackError: info.error },
    );
  }
  const file = info.body.file;
  if (!isRecord(file) || file.id !== fileId) {
    return finish(refuse('file_unavailable'));
  }
  const mode = stringOf(file.mode);
  if (
    mode === 'tombstone' ||
    mode === 'hidden_by_limit' ||
    mode === 'external' ||
    file.is_external === true
  ) {
    return finish(refuse('file_unavailable'));
  }
  const shared = channelsSharedIn(file);
  if (shared.size > 0 && !shared.has(row.channelId)) {
    return finish(refuse('file_unavailable'));
  }
  const kind = fileKindOf(file);
  if (kind === 'other') return finish(refuse('file_unsupported'), { kind });
  const declaredSize = sizeOf(file.size);
  const maxBytes =
    kind === 'image'
      ? SLACK_THREAD_IMAGE_MAX_BYTES
      : SLACK_THREAD_TEXT_FILE_MAX_BYTES;
  if (declaredSize > maxBytes) {
    return finish(refuse('file_too_large'), { kind });
  }
  const width = dimensionOf(file.original_w);
  const height = dimensionOf(file.original_h);
  if (
    kind === 'image' &&
    width !== undefined &&
    height !== undefined &&
    width * height > SLACK_THREAD_IMAGE_MAX_PIXELS
  ) {
    return finish(refuse('file_too_large'), { kind });
  }
  const url = stringOf(file.url_private_download) ?? stringOf(file.url_private);
  if (url === undefined) return finish(refuse('file_unavailable'), { kind });

  const download = await deps.slack.downloadFile(bot.botToken, url, {
    maxBytes,
    signal,
  });
  if (!download.ok) {
    const refusal: SlackThreadContextRefusal =
      download.error === 'too_large'
        ? 'file_too_large'
        : download.error === 'request_failed'
          ? 'unavailable'
          : 'file_unavailable';
    return finish(refuse(refusal), { kind, downloadError: download.error });
  }
  const bytes = download.bytes;
  const name = fileNameOf(file);

  if (kind === 'image') {
    const mimeType = sniffImageMimeType(bytes);
    if (mimeType === null) {
      return finish(
        refuse(looksLikeHtml(bytes) ? 'file_unavailable' : 'file_unsupported'),
        { kind },
      );
    }
    return finish(
      {
        ok: true,
        value: {
          requestKey: row.userMessageId,
          kind: 'image',
          name,
          mimeType,
          sizeBytes: bytes.byteLength,
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
          dataBase64: Buffer.from(bytes).toString('base64'),
        },
      },
      { kind, sizeBucket: sizeBucket(bytes.byteLength) },
    );
  }

  if (bytes.includes(0)) return finish(refuse('file_unsupported'), { kind });
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return finish(refuse('file_unsupported'), { kind });
  }
  const declaredMime = (stringOf(file.mimetype) ?? '').toLowerCase();
  if (
    looksLikeHtml(bytes) &&
    declaredMime !== 'text/html' &&
    stringOf(file.filetype) !== 'html'
  ) {
    return finish(refuse('file_unavailable'), { kind });
  }
  const cut = cutText(decoded, SLACK_THREAD_TEXT_FILE_CHAR_CAP);
  return finish(
    {
      ok: true,
      value: {
        requestKey: row.userMessageId,
        kind: 'text',
        name,
        mimeType: declaredMime.slice(0, 128),
        sizeBytes: bytes.byteLength,
        text: cut.text,
        ...(cut.cut ? { cut: true as const } : {}),
      },
    },
    { kind, sizeBucket: sizeBucket(bytes.byteLength) },
  );
}

/** `POST /api/v1/slack/thread-context/file`. */
export async function openSlackThreadFile(
  request: Request,
  body: SlackThreadContextBody,
  given?: SlackThreadContextDeps,
): Promise<SlackThreadContextOutcome<SlackThreadFileResponse>> {
  const deps = given ?? productionDeps(await readSlackTableMode());
  try {
    const result = await withDeadline(deps.fileDeadlineMs, async (signal) => {
      const auth = await authenticate(request, deps);
      if (!auth.ok) return auth;
      if (!body.ok) return refuse<SlackThreadFileResponse>('invalid_request');
      const parsed = slackThreadFileRequestSchema.safeParse(body.json);
      if (!parsed.success) {
        return refuse<SlackThreadFileResponse>('invalid_request');
      }
      const handle = readToken(parsed.data.handle, isHandlePayload, deps);
      if (!handle.ok) return refuse<SlackThreadFileResponse>(handle.refusal);
      const authorized = await authorizeRow(
        auth.value,
        parsed.data.chatId,
        handle.payload.rowId,
        deps,
      );
      if (!authorized.ok) return authorized;
      return openAuthorized(
        authorized.value,
        handle.payload.fileId,
        signal,
        deps,
      );
    });
    if (result === DEADLINE) {
      deps.logger.warn('slack.thread_context.file_deadline', {});
      return refuse('unavailable');
    }
    return result;
  } catch (error) {
    deps.logger.warn('slack.thread_context.file_failed', {
      errorName: errorNameOf(error),
    });
    return refuse('unavailable');
  }
}
