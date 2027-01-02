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
    readonly maxAgeMs?: number;
  }) => Promise<AccountProxyStatus>;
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
  readonly turnActive: (chat: ChatIds) => boolean;
  readonly publishNativeSignInChats: (keys: ReadonlySet<string>) => void;
  readonly nativeSignInBlocker: (
    chat: ChatIds,
    model: string | undefined,
  ) => Promise<AccountProxyDirectBlocker | null>;
}

interface ChatIds {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

let io: ChatPinsIo | null = null;

export { parseAccountProxyRouteFacts } from './pin-route-facts';

export function setChatPinsIo(next: ChatPinsIo): void {
  io = next;
}

function deps(): ChatPinsIo {
  if (!io) throw new Error('Chat pins are not set up.');
  return io;
}

interface StoredPin extends AccountProxyChatPin {
  readonly harness: AccountProxyHarness;
  readonly prefix: string;
}

interface StoredNativeSignIn {
  readonly harness: 'claude';
  readonly chosenAt: number;
}

type StoredChoice =
  | { readonly kind: 'automatic' }
  | { readonly kind: 'direct' }
  | { readonly kind: 'pin'; readonly pin: StoredPin };

interface StoredPending {
  readonly harness: AccountProxyHarness;
  readonly chat: ChatIds;
  readonly choice: StoredChoice;
  readonly requestedAt: number;
}

interface ChatRoutes {
  readonly pins: ReadonlyMap<string, StoredPin>;
  readonly direct: ReadonlyMap<string, StoredNativeSignIn>;
  readonly pending: ReadonlyMap<string, StoredPending>;
}

const MAX_PINS = 5000;
const ROUTES_MAX_AGE_MS = 60_000;
const PARTIAL_ROUTES_MAX_AGE_MS = 10_000;
const CREDENTIAL_MODELS_MAX_AGE_MS = 60_000;
const PROVISION_VERIFY_ATTEMPTS = 10;
const PROVISION_VERIFY_DELAY_MS = 300;
const QUOTA_POLL_MS = 5000;
const QUOTA_POLL_MAX_MS = 60_000;
const LOADED_AT = Date.now();
const QUOTA_MESSAGE = /quota|usage.limit|rate.limit|429|model_cooldown/i;
const UNCHECKED_GRACE_MS = 10 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let revision: string | null = null;
let routes: ChatRoutes | null = null;
let loading: Promise<ChatRoutes> | null = null;
const appliedPending = new Map<string, StoredPending>();
let saves: Promise<unknown> = Promise.resolve();

function errnoCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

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
    for (const [key, pending] of applied) {
      if (appliedPending.get(key) === pending) appliedPending.delete(key);
    }
  } catch (error) {
    routes = null;
    loading = null;
    throw error;
  }
}

function withEntry<T>(
  map: ReadonlyMap<string, T>,
  key: string,
  value: T,
  kind: 'pin' | 'direct' | 'pending',
): Map<string, T> {
  const next = new Map(map);
  next.delete(key);
  next.set(key, value);
  if (kind !== 'pin') return next;
  let evicted = 0;
  while (next.size > MAX_PINS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
    evicted += 1;
  }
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
      const latest = routes ?? current;
      const final = latest === current ? next : change(latest);
      applyRoutes(final);
      if (final !== next) await persist(final);
    });
  saves = save;
  return save;
}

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
  if (next !== routes) applyRoutes(next);
  if (next === current) return next;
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

