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
  linkedWorkspaces(userId: number): Promise<readonly string[]>;
  token(organizationId: string): Promise<LinearAppToken | null>;
  readonly fetch: LinearFetch;
  readonly creates: LinearLabelCreateCap;
}

export interface LinearLabelCreateCap {
  canCreate(userId: number, organizationId: string): boolean;
  recordCreate(userId: number, organizationId: string): void;
}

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

const OUTCOME_ORDER = ['unreachable', 'refused', 'capped', 'ok'] as const;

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

export const LINEAR_LABEL_CALLS_PER_WINDOW = 30;
export const LINEAR_LABEL_WINDOW_MS = 60_000;
export const LINEAR_LABEL_CREATES_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60_000;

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
