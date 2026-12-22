// Per-chat account pins (CAN-10365). A chat in Automatic leaves the choice of
// account to the proxy's own routing. A pinned chat sends every request its
// harness session makes (turns, token counts, compaction, the harness's own
// background calls) and its delegated runs' requests to one account: the
// loopback broker rewrites the proxy-bound model to that account's own route
// (`<prefix>/<model>`, see pin-routes.ts). The harness keeps its model and
// session, so the conversation continues unchanged. The app's own helper
// calls keep Automatic: the worktree's (branch names, commit messages,
// summaries) and, today, a chat's one-time title from its first message.
//
// A pin names one credential on one connection. When that credential is
// gone, replaced, turned off, signed out, or no longer has a route of its
// own, the chat's requests are refused here with the reason. They never go
// to another account or billing route. Core-daemon owns the file. The
// broker mirrors it to apply pending choices at the reply boundary.
//
// A Claude chat can instead use the device's own Claude login (CAN-10320):
// its session then starts without the proxy, on the user's subscription,
// while other chats keep the proxy. The choices exclude each other: a pin,
// the Claude login, or neither (Automatic). A choice made while the chat's
// reply runs waits for that reply to end, so the reply keeps the route it
// started on.

import type {
  AccountProxyPinCandidate,
  AccountProxyPinState,
} from '@canopy/protocol/canopy-core';
import type { daemonAccountProxy } from '../lib/daemon-account-proxy-route';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  accountProxyAccountsForHarness,
  isAccountProxyAccountSignedOut,
  parseAccountProxyTraceId,
  type AccountProxyHarness,
} from '@canopy/desktop-shared/lib/account-proxy';
import type {
  AccountProxyAccount,
  AccountProxyChatPin,
  AccountProxyChatPinRequest,
  AccountProxyChatPinView,
  AccountProxyConnection,
  AccountProxyDirectBlocker,
  AccountProxyDirectChoice,
  AccountProxyPendingChatRoute,
  AccountProxyPinProblem,
  AccountProxySetChatPinRequest,
  AccountProxyStatus,
} from '@canopy/desktop-shared/types/account-proxy';
import type { GatewayPreparedRequest } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import {
  accountProxyPinBlockerMessage,
  detectCredentialPrefix,
  pinnedModelName,
  provisionedAccountProxyPrefix,
  resolveAccountProxyPinRoutes,
  type AccountProxyPinRoute,
  type CredentialPrefix,
} from './pin-routes';
import {
  parseCredentialModelIds,
  type AccountProxyRouteFacts,
} from './pin-route-facts';
import type { canResumeAccountProxyChat } from './quota-recovery';
import type { AccountProxyPinSnapshot } from './service';

/**
 * What this module takes from main. It is built as its own file and loaded
 * on first use (`chat-pins-lazy.ts`), so main's stateful modules (the proxy
 * service, its key store, paths, logging) come in here instead of being
 * bundled a second time.
 */
export interface ChatPinsIo {
  readonly daemon: Pick<
    typeof daemonAccountProxy,
    'chatPin' | 'setChatPin' | 'loadPins' | 'savePins'
  >;
  readonly connectionRouting: (
    harness: AccountProxyHarness,
  ) => Promise<AccountProxyConnection | null>;
  readonly pinSnapshot: () => AccountProxyPinSnapshot | null;
  readonly readStatus: (options: {
    readonly refresh?: boolean;
    /** A refresh this recent is shared instead of read again. */
    readonly maxAgeMs?: number;
  }) => Promise<AccountProxyStatus>;
  /** The proxy's `/credentials/models` answer for one sign-in. */
  readonly credentialModels: (
    connectionId: string,
    fileName: string,
  ) => Promise<unknown>;
  readonly setCredentialPrefix: (
    connectionId: string,
    authIndex: string,
    prefix: string,
  ) => Promise<void>;
  readonly canResume: typeof canResumeAccountProxyChat;
  readonly chatKey: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => string;
  readonly log: (message: string, details: Record<string, unknown>) => void;
  /**
   * Whether the chat's reply is running, or a message waits for one (the
   * session's `pendingMessageCount`). Background tasks a reply started don't
   * hold a choice back: like the chat's next turn, their later requests use
   * the choice in effect when they are sent.
   */
  readonly turnActive: (chat: ChatIds) => boolean;
  /** Main's synchronous copy of which chats use their Claude login. */
  readonly publishNativeSignInChats: (keys: ReadonlySet<string>) => void;
  /** Why the chat can't use the device's Claude login now; null if it can. */
  readonly nativeSignInBlocker: (
    chat: ChatIds,
    model: string | undefined,
  ) => Promise<AccountProxyDirectBlocker | null>;
}

