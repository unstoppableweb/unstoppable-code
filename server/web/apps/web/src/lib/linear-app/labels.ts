// ---------------------------------------------------------------------------
// Bot trigger labels in a member's linked Linear workspaces (CAN-10221, S6b).
//
// - `account.linear.labels.read`: the label names Change label offers, read
//   with each workspace's Unstoppable app token. Names only (those a Bot's
//   label can be), deduplicated, sorted, at most 250.
// - `account.linear.labels.ensure`: a Bot's default `bot:<handle>` label,
//   created as a workspace label where no workspace label of that name
//   exists. The name is held to that shape by the protocol schema before it
//   reaches here.
//
// Workspace labels only, for both: the app can see private teams' labels the
// member can't, so their names never reach the member here.
//
// Scope: only workspaces the member has a link to (not unlinked) and the app
// is installed and enabled in, read again on every call; nothing in a
// request names a workspace. The member's own Linear token is never kept
// (S5a), so labels are read and created as the app, not as the member: the
// app's own permissions in the workspace apply, not the member's. So each
// account creates at most `LINEAR_LABEL_CREATES_PER_DAY` labels per
// workspace a day (per process: a cost bound, not a security control).
// Ensure is idempotent: it looks the name up (case-insensitively, team and
// workspace labels), creates only when missing, and settles a refused or
// unknown create by looking again, so two calls at once converge on one
// label. Only a create that happened counts against the cap. Logs carry outcome codes and counts only, never a label or
// workspace name, nor a token.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  LINEAR_LABELS_MAX,
  type AccountLinearLabelEnsureResult,
} from '@canopy/protocol/settings/account-linear-link';
import { isBotTriggerLabel } from '@canopy/protocol/bots/bot-triggers';
import { loggerFor } from '@/lib/logger';
import type { LinearAppToken } from './app-token';
import { postLinearGraphql } from './graphql';
import type { LinearFetch } from './oauth';

const log = loggerFor('linear-app/labels');

const TIMEOUT_MS = 8_000;

const LIST_QUERY =
  'query ($first: Int!) { issueLabels(first: $first, filter: { team: { null: true } }) { nodes { name } } }';
const FIND_QUERY =
  'query ($name: String!) { issueLabels(first: 1, filter: { name: { eqIgnoreCase: $name }, team: { null: true } }) { nodes { id } } }';
const CREATE_MUTATION =
  'mutation ($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success } }';

export interface LinearLabelDeps {
  /**
   * The Linear organization ids the member has an active link to, with the
   * app installed and enabled there.
   */
  linkedWorkspaces(userId: number): Promise<readonly string[]>;
  /** The workspace's app token; null when it has no enabled install. */
  token(organizationId: string): Promise<LinearAppToken | null>;
  readonly fetch: LinearFetch;
  /** The per-account, per-workspace create cap. */
  readonly creates: LinearLabelCreateCap;
}

export interface LinearLabelCreateCap {
  /** Whether the account may create one more label in the workspace now. */
  canCreate(userId: number, organizationId: string): boolean;
  /** Counts one label the account created there. */
  recordCreate(userId: number, organizationId: string): void;
}