async function readRouteCatalog(
  connectionId: string,
  options: { readonly fresh?: boolean } = {},
): Promise<RouteCatalog> {
  if (
    !options.fresh &&
    catalog?.connectionId === connectionId &&
    Date.now() - catalog.at < catalog.maxAgeMs &&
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

const requestModels = new Map<string, string>();
const MAX_REQUEST_MODELS = 500;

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

const FULL_MODEL_NAME = /^(claude|gpt)-/i;

function comparableModel(
  sessionKey: string,
  model: string | undefined,
): string | undefined {
  if (!model) return undefined;
  if (FULL_MODEL_NAME.test(model)) return model;
  const observed = requestModels.get(sessionKey);
  const alias = model.toLowerCase().replace(/\[[^\]]*\]$/, '');
  return observed &&
    FULL_MODEL_NAME.test(observed) &&
    /^[a-z]+$/.test(alias) &&
    observed.toLowerCase().includes(`-${alias}`)
    ? observed
    : undefined;
}

const limitedAccounts = new Map<string, { since: number; checks: number }>();
const verifiedAt = new Map<string, number>();

function accountKey(connectionId: string, authIndex: string): string {
  return `${connectionId}\n${authIndex}`;
}

export function noteAccountProxyResponse(
  connectionId: string,
  status: number,
  traceId: string | null,
): void {
  if (status < 200 || status >= 300) return;
  const trace = parseAccountProxyTraceId(traceId);
  if (trace) limitedAccounts.delete(accountKey(connectionId, trace.authIndex));
}

function sameCredential(pin: StoredPin, account: AccountProxyAccount): boolean {
  return (
    account.provider === pin.provider &&
    account.source === pin.source &&
    (pin.source === 'api-key' || account.label === pin.label)
  );
}

function routeGone(
  pin: StoredPin,
  route: AccountProxyPinRoute | undefined,
): boolean {
  if (route === undefined) return false;
  if (route.kind === 'route') return route.prefix !== pin.prefix;
  if (route.kind === 'provision') return true;
  return route.blocker !== 'unknown' && route.blocker !== 'unverified';
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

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

const MAX_MODEL_LENGTH = 200;
const MAX_AUTH_INDEX_LENGTH = 64;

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
  if (confirmed) verifiedAt.set(key, Date.now());
  const ownPrefix = pin.prefix === provisionedAccountProxyPrefix(pin.authIndex);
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

async function nativeSignInBlocker(
  request: AccountProxyChatPinRequest,
): Promise<AccountProxyDirectBlocker | null> {
  try {
    return await deps().nativeSignInBlocker(chatIds(request), request.model);
  } catch {
    return null;
  }
}

function candidate(
  account: AccountProxyAccount,
  read: RouteCatalog,
): AccountProxyPinCandidate {
  const route = read.routes.get(account.authIndex);
  const models =
    account.source === 'api-key'
      ? read.facts?.configRoutes.get(account.authIndex)?.models
      : null;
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
    return unavailable;
  }
  const route = await chatRouteView(request, key, current);
  let read: RouteCatalog;
  try {
    read = await readRouteCatalog(connection.id);
  } catch (error) {
    if (!(await choices([])).enabled) return unavailable;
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

const chatPinChanges = new Map<string, Promise<unknown>>();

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

async function saveChoice(
  key: string,
  request: AccountProxySetChatPinRequest,
  choice: StoredChoice,
): Promise<void> {
  const chat = chatIds(request);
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
  if (waits) applyEndedReplyChoices();
}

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

export async function hasWaitingChatChoice(
  sessionKey: string,
): Promise<boolean> {
  return (await loadRoutes()).pending.has(sessionKey);
}

export async function chatChoicesSaved(): Promise<void> {
  await saves.catch(() => undefined);
}

export async function loadAccountProxyChatRoutes(): Promise<void> {
  await loadRoutes();
}

export type AccountProxyPinnedRequest =
  | { readonly kind: 'automatic' }
  | {
      readonly kind: 'pinned';
      readonly pin: AccountProxyChatPin;
      readonly prefix: string;
      readonly availableAt: number | null;
    }
  | { readonly kind: 'refused'; readonly message: string };

const CHOOSE_AGAIN =
  'This chat stays pinned and nothing was sent to another account. Choose another account or Automatic from the usage indicator below the message box.';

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
  if (problem && problem.code !== 'limited' && problem.code !== 'unchecked') {
    deps().log('[account-proxy] pinned request refused', {
      harness: options.harness,
      authIndex: pin.authIndex,
      reason: problem.code,
    });
    return { kind: 'refused', message: `${problem.message} ${CHOOSE_AGAIN}` };
  }
  return {
    kind: 'pinned',
    pin: publicPin(pin),
    prefix: pin.prefix,
    availableAt: problem?.availableAt ?? null,
  };
}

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

export async function hasAccountProxyChatPin(
  sessionKey: string,
  harness: AccountProxyHarness,
  parentSessionKey?: string,
): Promise<AccountProxyChatPin | null> {
  const pin = pinFor(await loadPins(), sessionKey, parentSessionKey);
  return pin && pin.harness === harness ? publicPin(pin) : null;
}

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
  const limit = limitedAccounts.get(key) ?? { since: Date.now(), checks: 0 };
  limitedAccounts.set(key, limit);
  const detectedAt = limit.since;
  for (;;) {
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
    const status = await deps().readStatus({
      refresh: true,
      maxAgeMs: QUOTA_POLL_MS,
    });
    signal.throwIfAborted();
    if (status.connection?.id !== options.pin.connectionId) return;
    const account = status.accounts.find(
      (candidate) => candidate.authIndex === options.pin.authIndex,
    );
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

const MODEL_SCAN_BYTES = 4096;

function scanRequestModel(body: Buffer): string | undefined {
  const head = body.subarray(0, MODEL_SCAN_BYTES).toString('utf8');
  const match = /"model"\s*:\s*"([^"\\]{1,200})"/.exec(head);
  return match?.[1];
}

const MODEL_FIRST = Buffer.from('{"model":"');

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
    if (model && !model.includes('\\')) {
      return {
        model,
        body: Buffer.concat([
          MODEL_FIRST,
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

export async function prepareChatPinRequest(
  options: {
    readonly harness: AccountProxyHarness;
    readonly sessionId: string;
    readonly parentSessionId?: string;
    readonly checkpointQuota?: boolean;
  },
  connectionId: string,
  request: { readonly path: string; readonly body: Buffer },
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