/** The chat a pending choice belongs to. */
interface ChatIds {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

let io: ChatPinsIo | null = null;

/** Main's account-proxy service reads each config's routes with this. */
export { parseAccountProxyRouteFacts } from './pin-route-facts';

/** Called once by the loader before any other export is used. */
export function setChatPinsIo(next: ChatPinsIo): void {
  io = next;
}

function deps(): ChatPinsIo {
  if (!io) throw new Error('Chat pins are not set up.');
  return io;
}

/** A pin as kept on disk. */
interface StoredPin extends AccountProxyChatPin {
  readonly harness: AccountProxyHarness;
  /** The route the pin was made on; requests use it. */
  readonly prefix: string;
}

/** A Claude chat that uses the device's own Claude login (CAN-10320). */
interface StoredNativeSignIn {
  readonly harness: 'claude';
  /** Epoch milliseconds. */
  readonly chosenAt: number;
}

type StoredChoice =
  | { readonly kind: 'automatic' }
  | { readonly kind: 'direct' }
  | { readonly kind: 'pin'; readonly pin: StoredPin };

/** A choice made during a reply, applied when it ends. */
interface StoredPending {
  readonly harness: AccountProxyHarness;
  readonly chat: ChatIds;
  readonly choice: StoredChoice;
  /** Epoch milliseconds. */
  readonly requestedAt: number;
}

/** Every chat's choice, as the file holds it. */
interface ChatRoutes {
  readonly pins: ReadonlyMap<string, StoredPin>;
  readonly direct: ReadonlyMap<string, StoredNativeSignIn>;
  readonly pending: ReadonlyMap<string, StoredPending>;
}

/** Bounds the file for apps that pin many short-lived chats. */
const MAX_PINS = 5000;
/** How long a read of the proxy's routes stands for a request's check. */
const ROUTES_MAX_AGE_MS = 60_000;
/** A read with routes it couldn't see stands only briefly. */
const PARTIAL_ROUTES_MAX_AGE_MS = 10_000;
/** How long a sign-in credential's model list is reused. */
const CREDENTIAL_MODELS_MAX_AGE_MS = 60_000;
const PROVISION_VERIFY_ATTEMPTS = 10;
const PROVISION_VERIFY_DELAY_MS = 300;
const QUOTA_POLL_MS = 5000;
/** The longest pause between checks of a pinned account at its limit. */
const QUOTA_POLL_MAX_MS = 60_000;
const LOADED_AT = Date.now();
/** A status message that names a quota, as quota-recovery.ts reads it. */
const QUOTA_MESSAGE = /quota|usage.limit|rate.limit|429|model_cooldown/i;
/**
 * How long an operator's prefix keeps serving a pin that can't be checked:
 * someone could give the prefix to another credential meanwhile. A prefix
 * this app gave is the credential's own id and needs no limit.
 */
const UNCHECKED_GRACE_MS = 10 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let revision: string | null = null;
let routes: ChatRoutes | null = null;
let loading: Promise<ChatRoutes> | null = null;
// A reply can end before the daemon confirms its choice. Remember that
// exact request across reloads, even if another reply has already started.
const appliedPending = new Map<string, StoredPending>();
/** Every save, across chats, one at a time. */
let saves: Promise<unknown> = Promise.resolve();

function errnoCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

/** Puts `next` in effect and tells main which chats use their sign-in. */
function applyRoutes(next: ChatRoutes): void {
  const before = routes?.direct;
  routes = next;
  if (
    before?.size === next.direct.size &&
    [...next.direct.keys()].every((key) => before.has(key))
  )
    return;
  deps().publishNativeSignInChats(new Set(next.direct.keys()));
}

/**
 * The pins file. Only a missing file means no pins: any other read error is
 * thrown and not remembered, so pinned chats are refused rather than sent
 * Automatic, and the next call tries again. A file that isn't JSON is moved
 * aside, not overwritten, as is one of another shape or version; a malformed
 * entry is dropped, so that chat is in Automatic again. A choice still
 * waiting for a reply that ended, such as one from before a restart, applies
 * as the file loads.
 */
async function loadRoutes(): Promise<ChatRoutes> {
  if (routes) return routes;
  const current =
    loading ??
    (async (): Promise<ChatRoutes> => {
      const snapshot = await deps().daemon.loadPins();
      if (routes) return routes;
      revision = snapshot.revision;
      const loaded: ChatRoutes = {
        pins: new Map(
          snapshot.state.pins.map(({ key, value }) => [key, value]),
        ),
        direct: new Map(
          snapshot.state.direct.map(({ key, value }) => [key, value]),
        ),
        pending: new Map(
          snapshot.state.pending.map(({ key, value }) => [key, value]),
        ),
      };
      for (const [key, applied] of appliedPending) {
        if (!isDeepStrictEqual(loaded.pending.get(key), applied))
          appliedPending.delete(key);
      }
      return applyReplyChoices(loaded);
    })();
  loading = current;
  try {
    return await current;
  } catch (error) {
    if (loading === current) loading = null;
    throw error;
  }
}

async function loadPins(): Promise<ReadonlyMap<string, StoredPin>> {
  return (await loadRoutes()).pins;
}

async function persist(current: ChatRoutes): Promise<void> {
  const state: AccountProxyPinState = {
    pins: Array.from(current.pins, ([key, value]) => ({ key, value })),
    direct: Array.from(current.direct, ([key, value]) => ({ key, value })),
    pending: Array.from(current.pending, ([key, value]) => ({ key, value })),
  };
  const applied = new Map(appliedPending);
  try {
    revision = (await deps().daemon.savePins(revision, state)).revision;
    // Leave choices that took effect while this save was running alone.
    for (const [key, pending] of applied) {
      if (appliedPending.get(key) === pending) appliedPending.delete(key);
    }
  } catch (error) {
    // A lost acknowledgement can mean the choice is already on disk.
    // The next request must reload before choosing a billing route.
    routes = null;
    loading = null;
    throw error;
  }
}

/** `map` with `key` set last, the oldest entries dropped past the cap. */
function withEntry<T>(
  map: ReadonlyMap<string, T>,
  key: string,
  value: T,
  kind: 'pin' | 'direct' | 'pending',
): Map<string, T> {
  const next = new Map(map);
  next.delete(key);
  next.set(key, value);
  // A Claude login choice or a waiting choice is never dropped: that would
  // move the chat's work back to the proxy without the person choosing it.
  // New Claude login choices are refused at the cap instead (resolveChoice);
  // waiting choices are bounded by the replies running.
  if (kind !== 'pin') return next;
  let evicted = 0;
  while (next.size > MAX_PINS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
    evicted += 1;
  }
  // The least recently chosen chats go back to Automatic: the one place a
  // choice is dropped without the person making it.
  if (evicted > 0)
    deps().log('[account-proxy] oldest chat choices dropped', {
      kind,
      evicted,
      max: MAX_PINS,
    });
  return next;
}

function without<T>(map: ReadonlyMap<string, T>, key: string): Map<string, T> {
  const next = new Map(map);
  next.delete(key);
  return next;
}

/**
 * The routes with `harness`'s `choice` in effect for the chat and nothing
 * pending. Only a Claude choice changes the chat's Claude login choice: a
 * chat that switches to Codex keeps it for when it switches back.
 */
function withChoice(
  current: ChatRoutes,
  key: string,
  choice: StoredChoice,
  harness: AccountProxyHarness,
): ChatRoutes {
  return {
    pins:
      choice.kind === 'pin'
        ? withEntry(current.pins, key, choice.pin, 'pin')
        : without(current.pins, key),
    direct:
      harness !== 'claude'
        ? current.direct
        : choice.kind !== 'direct'
          ? without(current.direct, key)
          : current.direct.has(key)
            ? current.direct
            : withEntry(
                current.direct,
                key,
                { harness: 'claude', chosenAt: Date.now() },
                'direct',
              ),
    pending: without(current.pending, key),
  };
}

function sameMap<T>(
  x: ReadonlyMap<string, T>,
  y: ReadonlyMap<string, T>,
): boolean {
  return (
    x.size === y.size && [...x].every(([key, value]) => y.get(key) === value)
  );
}

function sameRoutes(a: ChatRoutes, b: ChatRoutes): boolean {
  return (
    sameMap(a.pins, b.pins) &&
    sameMap(a.direct, b.direct) &&
    sameMap(a.pending, b.pending)
  );
}

/**
 * Saves first, then applies, so the choice in effect is the choice on disk.
 * Saves run one at a time, each from the state the one before left, so two
 * chats' changes never drop each other.
 */
function saveRoutes(
  change: (current: ChatRoutes) => ChatRoutes,
): Promise<void> {
  const save = saves
    .catch(() => undefined)
    .then(async (): Promise<void> => {
      const current = await loadRoutes();
      const next = change(current);
      if (sameRoutes(current, next)) return;
      await persist(next);
      // A reply that ended meanwhile applied its choice in memory: keep it,
      // with this change on top, and save that too.
      const latest = routes ?? current;
      const final = latest === current ? next : change(latest);
      applyRoutes(final);
      if (final !== next) await persist(final);
    });
  saves = save;
  return save;
}

/**
 * Applies each choice whose chat's reply has ended. Called on every change in
 * chat activity, so the next turn starts on the new choice. The change takes
 * effect here at once, before it is saved: a save that fails leaves the
 * choice pending on disk, and the next load applies it again.
 */
export function applyEndedReplyChoices(): void {
  if (routes?.pending.size) applyReplyChoices(routes);
}

function applyReplyChoices(current: ChatRoutes): ChatRoutes {
  let next = current;
  for (const [key, pending] of current.pending) {
    if (
      deps().turnActive(pending.chat) &&
      !isDeepStrictEqual(appliedPending.get(key), pending)
    )
      continue;
    appliedPending.set(key, pending);
    next = withChoice(next, key, pending.choice, pending.harness);
    deps().log('[account-proxy] chat choice applied after its reply', {
      harness: pending.harness,
      choice: pending.choice.kind,
    });
  }
  // Publish only the reconciled snapshot to the synchronous broker.
  if (next !== routes) applyRoutes(next);
  if (next === current) return next;
  // Saved after any save already running, as the state is by then.
  saves = saves
    .catch(() => undefined)
    .then(() => (routes ? persist(routes) : undefined))
    .catch((error: unknown) => {
      deps().log('[account-proxy] chat choice save failed', {
        code: errnoCode(error) ?? 'unknown',
      });
    });
  return next;
}

/** The pin as the renderer sees it, without this module's own fields. */
function publicPin(pin: StoredPin): AccountProxyChatPin {
  return {
    connectionId: pin.connectionId,
    authIndex: pin.authIndex,
    provider: pin.provider,
    source: pin.source,
    label: pin.label,
    pinnedAt: pin.pinnedAt,
  };
}

/** The pin for a session or, for a run of its own, its parent chat's. */
function pinFor(
  current: ReadonlyMap<string, StoredPin>,
  sessionKey: string,
  parentSessionKey?: string,
): StoredPin | null {
  return (
    current.get(sessionKey) ??
    (parentSessionKey ? current.get(parentSessionKey) : undefined) ??
    null
  );
}

// ---------------------------------------------------------------------------
// The proxy's routes

interface RouteCatalog {
  readonly connectionId: string;
  readonly at: number;
  readonly accounts: readonly AccountProxyAccount[];
  readonly facts: AccountProxyRouteFacts | null;
  readonly routes: ReadonlyMap<string, AccountProxyPinRoute>;
  readonly maxAgeMs: number;
}

let catalog: RouteCatalog | null = null;
let routesRead = false;
/** Bumped when the routes change here, so an older read isn't kept. */
let catalogGeneration = 0;
let catalogRead: {
  connectionId: string;
  generation: number;
  promise: Promise<RouteCatalog>;
} | null = null;
const credentialModels = new Map<
  string,
  { readonly at: number; readonly ids: readonly string[] }
>();

const EMPTY_FACTS: AccountProxyRouteFacts = {
  forceModelPrefix: null,
  configRoutes: new Map(),
};

async function credentialPrefix(
  connectionId: string,
  account: AccountProxyAccount,
  forceModelPrefix: boolean,
  fresh: boolean,
): Promise<CredentialPrefix> {
  if (!account.fileName) return { kind: 'unknown' };
  const key = `${connectionId}\n${account.fileName}`;
  const cached = credentialModels.get(key);
  let ids = cached?.ids;
  if (
    fresh ||
    !cached ||
    Date.now() - cached.at >
      // A credential that publishes nothing may be turned on again soon.
      (cached.ids.length === 0
        ? PARTIAL_ROUTES_MAX_AGE_MS
        : CREDENTIAL_MODELS_MAX_AGE_MS)
  ) {
    try {
      ids = parseCredentialModelIds(
        await deps().credentialModels(connectionId, account.fileName),
      );
      credentialModels.set(key, { at: Date.now(), ids });
    } catch {
      return { kind: 'unknown' };
    }
  }
  return detectCredentialPrefix(ids ?? [], forceModelPrefix);
}

/**
 * Every account's route on `connectionId`, from the last account list and a
 * read of each sign-in's published models. Reads that start together share
 * one.
 */
async function readRouteCatalog(
  connectionId: string,
  options: { readonly fresh?: boolean } = {},
): Promise<RouteCatalog> {
  if (
    !options.fresh &&
    catalog?.connectionId === connectionId &&
    Date.now() - catalog.at < catalog.maxAgeMs &&
    // A newer read of the proxy's accounts may have moved a prefix.
    catalog.at >= (deps().pinSnapshot()?.refreshedAt ?? 0)
  )
    return catalog;
  if (
    !options.fresh &&
    catalogRead?.connectionId === connectionId &&
    catalogRead.generation === catalogGeneration
  )
    return catalogRead.promise;
  const generation = catalogGeneration;
  const promise = (async (): Promise<RouteCatalog> => {
    // Reads before this module loaded skipped the routes, so the first one
    // here reads the server again.
    await deps().readStatus({ refresh: options.fresh === true || !routesRead });
    routesRead = true;
    const snap = deps().pinSnapshot();
    if (!snap || snap.connectionId !== connectionId || snap.failed) {
      throw new Error("Couldn't read the account proxy's accounts.");
    }
    const facts = snap.routeFacts;
    const forced = facts?.forceModelPrefix ?? true;
    const signIns = snap.accounts.filter(
      (account) => account.source === 'sign-in',
    );
    const prefixes = new Map<string, CredentialPrefix>();
    await Promise.all(
      signIns.map(async (account) => {
        prefixes.set(
          account.authIndex,
          await credentialPrefix(
            connectionId,
            account,
            forced,
            options.fresh === true,
          ),
        );
      }),
    );
    const routes = resolveAccountProxyPinRoutes({
      accounts: snap.accounts,
      facts: facts ?? EMPTY_FACTS,
      credentialPrefixes: prefixes,
    });
    // Without the server config, no API key's route is known.
    if (!facts) {
      for (const account of snap.accounts) {
        if (account.source === 'api-key')
          routes.set(account.authIndex, {
            kind: 'blocked',
            blocker: 'unknown',
          });
      }
    }
    const partial = [...routes.values()].some(
      (route) =>
        route.kind === 'blocked' &&
        (route.blocker === 'unknown' || route.blocker === 'unverified'),
    );
    const next: RouteCatalog = {
      connectionId,
      at: Date.now(),
      accounts: snap.accounts,
      facts,
      routes,
      maxAgeMs: partial ? PARTIAL_ROUTES_MAX_AGE_MS : ROUTES_MAX_AGE_MS,
    };
    if (generation === catalogGeneration) catalog = next;
    return next;
  })();
  const entry = { connectionId, generation, promise };
  catalogRead = entry;
  try {
    return await promise;
  } finally {
    if (catalogRead === entry) catalogRead = null;
  }
}

// ---------------------------------------------------------------------------
// Pin state

/** The model a chat's proxied requests last named, by session. */
const requestModels = new Map<string, string>();
const MAX_REQUEST_MODELS = 500;

/** Records the model a session's turn asked the proxy for. */
export function recordAccountProxyRequestModel(
  sessionKey: string,
  model: string,
): void {
  requestModels.delete(sessionKey);
  requestModels.set(sessionKey, model);
  while (requestModels.size > MAX_REQUEST_MODELS) {
    const oldest = requestModels.keys().next().value;
    if (oldest === undefined) break;
    requestModels.delete(oldest);
  }
}

/** A full model name, as opposed to a picker alias such as `opus`. */
const FULL_MODEL_NAME = /^(claude|gpt)-/i;

/**
 * The model to check configured model lists against (CAN-10448, first item):
 * the chat's own model when it is a full name. A picker alias such as `opus`
 * resolves to the model the chat's turns last named, but only one of that
 * alias's family: the harness's own background calls (often Haiku) and the
 * model before a switch use the same turn path, and must not rule an account
 * in or out. Anything else isn't compared, so no account is ruled out on a
 * guess.
 */
function comparableModel(
  sessionKey: string,
  model: string | undefined,
): string | undefined {
  if (!model) return undefined;
  if (FULL_MODEL_NAME.test(model)) return model;
  const observed = requestModels.get(sessionKey);
  // A variant such as `sonnet[1m]` names the same family.
  const alias = model.toLowerCase().replace(/\[[^\]]*\]$/, '');
  return observed &&
    FULL_MODEL_NAME.test(observed) &&
    /^[a-z]+$/.test(alias) &&
    observed.toLowerCase().includes(`-${alias}`)
    ? observed
    : undefined;
}