/** The member's workspaces; a database failure reads as unreachable. */
async function workspacesOf(
  deps: LinearLabelDeps,
  userId: number,
): Promise<readonly string[] | null> {
  try {
    return await deps.linkedWorkspaces(userId);
  } catch (error) {
    log.warn('linear.labels.workspaces_unavailable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

/**
 * The workspace's app token. A refresh, key or database failure reads as
 * Linear not answering: `undefined`. Null when the app isn't installed.
 */
async function tokenFor(
  deps: LinearLabelDeps,
  organizationId: string,
): Promise<LinearAppToken | null | undefined> {
  try {
    return await deps.token(organizationId);
  } catch (error) {
    log.warn('linear.labels.token_unavailable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return undefined;
  }
}

function nodes(data: unknown): readonly unknown[] {
  const labels: unknown =
    typeof data === 'object' && data !== null
      ? Reflect.get(data, 'issueLabels')
      : null;
  const list: unknown =
    typeof labels === 'object' && labels !== null
      ? Reflect.get(labels, 'nodes')
      : null;
  return Array.isArray(list) ? list : [];
}

function nameOf(node: unknown): string | null {
  const name: unknown =
    typeof node === 'object' && node !== null
      ? Reflect.get(node, 'name')
      : null;
  return isBotTriggerLabel(name) ? name : null;
}

/** `account.linear.labels.read`. A workspace Linear can't read adds none. */
export async function listLinearTriggerLabels(
  userId: number,
  deps: LinearLabelDeps,
): Promise<{ readonly labels: string[] }> {
  const names = new Set<string>();
  for (const organizationId of (await workspacesOf(deps, userId)) ?? []) {
    const token = await tokenFor(deps, organizationId);
    if (token === null || token === undefined) continue;
    const result = await postLinearGraphql(
      deps.fetch,
      token.accessToken,
      { query: LIST_QUERY, variables: { first: LINEAR_LABELS_MAX } },
      TIMEOUT_MS,
    );
    if (result.kind !== 'data') {
      log.warn('linear.labels.read_failed', { outcome: result.kind });
      continue;
    }
    for (const node of nodes(result.data)) {
      const name = nameOf(node);
      if (name !== null) names.add(name);
    }
  }
  return {
    labels: [...names]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, LINEAR_LABELS_MAX),
  };
}

type Found = 'found' | 'missing' | 'unreachable';

async function find(
  deps: LinearLabelDeps,
  accessToken: string,
  name: string,
): Promise<Found> {
  const result = await postLinearGraphql(
    deps.fetch,
    accessToken,
    { query: FIND_QUERY, variables: { name } },
    TIMEOUT_MS,
  );
  if (result.kind !== 'data') return 'unreachable';
  return nodes(result.data).length > 0 ? 'found' : 'missing';
}

type EnsureOutcome = 'ok' | 'refused' | 'unreachable' | 'capped';

/** One workspace: look up, create when missing, look again when unsure. */
async function ensureOne(
  deps: LinearLabelDeps,
  target: {
    readonly userId: number;
    readonly organizationId: string;
    readonly accessToken: string;
  },
  name: string,
): Promise<EnsureOutcome> {
  const before = await find(deps, target.accessToken, name);
  if (before === 'found') return 'ok';
  if (before === 'unreachable') return 'unreachable';
  if (!deps.creates.canCreate(target.userId, target.organizationId))
    return 'capped';
  const created = await postLinearGraphql(
    deps.fetch,
    target.accessToken,
    { query: CREATE_MUTATION, variables: { input: { name } } },
    TIMEOUT_MS,
  );
  if (created.kind === 'data' && createSucceeded(created.data)) {
    deps.creates.recordCreate(target.userId, target.organizationId);
    return 'ok';
  }
  // A refused create is usually another call's label of the same name, and
  // an unknown one may have applied: the label being there now decides.
  const after = await find(deps, target.accessToken, name);
  if (after === 'found') {
    if (created.kind === 'unreachable')
      deps.creates.recordCreate(target.userId, target.organizationId);
    return 'ok';
  }
  return after === 'missing' && created.kind !== 'unreachable'
    ? 'refused'
    : 'unreachable';
}

function createSucceeded(data: unknown): boolean {
  const create: unknown =
    typeof data === 'object' && data !== null
      ? Reflect.get(data, 'issueLabelCreate')
      : null;
  return (
    typeof create === 'object' &&
    create !== null &&
    Reflect.get(create, 'success') === true
  );
}

/** The answer for several workspaces: the first problem, by weight. */
const OUTCOME_ORDER = ['unreachable', 'refused', 'capped', 'ok'] as const;

/** `account.linear.labels.ensure`, for a name the schema already held. */
export async function ensureLinearTriggerLabel(
  userId: number,
  name: string,
  deps: LinearLabelDeps,
): Promise<AccountLinearLabelEnsureResult> {
  const workspaces = await workspacesOf(deps, userId);
  if (workspaces === null) return { ok: false, reason: 'unreachable' };
  const outcomes: EnsureOutcome[] = [];
  for (const organizationId of workspaces) {
    const token = await tokenFor(deps, organizationId);
    if (token === null) continue;
    outcomes.push(
      token === undefined
        ? 'unreachable'
        : await ensureOne(
            deps,
            { userId, organizationId, accessToken: token.accessToken },
            name,
          ),
    );
  }
  log.info('linear.labels.ensured', {
    workspaces: String(outcomes.length),
    failed: String(outcomes.filter((one) => one !== 'ok').length),
  });
  if (outcomes.length === 0) return { ok: false, reason: 'not_connected' };
  const worst =
    OUTCOME_ORDER.find((outcome) => outcomes.includes(outcome)) ?? 'ok';
  if (worst === 'ok') return { ok: true };
  return {
    ok: false,
    reason: worst === 'capped' ? 'too_many_requests' : worst,
  };
}

/** The most label calls one account makes per window. */
export const LINEAR_LABEL_CALLS_PER_WINDOW = 30;
export const LINEAR_LABEL_WINDOW_MS = 60_000;
/** The most labels one account creates in one workspace a day. */
export const LINEAR_LABEL_CREATES_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60_000;

/** Times within `windowMs` of `at`, dropping the key when none are. */
function recentTimes(
  times: Map<string, number[]>,
  key: string,
  at: number,
  windowMs: number,
): number[] {
  const recent = (times.get(key) ?? []).filter((time) => at - time < windowMs);
  if (recent.length === 0) times.delete(key);
  else times.set(key, recent);
  return recent;
}

/**
 * The per-account, per-workspace create cap, in this process only. Only a
 * label created counts: a lookup that finds one, or a create that didn't
 * happen, never does.
 */
export function createLinearLabelCreateCap(
  now: () => number = Date.now,
): LinearLabelCreateCap {
  const creates = new Map<string, number[]>();
  const keyOf = (userId: number, organizationId: string): string =>
    `${userId}/${organizationId}`;
  return {
    canCreate: (userId, organizationId) =>
      recentTimes(creates, keyOf(userId, organizationId), now(), DAY_MS)
        .length < LINEAR_LABEL_CREATES_PER_DAY,
    recordCreate: (userId, organizationId) => {
      const key = keyOf(userId, organizationId);
      const at = now();
      creates.set(key, [...recentTimes(creates, key, at, DAY_MS), at]);
    },
  };
}

/**
 * A per-account backstop on label calls, in this process only: it bounds
 * what one account spends of the app's Linear rate limit.
 */
export function createLinearLabelRateLimit(
  now: () => number = Date.now,
): (userId: number) => boolean {
  const calls = new Map<string, number[]>();
  return (userId) => {
    const key = String(userId);
    const at = now();
    const recent = recentTimes(calls, key, at, LINEAR_LABEL_WINDOW_MS);
    if (recent.length >= LINEAR_LABEL_CALLS_PER_WINDOW) return false;
    calls.set(key, [...recent, at]);
    return true;
  };
}