/**
 * Pinned accounts that last answered 429, by connection and account: since
 * when, and how many checks have waited on it. The proxy's account list
 * reports cooldowns for sign-ins only, so this is how an API key's card says
 * it reached its limit, and how its pauses keep growing across the broker's
 * repeated waits. Its next success clears it.
 */
const limitedAccounts = new Map<string, { since: number; checks: number }>();
/** When each pinned account's own route was last confirmed. */
const verifiedAt = new Map<string, number>();

function accountKey(connectionId: string, authIndex: string): string {
  return `${connectionId}\n${authIndex}`;
}

/** The proxy answered; a success clears its account's limit. */
export function noteAccountProxyResponse(
  connectionId: string,
  status: number,
  traceId: string | null,
): void {
  if (status < 200 || status >= 300) return;
  const trace = parseAccountProxyTraceId(traceId);
  if (trace) limitedAccounts.delete(accountKey(connectionId, trace.authIndex));
}

/**
 * Whether the account an id names is still the pinned credential. An API
 * key's id comes from the key itself, so the same id is the same key; its
 * label changes with its group's other keys. A sign-in's id comes from its
 * file, so a file signed in again as someone else keeps the id but not the
 * email.
 */
function sameCredential(pin: StoredPin, account: AccountProxyAccount): boolean {
  return (
    account.provider === pin.provider &&
    account.source === pin.source &&
    (pin.source === 'api-key' || account.label === pin.label)
  );
}

/** Whether a route read says the pin's own route is gone. */
function routeGone(
  pin: StoredPin,
  route: AccountProxyPinRoute | undefined,
): boolean {
  if (route === undefined) return false;
  if (route.kind === 'route') return route.prefix !== pin.prefix;
  if (route.kind === 'provision') return true;
  // Unread routes can't say; the pin keeps its own, which only it serves.
  return route.blocker !== 'unknown' && route.blocker !== 'unverified';
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * What stops a pin from serving now, from the last account list: null when
 * it can. `limited` doesn't stop requests; the proxy answers those.
 */
function pinProblem(
  pin: StoredPin,
  connectionId: string | null,
  accounts: readonly AccountProxyAccount[] | null,
  route: AccountProxyPinRoute | undefined,
): AccountProxyPinProblem | null {
  const name = pin.label || 'The pinned account';
  if (connectionId !== null && connectionId !== pin.connectionId) {
    return {
      code: 'connection',
      message: `${name} is on a proxy this device is no longer connected to.`,
      availableAt: null,
    };
  }
  if (accounts === null) {
    return {
      code: 'unchecked',
      message: `Couldn't reach the account proxy to check ${name}.`,
      availableAt: null,
    };
  }
  const account = accounts.find(
    (candidate) => candidate.authIndex === pin.authIndex,
  );
  if (!account) {
    return {
      code: 'removed',
      message: `${name} is no longer on the proxy.`,
      availableAt: null,
    };
  }
  if (!sameCredential(pin, account)) {
    return {
      code: 'replaced',
      message: `The account pinned as ${name} was replaced on the proxy.`,
      availableAt: null,
    };
  }
  if (account.status === 'disabled') {
    return {
      code: 'disabled',
      message: `${name} is turned off in the proxy.`,
      availableAt: null,
    };
  }
  if (isAccountProxyAccountSignedOut(account)) {
    return {
      code: 'signed-out',
      message: `${name} needs a new login.`,
      availableAt: null,
    };
  }
  if (routeGone(pin, route)) {
    return {
      code: 'route',
      message: `The proxy no longer has a route to ${name} alone.`,
      availableAt: null,
    };
  }
  const atLimit =
    account.status === 'cooling' ||
    limitedAccounts.has(accountKey(pin.connectionId, pin.authIndex)) ||
    (account.status === 'error' &&
      QUOTA_MESSAGE.test(account.statusMessage ?? ''));
  if (atLimit || account.status === 'error') {
    const availableAt = account.availableAt;
    return {
      code: 'limited',
      message: !atLimit
        ? `${name} can't serve requests right now.`
        : availableAt !== null && availableAt > Date.now()
          ? `${name} reached its limit. Back at ${clock(availableAt)}.`
          : `${name} reached its limit.`,
      availableAt,
    };
  }
  return null;
}

/** Model names are short; anything longer is not one. */
const MAX_MODEL_LENGTH = 200;
/** The proxy's account ids are 16 hex characters; allow some headroom. */
const MAX_AUTH_INDEX_LENGTH = 64;

/** Checks a renderer's request before anything reads it. */
function parseChatPinRequest(value: unknown): AccountProxyChatPinRequest {
  if (!isRecord(value)) throw new Error('Invalid chat.');
  const { projectId, worktreeId, chatId, harness, model } = value;
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  validateId(chatId, 'chatId');
  if (
    projectId.length > 255 ||
    worktreeId.length > 255 ||
    chatId.length > 255 ||
    (harness !== 'claude' && harness !== 'codex') ||
    (model !== undefined &&
      (typeof model !== 'string' || model.length > MAX_MODEL_LENGTH))
  ) {
    throw new Error('Invalid chat.');
  }
  return {
    projectId,
    worktreeId,
    chatId,
    harness,
    ...(typeof model === 'string' ? { model } : {}),
  };
}

function parseSetChatPinRequest(value: unknown): AccountProxySetChatPinRequest {
  const request = parseChatPinRequest(value);
  if (!isRecord(value)) throw new Error('Invalid chat.');
  const { authIndex, direct } = value;
  if (direct !== undefined && typeof direct !== 'boolean')
    throw new Error('Invalid chat.');
  if (direct === true) {
    if (authIndex !== null || request.harness !== 'claude')
      throw new Error('Only a Claude chat can use the Claude login.');
    return { ...request, authIndex: null, direct: true };
  }
  if (authIndex === null) return { ...request, authIndex: null };
  if (typeof authIndex !== 'string' || authIndex.length > MAX_AUTH_INDEX_LENGTH)
    throw new Error('Invalid account proxy account.');
  validateId(authIndex, 'account proxy account');
  return { ...request, authIndex };
}

function chatIds(request: AccountProxyChatPinRequest): ChatIds {
  return {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
}

function chatKey(request: AccountProxyChatPinRequest): string {
  return deps().chatKey(request.projectId, request.worktreeId, request.chatId);
}

/**
 * Whether the pin's own route was confirmed by this read (a limit doesn't
 * matter to that), and whether an operator's prefix has gone unconfirmed for
 * longer than {@link UNCHECKED_GRACE_MS}, after which the pin is refused.
 */
function pinRouteStanding(
  pin: StoredPin,
  route: AccountProxyPinRoute | undefined,
  problem: AccountProxyPinProblem | null,
): { readonly confirmed: boolean; readonly uncheckedTooLong: boolean } {
  const key = accountKey(pin.connectionId, pin.authIndex);
  const confirmed =
    (problem === null || problem.code === 'limited') &&
    route?.kind === 'route' &&
    route.prefix === pin.prefix;
  // Any read that confirms the route counts, the popover's included.
  if (confirmed) verifiedAt.set(key, Date.now());
  const ownPrefix = pin.prefix === provisionedAccountProxyPrefix(pin.authIndex);
  // Confirmations aren't kept across restarts, so the grace also runs from
  // when this process started.
  const lastChecked = Math.max(pin.pinnedAt, verifiedAt.get(key) ?? LOADED_AT);
  return {
    confirmed,
    uncheckedTooLong:
      !confirmed &&
      (problem === null ||
        problem.code === 'unchecked' ||
        problem.code === 'limited') &&
      !ownPrefix &&
      Date.now() - lastChecked > UNCHECKED_GRACE_MS,
  };
}

function uncheckedTooLongProblem(pin: StoredPin): AccountProxyPinProblem {
  return {
    code: 'unchecked',
    message: `Couldn't confirm for over 10 minutes that only ${pin.label || 'the pinned account'} has its route on the proxy, so this chat's requests are paused.`,
    availableAt: null,
  };
}

const NATIVE_SIGN_IN_BLOCKERS: Readonly<
  Record<AccountProxyDirectBlocker, string>
> = {
  'signed-out':
    "Claude isn't logged in on this computer. Log in to Claude to use it for this chat.",
  'organization-gateway':
    "Your organization requires its AI gateway for this chat, so it can't use a Claude login.",
  model: "This model runs only on AI Credits, so it can't use a Claude login.",
};

function publicChoice(choice: StoredChoice): AccountProxyPendingChatRoute {
  return choice.kind === 'pin'
    ? { kind: 'pin', pin: publicPin(choice.pin) }
    : choice;
}

/** The chat's Claude login choice and any choice waiting on its reply. */
async function chatRouteView(
  request: AccountProxyChatPinRequest,
  key: string,
  current: ChatRoutes,
): Promise<Pick<AccountProxyChatPinView, 'direct' | 'pending'>> {
  const waiting = current.pending.get(key);
  const pending =
    waiting?.harness === request.harness ? publicChoice(waiting.choice) : null;
  if (request.harness !== 'claude') return { pending };
  const blocker = await nativeSignInBlocker(request);
  const direct: AccountProxyDirectChoice = {
    chosen: current.direct.has(key),
    blocker,
    message: blocker ? NATIVE_SIGN_IN_BLOCKERS[blocker] : null,
  };
  return { pending, direct };
}

/** Why the chat can't use the Claude login; an unknown answer is none. */
async function nativeSignInBlocker(
  request: AccountProxyChatPinRequest,
): Promise<AccountProxyDirectBlocker | null> {
  try {
    return await deps().nativeSignInBlocker(chatIds(request), request.model);
  } catch {
    return null;
  }
}

// Project just the routing facts. No credential name, prefix, display
// label, key or upstream config object is part of the decision request.
function candidate(
  account: AccountProxyAccount,
  read: RouteCatalog,
): AccountProxyPinCandidate {
  const route = read.routes.get(account.authIndex);
  const models =
    account.source === 'api-key'
      ? read.facts?.configRoutes.get(account.authIndex)?.models
      : null;
  // A single oversized catalog must not prevent choosing another account
  // or clearing a pin. Truncating it could give an incorrect model answer.
  const oversized =
    models && (models.length > 512 || models.some((name) => name.length > 512));
  return {
    authIndex: account.authIndex,
    disabled: account.status === 'disabled',
    routeBlocker:
      !route || oversized
        ? 'unknown'
        : route.kind === 'blocked'
          ? route.blocker
          : null,
    models: models && !oversized ? [...models] : null,
  };
}

/** A chat's pin and the accounts it can be pinned to. */
export async function getAccountProxyChatPinView(
  value: unknown,
): Promise<AccountProxyChatPinView> {
  const request = parseChatPinRequest(value);
  const key = chatKey(request);
  const current = await loadRoutes();
  const stored = current.pins.get(key) ?? null;
  const own = stored?.harness === request.harness ? stored : null;
  const pin = own ? publicPin(own) : null;
  const connection = await deps().connectionRouting(request.harness);
  const choices = (
    candidates: AccountProxyPinCandidate[],
  ): ReturnType<typeof daemonAccountProxy.chatPin> =>
    deps().daemon.chatPin({
      harness: request.harness,
      model: comparableModel(key, request.model),
      connectionId: connection?.id ?? null,
      candidates,
    });
  const unavailable = {
    pin,
    problem: null,
    options: [],
    unavailable: 'The account proxy is off for this chat.',
  };
  if (!connection) {
    await choices([]);
    // With the proxy off, every chat uses its usual billing; a choice made
    // while it was on waits for it to come back.
    return unavailable;
  }
  // The Claude login can be chosen even while the proxy can't be read.
  const route = await chatRouteView(request, key, current);
  let read: RouteCatalog;
  try {
    read = await readRouteCatalog(connection.id);
  } catch (error) {
    if (!(await choices([])).enabled) return unavailable;
    // The chat keeps its Automatic choice and its pinned card, so a pin can
    // always be changed, even while the proxy can't be read.
    const snap = deps().pinSnapshot();
    const known = snap?.connectionId === connection.id && !snap.failed;
    let problem: AccountProxyPinProblem | null = null;
    if (own) {
      problem = pinProblem(
        own,
        connection.id,
        known ? snap.accounts : null,
        undefined,
      );
      if (pinRouteStanding(own, undefined, problem).uncheckedTooLong)
        problem = uncheckedTooLongProblem(own);
    }
    return {
      pin,
      problem,
      options: [],
      unavailable:
        error instanceof Error
          ? error.message
          : "Couldn't read the account proxy's accounts.",
      ...route,
    };
  }
  const accounts = accountProxyAccountsForHarness(
    read.accounts,
    request.harness,
  );
  let problem: AccountProxyPinProblem | null = null;
  if (own) {
    const route = read.routes.get(own.authIndex);
    problem = pinProblem(own, read.connectionId, read.accounts, route);
    if (pinRouteStanding(own, route, problem).uncheckedTooLong)
      problem = uncheckedTooLongProblem(own);
  }
  const result = await choices(
    accounts.map((account) => candidate(account, read)),
  );
  if (!result.enabled) return unavailable;
  return {
    pin,
    problem,
    options: result.options.map((option) => ({
      ...option,
      message: option.blocker
        ? accountProxyPinBlockerMessage(option.blocker)
        : null,
    })),
    unavailable: null,
    ...route,
  };
}

/** Waits until the proxy publishes `<prefix>/` routes for a credential. */
async function verifyProvisionedPrefix(
  connectionId: string,
  account: AccountProxyAccount,
  prefix: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < PROVISION_VERIFY_ATTEMPTS; attempt += 1) {
    const detected = await credentialPrefix(connectionId, account, false, true);
    if (detected.kind === 'prefix') return detected.prefix === prefix;
    await delay(PROVISION_VERIFY_DELAY_MS);
  }
  return false;
}

/** Each chat's changes, one at a time and in the order they were asked. */
const chatPinChanges = new Map<string, Promise<unknown>>();

/**
 * Pins an account to a chat, or returns the chat to Automatic. Only an
 * account the catalog offers can be pinned; a sign-in without a prefix is
 * given one first, and the pin is kept only once the proxy publishes it.
 */
export function setAccountProxyChatPin(
  value: unknown,
): Promise<AccountProxyChatPinView> {
  const request = parseSetChatPinRequest(value);
  const key = chatKey(request);
  const previous = chatPinChanges.get(key) ?? Promise.resolve();
  const change = previous
    .catch(() => undefined)
    .then(() => changeChatPin(key, request));
  chatPinChanges.set(key, change);
  void change
    .finally(() => {
      if (chatPinChanges.get(key) === change) chatPinChanges.delete(key);
    })
    .catch(() => undefined);
  return change;
}

async function changeChatPin(
  key: string,
  request: AccountProxySetChatPinRequest,
): Promise<AccountProxyChatPinView> {
  const choice = await resolveChoice(key, request);
  await saveChoice(key, request, choice);
  return getAccountProxyChatPinView(request);
}

/**
 * What the request chooses, checked now: the Claude login only when this
 * computer can use it for the chat, and only an account the catalog offers.
 * A sign-in account without a prefix is given one first, and the pin is kept
 * only once the proxy publishes it.
 */
async function resolveChoice(
  key: string,
  request: AccountProxySetChatPinRequest,
): Promise<StoredChoice> {
  if (request.direct === true) {
    if (!(await deps().connectionRouting(request.harness)))
      throw new Error('The account proxy is off for this chat.');
    let blocker: AccountProxyDirectBlocker | null;
    try {
      blocker = await deps().nativeSignInBlocker(
        chatIds(request),
        request.model,
      );
    } catch {
      throw new Error(
        "Couldn't check whether this chat can use the Claude login. Try again.",
      );
    }
    const current = await loadRoutes();
    const result = await deps().daemon.setChatPin({
      harness: request.harness,
      choice: {
        kind: 'direct',
        blocked: blocker !== null,
        atCapacity: !current.direct.has(key) && current.direct.size >= MAX_PINS,
      },
    });
    if (blocker) throw new Error(NATIVE_SIGN_IN_BLOCKERS[blocker]);
    if (result.kind === 'refuse' && result.reason === 'capacity')
      throw new Error(
        `This computer already keeps ${String(MAX_PINS)} chats on their Claude login, the most it can. Choose Automatic for other chats on their Claude login first.`,
      );
    if (result.kind !== 'direct')
      throw new Error('The account proxy is off for this chat.');
    return result;
  }
  if (request.authIndex === null) {
    const result = await deps().daemon.setChatPin({
      harness: request.harness,
      choice: { kind: 'automatic' },
    });
    if (result.kind !== 'automatic') throw new Error('Invalid chat.');
    return result;
  }
  const connection = await deps().connectionRouting(request.harness);
  if (!connection) throw new Error('The account proxy is off for this chat.');
  const read = await readRouteCatalog(connection.id, { fresh: true });
  const accounts = accountProxyAccountsForHarness(
    read.accounts,
    request.harness,
  );
  const account = accounts.find(
    (candidate) => candidate.authIndex === request.authIndex,
  );
  if (!account) throw new Error('That account is no longer on the proxy.');
  const decision = await deps().daemon.setChatPin({
    harness: request.harness,
    model: comparableModel(key, request.model),
    choice: {
      kind: 'pin',
      connectionId: connection.id,
      candidate: candidate(account, read),
    },
  });
  if (decision.kind === 'refuse') {
    if (
      decision.reason === 'off' ||
      decision.reason === 'direct-blocked' ||
      decision.reason === 'capacity'
    )
      throw new Error('The account proxy is off for this chat.');
    throw new Error(accountProxyPinBlockerMessage(decision.reason));
  }
  if (
    decision.kind !== 'pin' ||
    decision.authIndex !== account.authIndex ||
    (await deps().connectionRouting(request.harness))?.id !== connection.id
  )
    throw new Error('That account is no longer on the proxy.');
  const route = read.routes.get(account.authIndex);
  if (!route || route.kind === 'blocked')
    throw new Error("Couldn't find a route to this account alone.");
  if (route.kind === 'provision') {
    await deps().setCredentialPrefix(
      connection.id,
      account.authIndex,
      route.prefix,
    );
    if (!(await verifyProvisionedPrefix(connection.id, account, route.prefix)))
      throw new Error("The proxy didn't publish a route to this account.");
    // Other chats see the new route on their next check, and a read that
    // started before it isn't kept.
    catalog = null;
    catalogGeneration += 1;
  }
  deps().log('[account-proxy] chat pin checked', {
    harness: request.harness,
    authIndex: account.authIndex,
    source: account.source,
    provisioned: route.kind === 'provision',
  });
  return {
    kind: 'pin',
    pin: {
      harness: request.harness,
      connectionId: connection.id,
      authIndex: account.authIndex,
      provider: account.provider,
      source: account.source,
      label: account.label,
      pinnedAt: Date.now(),
      prefix: route.prefix,
    },
  };
}

/** Whether `harness`'s `choice` is what the chat uses now. */
function inEffect(
  current: ChatRoutes,
  key: string,
  choice: StoredChoice,
  harness: AccountProxyHarness,
): boolean {
  const pin = current.pins.get(key);
  const direct = harness === 'claude' && current.direct.has(key);
  if (choice.kind === 'direct') return direct;
  if (choice.kind === 'automatic') return !direct && pin === undefined;
  return (
    pin !== undefined &&
    pin.connectionId === choice.pin.connectionId &&
    pin.authIndex === choice.pin.authIndex &&
    pin.prefix === choice.pin.prefix
  );
}

/**
 * Applies the choice, or, while the chat's reply runs, keeps it until the
 * reply ends: the reply's remaining requests stay on the route it started
 * on. Choosing what the chat uses now drops a waiting choice.
 */
async function saveChoice(
  key: string,
  request: AccountProxySetChatPinRequest,
  choice: StoredChoice,
): Promise<void> {
  const chat = chatIds(request);
  // Decided as the save runs, after any save ahead of it, so a reply that
  // started meanwhile keeps its route.
  let waits = false;
  await saveRoutes((current) => {
    waits = deps().turnActive(chat);
    if (!waits) return withChoice(current, key, choice, request.harness);
    if (inEffect(current, key, choice, request.harness))
      return { ...current, pending: without(current.pending, key) };
    return {
      ...current,
      pending: withEntry(
        current.pending,
        key,
        { harness: request.harness, chat, choice, requestedAt: Date.now() },
        'pending',
      ),
    };
  });
  deps().log(
    waits
      ? '[account-proxy] chat choice waits for its reply'
      : '[account-proxy] chat choice applied',
    { harness: request.harness, choice: choice.kind },
  );
  // The reply may have ended while this saved.
  if (waits) applyEndedReplyChoices();
}

/**
 * Whether a chat's session uses the device's own Claude login instead of
 * the proxy (CAN-10320), or, for a run of its own, its parent chat's.
 */
export async function usesNativeClaudeSignIn(
  sessionKey: string,
  harness: AccountProxyHarness,
  parentSessionKey?: string,
): Promise<boolean> {
  if (harness !== 'claude') return false;
  const current = await loadRoutes();
  return (
    current.direct.has(sessionKey) ||
    (parentSessionKey !== undefined && current.direct.has(parentSessionKey))
  );
}

/** Loads the chats' choices, so main's synchronous copy is current. */
export async function loadAccountProxyChatRoutes(): Promise<void> {
  await loadRoutes();
}

// ---------------------------------------------------------------------------
// Requests

/** How one request of a session goes to the proxy. */
export type AccountProxyPinnedRequest =
  | { readonly kind: 'automatic' }
  | {
      readonly kind: 'pinned';
      readonly pin: AccountProxyChatPin;
      readonly prefix: string;
    }
  | { readonly kind: 'refused'; readonly message: string };

const CHOOSE_AGAIN =
  'This chat stays pinned and nothing was sent to another account. Choose another account or Automatic from the usage indicator below the message box.';

/**
 * Where a session's next request goes, checked against the latest account
 * list: Automatic, the pinned account's route, or a refusal saying why the
 * pinned account can't take it. A route the proxy no longer has is refused;
 * one that can't be checked right now keeps the pin's route, which only that
 * account serves.
 */
export async function resolveAccountProxyPinnedRequest(options: {
  readonly sessionKey: string;
  readonly parentSessionKey?: string;
  readonly harness: AccountProxyHarness;
  readonly connectionId: string;
}): Promise<AccountProxyPinnedRequest> {
  let current: ReadonlyMap<string, StoredPin>;
  try {
    current = await loadPins();
  } catch (error) {
    // Whether this chat is pinned is unknown, so nothing is sent.
    deps().log('[account-proxy] chat pins unreadable', {
      code: errnoCode(error) ?? 'unknown',
    });
    return {
      kind: 'refused',
      message:
        "Couldn't read the app's file of chat account pins, so nothing was sent. Try again; if it keeps failing, restart the app.",
    };
  }
  const pin = pinFor(current, options.sessionKey, options.parentSessionKey);
  if (!pin || pin.harness !== options.harness) return { kind: 'automatic' };
  let read: RouteCatalog | null = null;
  try {
    read = await readRouteCatalog(options.connectionId);
  } catch {
    read = null;
  }
  const snap = deps().pinSnapshot();
  const accounts =
    read?.accounts ??
    (snap?.connectionId === options.connectionId && !snap.failed
      ? snap.accounts
      : null);
  const problem = pinProblem(
    pin,
    options.connectionId,
    accounts,
    read?.routes.get(pin.authIndex),
  );
  if (
    pinRouteStanding(pin, read?.routes.get(pin.authIndex), problem)
      .uncheckedTooLong
  ) {
    deps().log('[account-proxy] pinned request refused', {
      harness: options.harness,
      authIndex: pin.authIndex,
      reason: 'unchecked-too-long',
    });
    return {
      kind: 'refused',
      message: `${uncheckedTooLongProblem(pin).message} ${CHOOSE_AGAIN}`,
    };
  }
  // A limit is the proxy's to answer, and an unchecked pin keeps its route,
  // which only its account serves.
  if (problem && problem.code !== 'limited' && problem.code !== 'unchecked') {
    deps().log('[account-proxy] pinned request refused', {
      harness: options.harness,
      authIndex: pin.authIndex,
      reason: problem.code,
    });
    return { kind: 'refused', message: `${problem.message} ${CHOOSE_AGAIN}` };
  }
  return { kind: 'pinned', pin: publicPin(pin), prefix: pin.prefix };
}

/**
 * A chat pinned to a proxy account never moves to its usual billing because
 * the proxy can't take it now: its work fails with the reason instead.
 * Turning the proxy off for the harness, or an organization that requires
 * its own gateway, still applies; the pin waits until the proxy routes the
 * chat again. Called only while the proxy routes the harness.
 */
export async function refuseUnservedPin(
  options: {
    readonly harness: AccountProxyHarness;
    readonly sessionId: string;
    readonly parentSessionId?: string;
  },
  targetConnectionId: string | null,
  gatewayUnrestricted: () => Promise<boolean>,
): Promise<void> {
  const pin = await hasAccountProxyChatPin(
    options.sessionId,
    options.harness,
    options.parentSessionId,
  );
  if (!pin || targetConnectionId === pin.connectionId) return;
  if (!(await gatewayUnrestricted())) return;
  throw new Error(
    targetConnectionId
      ? `This chat is pinned to ${pin.label} on another account proxy. Nothing was sent to another account. Choose an account or Automatic from the usage indicator below the message box.`
      : `This chat is pinned to ${pin.label}, but the account proxy can't take its work now. Nothing was sent to another account or billing route. Check the proxy, or choose Automatic from the usage indicator below the message box.`,
  );
}

/** Whether a chat's session is pinned for `harness`, for route checks. */
export async function hasAccountProxyChatPin(
  sessionKey: string,
  harness: AccountProxyHarness,
  parentSessionKey?: string,
): Promise<AccountProxyChatPin | null> {
  const pin = pinFor(await loadPins(), sessionKey, parentSessionKey);
  return pin && pin.harness === harness ? publicPin(pin) : null;
}

/**
 * The account a chat is pinned to on `connectionId` for `provider`, for
 * resume decisions; null in Automatic.
 */
export async function accountProxyChatPinnedAuthIndex(chat: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly provider: string;
  readonly accountProxyConnectionId?: string;
}): Promise<string | null> {
  let current: ReadonlyMap<string, StoredPin>;
  try {
    current = await loadPins();
  } catch {
    return null;
  }
  const pin = current.get(
    deps().chatKey(chat.projectId, chat.worktreeId, chat.chatId),
  );
  return pin &&
    pin.harness === chat.provider &&
    pin.connectionId === chat.accountProxyConnectionId
    ? pin.authIndex
    : null;
}

function samePin(
  a: AccountProxyChatPin | null,
  b: AccountProxyChatPin,
): boolean {
  return (
    a !== null &&
    a.connectionId === b.connectionId &&
    a.authIndex === b.authIndex &&
    a.pinnedAt === b.pinnedAt
  );
}

/**
 * A pinned request's wait after its account answered 429: until that
 * account can serve again, or until the chat's pin changes, whichever is
 * first. The broker then asks for the request's route again, so a pin moved
 * meanwhile takes effect and a pin cleared meanwhile returns it to
 * Automatic. Other accounts' capacity never ends the wait.
 */
export async function waitForPinnedAccountCapacity(
  options: {
    readonly sessionKey: string;
    readonly parentSessionKey?: string;
    readonly harness: AccountProxyHarness;
    readonly pin: AccountProxyChatPin;
  },
  signal: AbortSignal,
): Promise<void> {
  const key = accountKey(options.pin.connectionId, options.pin.authIndex);
  // Kept across waits: the broker sends again after each one, and an API
  // key's cooldown isn't in the account list, so a key that stays limited
  // would otherwise be retried every few seconds.
  const limit = limitedAccounts.get(key) ?? { since: Date.now(), checks: 0 };
  limitedAccounts.set(key, limit);
  const detectedAt = limit.since;
  for (;;) {
    // Each check follows a pause that doubles, up to a minute.
    await delay(
      Math.min(
        QUOTA_POLL_MS * 2 ** Math.min(limit.checks, 4),
        QUOTA_POLL_MAX_MS,
      ),
      undefined,
      { signal },
    );
    limit.checks += 1;
    const current = pinFor(
      await loadPins(),
      options.sessionKey,
      options.parentSessionKey,
    );
    if (!samePin(current, options.pin)) return;
    // Chats waiting together share one read.
    const status = await deps().readStatus({
      refresh: true,
      maxAgeMs: QUOTA_POLL_MS,
    });
    signal.throwIfAborted();
    if (status.connection?.id !== options.pin.connectionId) return;
    const account = status.accounts.find(
      (candidate) => candidate.authIndex === options.pin.authIndex,
    );
    // Gone or changed: the next route check refuses it with the reason.
    if (!account || account.status === 'disabled') return;
    if (
      deps().canResume(
        {
          provider: options.harness,
          accountProxyConnectionId: options.pin.connectionId,
          detectedAt,
        },
        status,
        Date.now(),
        options.pin.authIndex,
      )
    )
      return;
  }
}

export function resetAccountProxyChatPinsForTests(): void {
  routes = null;
  loading = null;
  revision = null;
  catalog = null;
  routesRead = false;
  catalogGeneration = 0;
  appliedPending.clear();
  chatPinChanges.clear();
  catalogRead = null;
  credentialModels.clear();
  requestModels.clear();
  limitedAccounts.clear();
  verifiedAt.clear();
  saves = Promise.resolve();
}

// ---------------------------------------------------------------------------
// Broker requests

/** A refused pinned request, in the harness's own error shape. */
function pinRefusal(
  harness: AccountProxyHarness,
  message: string,
): GatewayPreparedRequest {
  return {
    kind: 'respond',
    status: 400,
    body: JSON.stringify(
      harness === 'claude'
        ? { type: 'error', error: { type: 'invalid_request_error', message } }
        : {
            error: {
              type: 'invalid_request_error',
              code: 'account_pin_unavailable',
              message,
            },
          },
    ),
  };
}

/** Request bodies name the model first; a turn's body can be megabytes. */
const MODEL_SCAN_BYTES = 4096;

/**
 * The model a request body names, read from its start without parsing it all.
 * Only for recording which model a chat uses; never to route a request.
 */
function scanRequestModel(body: Buffer): string | undefined {
  const head = body.subarray(0, MODEL_SCAN_BYTES).toString('utf8');
  const match = /"model"\s*:\s*"([^"\\]{1,200})"/.exec(head);
  return match?.[1];
}

const MODEL_FIRST = Buffer.from('{"model":"');

/**
 * The body with its top-level `model` renamed. Harness bodies start with
 * it, so the usual case splices those bytes without parsing a body that can
 * be megabytes; anything else is parsed. Undefined when the body names no
 * model.
 */
function withPinnedModel(
  body: Buffer,
  prefix: string,
): { readonly body: Buffer; readonly model: string } | undefined {
  if (body.subarray(0, MODEL_FIRST.length).equals(MODEL_FIRST)) {
    const end = body.indexOf(0x22, MODEL_FIRST.length);
    const model =
      end > MODEL_FIRST.length
        ? body.subarray(MODEL_FIRST.length, end).toString('utf8')
        : '';
    // An escape inside the name, or no closing quote: take the slow path.
    if (model && !model.includes('\\')) {
      return {
        model,
        body: Buffer.concat([
          MODEL_FIRST,
          // Escaped as a JSON string's contents, whatever the prefix holds.
          Buffer.from(
            JSON.stringify(pinnedModelName(prefix, model)).slice(1, -1),
            'utf8',
          ),
          body.subarray(end),
        ]),
      };
    }
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(payload) || typeof payload.model !== 'string' || !payload.model)
    return undefined;
  const model = payload.model;
  payload.model = pinnedModelName(prefix, model);
  return { model, body: Buffer.from(JSON.stringify(payload), 'utf8') };
}

/**
 * How one of a session's requests goes to the proxy: unchanged in
 * Automatic; for a pinned chat, with its model renamed to the pinned
 * account's own route, so the proxy can't serve it from another account on
 * any attempt or retry; or refused here when the pinned account can't take it.
 */
export async function prepareChatPinRequest(
  options: {
    readonly harness: AccountProxyHarness;
    readonly sessionId: string;
    readonly parentSessionId?: string;
    /** Agent steps persist their quota pause instead of waiting. */
    readonly checkpointQuota?: boolean;
  },
  connectionId: string,
  request: { readonly path: string; readonly body: Buffer },
  /** The harness's turn path, as opposed to a token count's. */
  turnPath: string,
): Promise<GatewayPreparedRequest> {
  const { body } = request;
  const turn = request.path === turnPath;
  const decision = await resolveAccountProxyPinnedRequest({
    sessionKey: options.sessionId,
    ...(options.parentSessionId
      ? { parentSessionKey: options.parentSessionId }
      : {}),
    harness: options.harness,
    connectionId,
  });
  if (decision.kind === 'automatic') {
    if (turn) {
      const model = scanRequestModel(body);
      if (model) recordAccountProxyRequestModel(options.sessionId, model);
    }
    return { kind: 'forward', body };
  }
  if (decision.kind === 'refused')
    return pinRefusal(options.harness, decision.message);
  const rewritten = withPinnedModel(body, decision.prefix);
  if (!rewritten)
    return pinRefusal(
      options.harness,
      `This chat is pinned to ${decision.pin.label}, and this request names no model to send there. Nothing was sent.`,
    );
  if (turn) recordAccountProxyRequestModel(options.sessionId, rewritten.model);
  if (turn)
    deps().log('[account-proxy] pinned request', {
      harness: options.harness,
      authIndex: decision.pin.authIndex,
    });
  const pin = decision.pin;
  return {
    kind: 'forward',
    body: rewritten.body,
    // Agent steps persist their quota pause; others wait for this account.
    ...(options.checkpointQuota
      ? {}
      : {
          waitForQuotaRecovery: (signal: AbortSignal): Promise<void> =>
            waitForPinnedAccountCapacity(
              {
                sessionKey: options.sessionId,
                ...(options.parentSessionId
                  ? { parentSessionKey: options.parentSessionId }
                  : {}),
                harness: options.harness,
                pin,
              },
              signal,
            ),
        }),
  };
}
