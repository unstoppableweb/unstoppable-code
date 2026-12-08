/**
 * Golden: personal workflow webhooks, hosted side.
 *
 * Drives the real admission, settings, dispatcher, projection, callback and
 * retention code over an in-memory store (the `WorkflowWebhookStore` port,
 * with a per-binding lock like the Prisma store's advisory lock), a fake
 * computer that keys executions by run ID as the computer's core does, real
 * envelope encryption and a controllable clock.
 *
 * Pins:
 * - enable → start → polling and a signed callback return the same selected
 *   results; events are monotonic and a terminal run never regresses;
 * - idempotency: same request replays one run, a different one conflicts;
 * - token purpose, binding, revocation, flag, deployment, computer, binding
 *   state and input errors start nothing;
 * - one run per binding across tokens; FIFO, busy rejection, queue capacity,
 *   offline refusal or waiting, and queue expiry; bindings independent;
 * - a lost acknowledgement or a dead worker never starts a second run: the
 *   run reconciles, holding the slot, and the same start is replayed;
 * - approval and input pauses hold the slot; output publication failures
 *   keep the workflow's own outcome;
 * - callbacks retry without touching the run, stop with a revoked token, and
 *   private destinations are refused;
 * - retention keeps idempotency tombstones after results expire;
 * - publication is keyed: a retry completes the same binding (fixed values
 *   from its pending envelope), a refresh fails superseded queued requests,
 *   disable fails queued ones, and read answers `available: false` when off.
 *
 * What it does not prove: the Prisma SQL and Postgres locking (advisory
 * locks, the partial unique slot index), a real relay session or network.
 */

import { createHmac } from 'node:crypto';
import { workflowWebhookManifest } from '@canopy/pipeline-interop/workflow-webhook';
import type {
  WorkflowWebhookBindingConfig,
  WorkflowWebhookComputerStatus,
  WorkflowWebhookInputValue,
  WorkflowWebhookPublishRequest,
  WorkflowWebhookStartRequest,
  WorkflowWebhookStartResult,
} from '@canopy/protocol/workflow-webhooks';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/external-agents/computers', () => ({
  listHostedComputers: async () => ({ computers: [] }),
}));
jest.mock('@/lib/mcp-server/remotes/direct/admission-user', () => ({
  loadHostedAdmissionUser: async () => null,
}));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({
  getHostedRemoteRuntime: () => ({}),
}));
jest.mock('@/lib/feature-flags/webhook-orchestrator-requests', () => ({
  isWebhookOrchestratorRequestsEnabledFor: async () => true,
}));
jest.mock('@/lib/feature-flags/webhook-workflows', () => ({
  isWebhookWorkflowsEnabledFor: async () => true,
}));

// Loaded after the mocks.
import {
  createWorkflowWebhookToken,
  disableWorkflowWebhook,
  publishWorkflowWebhook,
  readAccountWorkflowWebhooks,
  type WorkflowWebhookSettingsDeps,
} from '../bindings';
import {
  runWorkflowWebhookCallbackPass,
  type CallbackSender,
} from '../callbacks';
import type { WorkflowWebhookComputer } from '../computer';
import { ENVELOPE_CODEC } from '../crypto';
import { WorkflowWebhookDispatcher } from '../dispatcher';
import { pruneWorkflowWebhooks, removeAbandonedSetups } from '../retention';
import { readWorkflowWebhookRun, startWorkflowWebhookRun } from '../runs';
import type {
  BindingRecord,
  BindingTx,
  EventRecord,
  RequestRecord,
  WorkflowTokenRow,
  WorkflowWebhookStore,
} from '../store';
import { sealWebhookCallbackKey } from '@/lib/messaging-channels/webhook/tokens';
import {
  hashWebhookToken,
  mintWebhookToken,
} from '@/lib/messaging-channels/webhook/token-secrets';

// ---------------------------------------------------------------------------
// Clock, ids, account
// ---------------------------------------------------------------------------

let clock = Date.parse('2026-12-05T12:00:00.000Z');
const now = (): Date => new Date(clock);
const advance = (ms: number): void => {
  clock += ms;
};
let idCounter = 0;
function newId(): string {
  idCounter += 1;
  const hex = idCounter.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

const USER = {
  id: 7,
  externalId: '77777777-7777-4777-8777-777777777777',
  email: 'person@example.test',
  name: 'Person',
  role: 'USER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  organizationUsers: [],
  organizationTeamUsers: [],
};
const SETTINGS_USER = { ...USER, isAnonymous: false };
const REMOTE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RELAY = 'device-1';

// ---------------------------------------------------------------------------
// The in-memory store
// ---------------------------------------------------------------------------

interface TokenState {
  id: number;
  externalId: string;
  name: string;
  tokenHash: string;
  purpose: 'message' | 'workflow';
  workflowBindingId: number | null;
  callbackKeyEnc: string;
  callbackKeyVersion: string;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

const state = {
  tokens: [] as TokenState[],
  bindings: [] as BindingRecord[],
  requests: [] as RequestRecord[],
  events: [] as EventRecord[],
  paired: true,
  userActive: true,
};
let rowId = 0;

function tokenRow(token: TokenState | undefined): WorkflowTokenRow | null {
  if (token === undefined) return null;
  return {
    id: token.id,
    externalId: token.externalId,
    userId: USER.id,
    revokedAt: token.revokedAt,
    name: token.name,
    purpose: token.purpose,
    workflowBindingId: token.workflowBindingId,
    callbackKeyEnc: token.callbackKeyEnc,
    callbackKeyVersion: token.callbackKeyVersion,
    user: { ...USER, status: state.userActive ? 'ACTIVE' : 'DISABLED' },
    agentRemoteIdentity: {
      externalId: REMOTE_ID,
      userId: USER.id,
      relayDeviceId: RELAY,
      hostedPairedAt: state.paired ? new Date(0) : null,
      hostedRemovalRequestedAt: null,
      hostedDeviceName: 'MacBook Pro',
      hostedHostPublicKey: 'key',
    },
  } as unknown as WorkflowTokenRow;
}

const locks = new Map<number, Promise<unknown>>();

function patchBinding(
  id: number,
  patch: Partial<BindingRecord>,
): BindingRecord {
  const index = state.bindings.findIndex((b) => b.id === id);
  const current = state.bindings[index];
  if (current === undefined) throw new Error('no binding');
  const next = { ...current, ...patch, updatedAt: now() };
  state.bindings[index] = next;
  return next;
}

function patchRequest(
  id: bigint,
  patch: Partial<RequestRecord>,
): RequestRecord {
  const index = state.requests.findIndex((r) => r.id === id);
  const current = state.requests[index];
  if (current === undefined) throw new Error('no request');
  const next = { ...current, ...patch };
  state.requests[index] = next;
  return next;
}

const SLOT = new Set([
  'starting',
  'running',
  'needs_approval',
  'waiting_for_input',
  'reconciling',
]);

function bindingTx(bindingId: number): BindingTx {
  return {
    binding: async () => {
      const found = state.bindings.find((b) => b.id === bindingId);
      if (found === undefined) throw new Error('no binding');
      return found;
    },
    updateBinding: async (patch) => patchBinding(bindingId, patch),
    findRequestByKey: async (tokenId, keyHash) =>
      state.requests.find(
        (r) =>
          r.tokenId === tokenId &&
          r.bindingId === bindingId &&
          r.keyHash === keyHash,
      ) ?? null,
    countTokenRequestsSince: async (tokenId, since) =>
      state.requests.filter((r) => r.tokenId === tokenId && r.createdAt > since)
        .length,
    countQueued: async () =>
      state.requests.filter(
        (r) => r.bindingId === bindingId && r.state === 'queued',
      ).length,
    revokeTokens: async (at) => {
      const active = state.tokens.filter(
        (t) => t.workflowBindingId === bindingId && t.revokedAt === null,
      );
      for (const token of active) token.revokedAt = at;
      return active.length;
    },
    queued: async (limit) =>
      state.requests
        .filter((r) => r.bindingId === bindingId && r.state === 'queued')
        .sort((a, b) => Number(a.id - b.id))
        .slice(0, limit),
    request: async (id) =>
      state.requests.find((r) => r.id === id && r.bindingId === bindingId) ??
      null,
    insertRequest: async (data) => {
      const row = { ...data, id: BigInt(++rowId) };
      state.requests.push(row);
      return row;
    },
    updateRequest: async (id, patch) => {
      const next = patchRequest(id, patch);
      // The partial unique index: one slot-holding request per binding.
      const holders = state.requests.filter(
        (r) => r.bindingId === next.bindingId && SLOT.has(r.state),
      );
      if (holders.length > 1) throw new Error('slot index violated');
      return next;
    },
    insertEvent: async (data) => {
      if (
        state.events.some(
          (e) => e.requestId === data.requestId && e.sequence === data.sequence,
        )
      )
        throw new Error('sequence index violated');
      const row: EventRecord = {
        ...data,
        id: BigInt(++rowId),
        callbackAttempts: 0,
        callbackClaimedTill: null,
        callbackLastError: null,
      };
      state.events.push(row);
      return row;
    },
  };
}

const store: WorkflowWebhookStore = {
  loadTokenByHash: async (hash) =>
    tokenRow(state.tokens.find((t) => t.tokenHash === hash)),
  loadTokenById: async (id) => tokenRow(state.tokens.find((t) => t.id === id)),
  markTokenUsed: async (id, at) => {
    const token = state.tokens.find((t) => t.id === id);
    if (token !== undefined) token.lastUsedAt = at;
  },
  loadBindingByExternalId: async (id) =>
    state.bindings.find((b) => b.externalId === id) ?? null,
  loadBindingById: async (id) =>
    state.bindings.find((b) => b.id === id) ?? null,
  loadBindingComputer: async () => ({
    remoteId: REMOTE_ID,
    relayDeviceId: RELAY,
    paired: state.paired,
    name: 'MacBook Pro',
  }),
  listBindingsForUser: async (userId, workflowKey) =>
    state.bindings.filter(
      (b) =>
        b.userId === userId &&
        (workflowKey === undefined || b.workflowKey === workflowKey),
    ),
  findBindingByCreationKey: async (userId, key) =>
    state.bindings.find((b) => b.userId === userId && b.creationKey === key) ??
    null,
  createBinding: async (data, max) => {
    const existing = state.bindings.find(
      (b) => b.userId === data.userId && b.creationKey === data.creationKey,
    );
    if (existing !== undefined) return existing;
    const own = state.bindings.filter((b) => b.userId === data.userId);
    if (
      own.filter((b) => b.state !== 'disabled').length >= max ||
      own.length >= max * 4
    )
      return null;
    const row: BindingRecord = {
      id: ++rowId,
      externalId: data.externalId,
      userId: data.userId,
      agentRemoteIdentityId: data.agentRemoteIdentityId,
      creationKey: data.creationKey,
      pendingPublicationKey: data.pendingPublicationKey,
      name: data.name,
      state: 'pending',
      workflowKey: data.workflowKey,
      workflowRef: data.workflowRef,
      workflowName: '',
      destination: data.destination,
      destinationLabel: '',
      revision: null,
      definitionRevision: null,
      currentDefinitionRevision: null,
      manifest: null,
      outputs: data.outputs,
      queue: data.queue,
      pendingConfig: data.pendingConfig,
      publicationError: null,
      activeRequestId: null,
      createdAt: now(),
      updatedAt: now(),
    };
    state.bindings.push(row);
    return row;
  },
  updateBinding: async (id, patch) => patchBinding(id, patch),
  listActiveTokensForBinding: async (bindingId) =>
    state.tokens
      .filter((t) => t.workflowBindingId === bindingId && t.revokedAt === null)
      .map((t) => ({
        externalId: t.externalId,
        name: t.name,
        lastUsedAt: t.lastUsedAt,
        createdAt: t.createdAt,
      })),
  createWorkflowToken: async (data, max) => {
    if (
      state.bindings.find((b) => b.id === data.bindingId)?.state !== 'enabled'
    )
      return 'not_enabled';
    const active = state.tokens.filter(
      (t) => t.workflowBindingId === data.bindingId && t.revokedAt === null,
    ).length;
    if (active >= max) return 'too_many';
    const token: TokenState = {
      id: ++rowId,
      externalId: data.externalId,
      name: data.name,
      tokenHash: data.tokenHash,
      purpose: 'workflow',
      workflowBindingId: data.bindingId,
      callbackKeyEnc: data.callbackKey.enc,
      callbackKeyVersion: data.callbackKey.keyVersion,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: now(),
    };
    state.tokens.push(token);
    return {
      externalId: token.externalId,
      name: token.name,
      lastUsedAt: null,
      createdAt: token.createdAt,
    };
  },
  listRecentRequests: async (bindingId, limit) =>
    state.requests
      .filter((r) => r.bindingId === bindingId)
      .sort((a, b) => Number(b.id - a.id))
      .slice(0, limit),
  loadRequestByExternalId: async (id) =>
    state.requests.find((r) => r.externalId === id) ?? null,
  loadRequestByKey: async (tokenId, bindingId, keyHash) =>
    state.requests.find(
      (r) =>
        r.tokenId === tokenId &&
        r.bindingId === bindingId &&
        r.keyHash === keyHash,
    ) ?? null,
  listEventsForRequest: async (requestId) =>
    state.events
      .filter((e) => e.requestId === requestId)
      .sort((a, b) => a.sequence - b.sequence)
      .map(({ body: _body, ...rest }) => rest),
  withBinding: async (bindingId, fn) => {
    const previous = locks.get(bindingId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => held);
    locks.set(bindingId, chained);
    await previous;
    try {
      return await fn(bindingTx(bindingId));
    } finally {
      release();
    }
  },
  bindingsWithWork: async (at, limit) => {
    const firstDue = new Map<number, number>();
    const heads = new Map<number, RequestRecord>();
    for (const r of state.requests)
      if (r.state === 'queued') {
        const head = heads.get(r.bindingId);
        if (head === undefined || r.id < head.id) heads.set(r.bindingId, r);
      }
    for (const r of state.requests) {
      const eligible = SLOT.has(r.state)
        ? r.nextPollAt === null || r.nextPollAt <= at
        : heads.get(r.bindingId) === r &&
          !state.requests.some(
            (s) => s.bindingId === r.bindingId && SLOT.has(s.state),
          );
      if (!eligible) continue;
      const due = (r.nextPollAt ?? r.createdAt).getTime();
      const earliest = firstDue.get(r.bindingId);
      if (earliest === undefined || due < earliest)
        firstDue.set(r.bindingId, due);
    }
    return [...firstDue]
      .sort((a, b) => a[1] - b[1])
      .slice(0, limit)
      .map(([id]) => id);
  },
  claimDueEvents: async (at, leaseTill, maxAttempts, limit) => {
    const due = state.events
      .filter(
        (e) =>
          e.callbackStatus === 'pending' &&
          e.callbackNextAt !== null &&
          e.callbackNextAt <= at &&
          (e.callbackClaimedTill === null || e.callbackClaimedTill <= at) &&
          e.callbackAttempts < maxAttempts,
      )
      .slice(0, limit);
    return due.map((e) => {
      const index = state.events.indexOf(e);
      const next = {
        ...e,
        callbackAttempts: e.callbackAttempts + 1,
        callbackClaimedTill: leaseTill,
      };
      state.events[index] = next;
      return { id: e.id, attempts: next.callbackAttempts, lease: leaseTill };
    });
  },
  loadEventForDelivery: async (id) => {
    const event = state.events.find((e) => e.id === id);
    if (event === undefined) return null;
    const request = state.requests.find((r) => r.id === event.requestId);
    if (request === undefined) return null;
    return {
      event,
      request: {
        externalId: request.externalId,
        callbackUrl: request.callbackUrl,
      },
      token: tokenRow(state.tokens.find((t) => t.id === request.tokenId)),
    };
  },
  settleEvent: async (claim, patch) => {
    const index = state.events.findIndex(
      (e) =>
        e.id === claim.id &&
        e.callbackAttempts === claim.attempts &&
        e.callbackClaimedTill?.getTime() === claim.lease.getTime(),
    );
    const event = state.events[index];
    if (event === undefined) return false;
    state.events[index] = {
      ...event,
      ...(patch.callbackStatus === undefined
        ? {}
        : { callbackStatus: patch.callbackStatus }),
      ...(patch.callbackNextAt === undefined
        ? {}
        : { callbackNextAt: patch.callbackNextAt }),
      callbackClaimedTill: null,
      callbackLastError: patch.callbackLastError,
    };
    return true;
  },
  failAbandonedEvents: async () => 0,
  expireResults: async (cutoff, at, limit) => {
    for (const r of state.requests)
      if (
        r.finishedAt !== null &&
        r.finishedAt < cutoff &&
        r.callbackUrl !== null &&
        !state.events.some(
          (e) => e.requestId === r.id && e.callbackStatus === 'pending',
        )
      )
        patchRequest(r.id, { callbackUrl: null });
    const due = state.requests
      .filter(
        (r) =>
          r.finishedAt !== null &&
          r.finishedAt < cutoff &&
          r.resultsExpiredAt === null,
      )
      .slice(0, limit);
    for (const r of due) {
      patchRequest(r.id, { outputs: null, inputs: null, resultsExpiredAt: at });
      state.events = state.events.map((e) =>
        e.requestId === r.id && e.callbackStatus !== 'pending'
          ? { ...e, body: null }
          : e,
      );
    }
    return due.length;
  },
  listAbandonedSetups: async (cutoff, limit) =>
    state.bindings
      .filter(
        (b) =>
          b.state === 'pending' && b.revision === null && b.updatedAt < cutoff,
      )
      .slice(0, limit),
  deleteAbandonedSetups: async (ids) => {
    const due = state.bindings.filter(
      (b) => ids.includes(b.id) && b.state === 'pending' && b.revision === null,
    );
    state.bindings = state.bindings.filter((b) => !due.includes(b));
    return due.length;
  },
  deleteTombstones: async (acceptedBefore, settledBefore, limit) => {
    const due = state.requests
      .filter(
        (r) =>
          r.createdAt < acceptedBefore &&
          r.finishedAt !== null &&
          r.finishedAt < settledBefore &&
          !state.events.some(
            (e) => e.requestId === r.id && e.callbackStatus === 'pending',
          ),
      )
      .slice(0, limit);
    state.requests = state.requests.filter((r) => !due.includes(r));
    return due.length;
  },
};

// ---------------------------------------------------------------------------
// The fake computer: keys each run's execution by its run ID, records its
// admission before "starting", and serializes one run per binding.
// ---------------------------------------------------------------------------

const DECLARED = {
  service: { type: 'string' as const, required: true },
  incidentUrl: { type: 'string' as const, required: true },
  severity: {
    type: 'choice' as const,
    options: ['low', 'high'],
    default: 'low',
  },
  retries: { type: 'number' as const, min: 0, max: 5 },
  context: { type: 'json' as const },
};

interface Admission {
  bindingId: string;
  executionId: string;
  execution:
    | 'starting'
    | 'missing'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  pauseReasons: ('approval' | 'input' | 'other')[];
  revision: number;
  outputs?:
    | { ok: true; values: Record<string, WorkflowWebhookInputValue> }
    | {
        ok: false;
        error: {
          code: 'output_missing' | 'output_invalid_json';
          message: string;
        };
      };
}

const computer = {
  bindings: new Map<
    string,
    {
      revision: string;
      enabled: boolean;
      fixed: Record<string, WorkflowWebhookInputValue>;
    }
  >(),
  publications: new Map<string, string>(),
  admissions: new Map<string, Admission>(),
  startCalls: [] as WorkflowWebhookStartRequest[],
  /** Executions actually created: the duplicate-start check. */
  executions: [] as string[],
  mode: 'ok' as 'ok' | 'unsupported' | 'unreachable',
  failStart: null as null | 'before_admit' | 'after_admit',
  failPublish: false,
  /** Every status call fails while the session stays open. */
  failStatus: false,
  /** Runs while a publish is in flight on the computer. */
  duringPublish: null as null | (() => Promise<void>),
  health: 'current' as 'current' | 'needs_review',
};

const fakeComputer: WorkflowWebhookComputer = {
  catalog: async () => ({ workflows: [], projects: [] }),
  publish: async (request: WorkflowWebhookPublishRequest) => {
    if (computer.failPublish) throw new Error('lost');
    await computer.duringPublish?.();
    const known = computer.publications.get(request.publicationKey);
    const revision =
      known ??
      createHmac('sha256', 'rev')
        .update(JSON.stringify(request.config) + request.publicationKey)
        .digest('hex')
        .slice(0, 16);
    computer.publications.set(request.publicationKey, revision);
    const previous = computer.bindings.get(request.bindingId);
    const fixed = { ...request.config.inputs.fixed };
    for (const name of request.retainedFixed) {
      const kept = previous?.fixed[name];
      if (kept !== undefined) fixed[name] = kept;
    }
    computer.bindings.set(request.bindingId, {
      revision,
      enabled: true,
      fixed,
    });
    return {
      ok: true,
      revision,
      definitionRevision: request.definitionRevision,
      manifest: workflowWebhookManifest(
        DECLARED,
        request.config.inputs,
        request.config.outputs,
      ),
      display: {
        workflowName: 'Investigate incident',
        destination: 'Project folder',
      },
    };
  },
  disable: async (bindingId) => {
    const binding = computer.bindings.get(bindingId);
    if (binding !== undefined) binding.enabled = false;
  },
  health: async (bindingIds) => ({
    bindings: bindingIds.map((bindingId) => ({
      bindingId,
      state: computer.health,
      revision: computer.bindings.get(bindingId)?.revision ?? null,
      definitionRevision:
        computer.health === 'current' ? '0123456789abcdef' : 'fedcba9876543210',
    })),
  }),
  start: async (request): Promise<WorkflowWebhookStartResult> => {
    computer.startCalls.push(request);
    if (computer.failStart === 'before_admit') {
      computer.failStart = null;
      throw new Error('session dropped');
    }
    const existing = computer.admissions.get(request.runId);
    if (existing !== undefined)
      return {
        ok: true,
        executionId: existing.executionId,
        replayed: true,
        projectId: 'p1',
        worktreeId: null,
      };
    const binding = computer.bindings.get(request.bindingId);
    if (binding === undefined || !binding.enabled)
      return { ok: false, reason: 'binding_disabled', message: 'Disabled.' };
    if (binding.revision !== request.revision)
      return {
        ok: false,
        reason: 'binding_revision_changed',
        message: 'Changed.',
      };
    for (const other of computer.admissions.values())
      if (
        other.bindingId === request.bindingId &&
        (other.execution === 'running' || other.execution === 'paused')
      )
        return { ok: false, reason: 'binding_busy', message: 'Busy.' };
    const executionId = `webhook-${request.runId.replace(/-/g, '')}`;
    computer.admissions.set(request.runId, {
      bindingId: request.bindingId,
      executionId,
      execution: 'running',
      pauseReasons: [],
      revision: 1,
    });
    computer.executions.push(executionId);
    if (computer.failStart === 'after_admit') {
      computer.failStart = null;
      throw new Error('ack lost');
    }
    return {
      ok: true,
      executionId,
      replayed: false,
      projectId: 'p1',
      worktreeId: null,
    };
  },
  status: async ({ runId }): Promise<WorkflowWebhookComputerStatus> => {
    if (computer.failStatus) throw new Error('timed out');
    const admission = computer.admissions.get(runId);
    if (admission === undefined) return { state: 'not_admitted' };
    return {
      state: 'admitted',
      executionId: admission.executionId,
      // As the computer answers: no execution, no revision to order by.
      revision:
        admission.execution === 'starting' || admission.execution === 'missing'
          ? 0
          : admission.revision,
      execution: admission.execution,
      pauseReasons: admission.pauseReasons,
      projectId: 'p1',
      worktreeId: null,
      ...(admission.outputs === undefined
        ? {}
        : { outputs: admission.outputs }),
    };
  },
};

function setExecution(runId: string, patch: Partial<Admission>): void {
  const admission = computer.admissions.get(runId);
  if (admission === undefined) throw new Error('not admitted');
  computer.admissions.set(runId, {
    ...admission,
    ...patch,
    revision: admission.revision + 1,
  });
}

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

let flagOn = true;
/** The flag lookup fails (a provider outage), as opposed to answering off. */
let flagUnknown = false;
let deploymentReady = true;
let online = true;
const wakes: string[] = [];

const deps: WorkflowWebhookSettingsDeps = {
  store,
  codec: ENVELOPE_CODEC,
  gate: {
    isOnFor: async () => flagOn,
    flagState: async () => (flagUnknown ? 'unknown' : flagOn ? 'on' : 'off'),
    isDeploymentReady: () => deploymentReady,
  },
  connector: {
    open: async () => {
      if (computer.mode === 'unsupported')
        return { ok: false, reason: 'computer_unsupported' };
      if (computer.mode === 'unreachable')
        return { ok: false, reason: 'computer_unreachable' };
      return { ok: true, computer: fakeComputer, release: () => undefined };
    },
  },
  isOnline: async () => online,
  wake: async (bindingId) => {
    wakes.push(bindingId);
  },
  now,
  newId,
  listComputers: async () => [
    { remoteId: REMOTE_ID, name: 'MacBook Pro', online, deviceId: RELAY },
  ],
  findComputer: async (_userId, remoteId) =>
    remoteId === REMOTE_ID
      ? { identityId: 1, remoteId, relayDeviceId: RELAY }
      : null,
  sealCallbackKey: sealWebhookCallbackKey,
};

const dispatcher = new WorkflowWebhookDispatcher(deps);

const CONFIG: WorkflowWebhookBindingConfig = {
  name: 'Investigate incidents',
  workflow: { source: 'user', pipelineId: 'investigate-incident' },
  destination: { kind: 'project', projectId: 'p1' },
  inputs: {
    exposed: ['incidentUrl', 'severity', 'retries', 'context'],
    fixed: { service: 'checkout' },
  },
  outputs: {
    summary: {
      jobId: 'investigate',
      output: 'summary',
      decode: 'string',
      required: true,
    },
    findings: {
      jobId: 'investigate',
      output: 'findings_json',
      decode: 'json',
      required: false,
    },
  },
  queue: { busy: 'queue', offline: 'refuse', deadlineMs: 60 * 60_000 },
};

async function enable(
  overrides: Partial<WorkflowWebhookBindingConfig> = {},
): Promise<{ bindingId: string; secret: string }> {
  const result = await publishWorkflowWebhook(
    SETTINGS_USER,
    {
      publicationKey: newId(),
      remoteId: REMOTE_ID,
      definitionRevision: '0123456789abcdef',
      config: { ...CONFIG, ...overrides },
      retainedFixed: [],
      consent: true,
    },
    deps,
  );
  if (!result.ok) throw new Error(result.reason);
  const secret = await tokenFor(result.binding.bindingId);
  wakes.length = 0;
  return { bindingId: result.binding.bindingId, secret };
}

async function tokenFor(bindingId: string): Promise<string> {
  const token = await createWorkflowWebhookToken(
    SETTINGS_USER,
    { bindingId, name: 'Monitor' },
    deps,
  );
  if (!token.ok) throw new Error(token.reason);
  return token.secret;
}

async function start(
  secret: string,
  bindingId: string,
  key: string,
  body: unknown = { inputs: { incidentUrl: 'https://monitoring.example/i/1' } },
) {
  return startWorkflowWebhookRun(
    {
      bearer: secret,
      bindingId,
      idempotencyKey: key,
      readBody: async () => ({ kind: 'json', body }),
    },
    deps,
  );
}

async function read(secret: string, runId: string) {
  return readWorkflowWebhookRun({ bearer: secret, runId }, deps);
}

function runIdOf(answer: { body: Record<string, unknown> }): string {
  const runId = answer.body.runId;
  if (typeof runId !== 'string') throw new Error('no run id');
  return runId;
}

function requestOf(runId: string): RequestRecord {
  const request = state.requests.find((r) => r.externalId === runId);
  if (request === undefined) throw new Error('no request');
  return request;
}

function eventTypes(runId: string): string[] {
  const request = requestOf(runId);
  return state.events
    .filter((e) => e.requestId === request.id)
    .sort((a, b) => a.sequence - b.sequence)
    .map((e) => e.type);
}

async function pass(): Promise<void> {
  await dispatcher.runPass();
}

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 9).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
});

beforeEach(() => {
  state.tokens = [];
  state.bindings = [];
  state.requests = [];
  state.events = [];
  state.paired = true;
  state.userActive = true;
  computer.bindings.clear();
  computer.publications.clear();
  computer.admissions.clear();
  computer.startCalls = [];
  computer.executions = [];
  computer.mode = 'ok';
  computer.failStart = null;
  computer.failPublish = false;
  computer.failStatus = false;
  computer.duringPublish = null;
  computer.health = 'current';
  flagOn = true;
  flagUnknown = false;
  deploymentReady = true;
  online = true;
  wakes.length = 0;
  locks.clear();
  clock = Date.parse('2026-12-05T12:00:00.000Z');
});

// ---------------------------------------------------------------------------

describe('a run end to end', () => {
  it('runs the binding and returns its selected results by polling and a signed callback', async () => {
    const { bindingId, secret } = await enable();
    const accepted = await start(secret, bindingId, 'incident-1', {
      inputs: {
        incidentUrl: 'https://monitoring.example/i/1',
        severity: 'high',
        context: { a: [1] },
      },
      callbackUrl: 'https://automation.example/events',
    });
    expect(accepted.status).toBe(202);
    expect(accepted.body.status).toBe('queued');
    const runId = runIdOf(accepted);
    expect(accepted.body.statusUrl).toBe(`/api/v1/webhook/runs/${runId}`);
    expect(wakes).toEqual([bindingId]);
    // Nothing secret-bearing is stored in the clear.
    const stored = JSON.stringify(state.requests, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    expect(stored).not.toContain('monitoring.example');
    expect(stored).not.toContain('automation.example');

    await pass();
    expect(computer.startCalls).toHaveLength(1);
    // Fixed inputs stay on the computer; only the caller's values travel.
    expect(computer.startCalls[0]?.inputs).toEqual({
      incidentUrl: 'https://monitoring.example/i/1',
      severity: 'high',
      context: { a: [1] },
    });
    expect(requestOf(runId).state).toBe('running');

    setExecution(runId, {
      execution: 'success',
      outputs: {
        ok: true,
        values: { summary: 'Done', findings: { severity: 'low' } },
      },
    });
    advance(5_000);
    await pass();
    const polled = await read(secret, runId);
    expect(polled.status).toBe(200);
    expect(polled.body).toMatchObject({
      runId,
      bindingId,
      status: 'succeeded',
      outputsState: 'exported',
      outputs: { summary: 'Done', findings: { severity: 'low' } },
      execution: { status: 'success' },
      error: null,
    });
    expect(eventTypes(runId)).toEqual([
      'run.queued',
      'run.started',
      'run.succeeded',
    ]);

    const deliveries: { headers: Record<string, string>; body: string }[] = [];
    const send: CallbackSender = async ({ headers, body }) => {
      deliveries.push({ headers, body });
      return { status: 204 };
    };
    await runWorkflowWebhookCallbackPass(deps, send);
    expect(deliveries).toHaveLength(3);
    const key = createHmac('sha256', secret)
      .update('webhook-callback-v1')
      .digest();
    for (const delivery of deliveries) {
      const expected = createHmac('sha256', key)
        .update(
          `${delivery.headers['webhook-id']}.${delivery.headers['webhook-timestamp']}.${delivery.body}`,
        )
        .digest('base64');
      expect(delivery.headers['webhook-signature']).toBe(`v1,${expected}`);
    }
    const bodies = deliveries.map(
      (d) => JSON.parse(d.body) as Record<string, unknown>,
    );
    const succeeded = bodies.find((b) => b.type === 'run.succeeded');
    // Same projection as polling; never the inputs.
    expect(succeeded).toMatchObject({
      schemaVersion: 1,
      runId,
      status: 'succeeded',
      outputs: polled.body.outputs,
    });
    expect(deliveries.map((d) => d.body).join()).not.toContain(
      'monitoring.example',
    );
    expect(bodies.map((b) => b.sequence)).toEqual([1, 2, 3]);
    expect((await read(secret, runId)).body.callback).toMatchObject({
      state: 'delivered',
    });
    // The slot is free again.
    expect(state.bindings[0]?.activeRequestId).toBeNull();
  });
});

describe('idempotency', () => {
  it('replays the same request and refuses a different one with the same key', async () => {
    const { bindingId, secret } = await enable();
    const first = await start(secret, bindingId, 'k1');
    const again = await start(secret, bindingId, 'k1');
    expect(again.status).toBe(200);
    expect(again.body.runId).toBe(first.body.runId);
    const different = await start(secret, bindingId, 'k1', {
      inputs: { incidentUrl: 'https://monitoring.example/i/2' },
    });
    expect(different.status).toBe(409);
    expect(different.body.error).toMatchObject({
      code: 'idempotency_conflict',
    });
    expect(state.requests).toHaveLength(1);
    const missing = await startWorkflowWebhookRun(
      {
        bearer: secret,
        bindingId,
        idempotencyKey: null,
        readBody: async () => ({ kind: 'json', body: {} }),
      },
      deps,
    );
    expect(missing.body.error).toMatchObject({
      code: 'idempotency_key_required',
    });
  });

  it('replays an accepted request after its binding is disabled', async () => {
    const { bindingId, secret } = await enable();
    const first = await start(secret, bindingId, 'k1');
    await disableWorkflowWebhook(SETTINGS_USER, bindingId, deps);
    const again = await start(secret, bindingId, 'k1');
    expect(again.status).toBe(200);
    expect(again.body.runId).toBe(first.body.runId);
    const fresh = await start(secret, bindingId, 'k2');
    expect(fresh.body.error).toMatchObject({ code: 'binding_disabled' });
  });

  it('records one run for simultaneous duplicates', async () => {
    const { bindingId, secret } = await enable();
    const answers = await Promise.all(
      [1, 2, 3].map(() => start(secret, bindingId, 'same')),
    );
    expect(new Set(answers.map((a) => a.body.runId)).size).toBe(1);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 202]);
    expect(state.requests).toHaveLength(1);
  });
});

describe('refusals start nothing', () => {
  it('refuses wrong purpose, binding, revocation, flag, deployment and computer', async () => {
    const a = await enable();
    const b = await enable({ name: 'Other' });
    // A message token at the workflow endpoint.
    const message = mintWebhookToken();
    state.tokens.push({
      id: 999,
      externalId: '99999999-9999-4999-8999-999999999999',
      name: 'Shortcut',
      tokenHash: hashWebhookToken(message),
      purpose: 'message',
      workflowBindingId: null,
      callbackKeyEnc: 'x',
      callbackKeyVersion: '1',
      revokedAt: null,
      lastUsedAt: null,
      createdAt: now(),
    });
    expect((await start(message, a.bindingId, 'k')).status).toBe(401);
    // A's token on B's binding.
    expect((await start(a.secret, b.bindingId, 'k')).status).toBe(404);
    flagOn = false;
    expect((await start(a.secret, a.bindingId, 'k')).body.error).toMatchObject({
      code: 'not_available',
    });
    flagOn = true;
    deploymentReady = false;
    expect((await start(a.secret, a.bindingId, 'k')).status).toBe(403);
    deploymentReady = true;
    state.paired = false;
    expect((await start(a.secret, a.bindingId, 'k')).body.error).toMatchObject({
      code: 'computer_unavailable',
    });
    state.paired = true;
    state.userActive = false;
    expect((await start(a.secret, a.bindingId, 'k')).body.error).toMatchObject({
      code: 'account_inactive',
    });
    state.userActive = true;
    const token = state.tokens.find(
      (t) => t.workflowBindingId === state.bindings[0]?.id,
    );
    if (token !== undefined) token.revokedAt = now();
    expect((await start(a.secret, a.bindingId, 'k')).status).toBe(401);
    expect(state.requests).toHaveLength(0);
  });

  it('refuses disabled and needs-review bindings', async () => {
    const { bindingId, secret } = await enable();
    computer.health = 'needs_review';
    const listed = await readAccountWorkflowWebhooks(SETTINGS_USER, {}, deps);
    expect(listed.bindings[0]?.state).toBe('needs_review');
    expect((await start(secret, bindingId, 'k')).body.error).toMatchObject({
      code: 'binding_needs_review',
    });
    await disableWorkflowWebhook(SETTINGS_USER, bindingId, deps);
    expect((await start(secret, bindingId, 'k')).body.error).toMatchObject({
      code: 'binding_disabled',
    });
    expect(state.requests).toHaveLength(0);
  });

  it('validates inputs like workflow input resolution', async () => {
    const { bindingId, secret } = await enable();
    const fields = async (inputs: unknown): Promise<unknown> =>
      (
        await start(secret, bindingId, `k-${JSON.stringify(inputs)}`, {
          inputs,
        })
      ).body.error;
    expect(await fields({ incidentUrl: 'u', service: 'other' })).toMatchObject({
      code: 'invalid_inputs',
      fields: [expect.objectContaining({ input: 'service', issue: 'fixed' })],
    });
    expect(await fields({ incidentUrl: 'u', extra: 1 })).toMatchObject({
      fields: [expect.objectContaining({ input: 'extra', issue: 'unknown' })],
    });
    // An inherited member's name is no more an input than any other.
    expect(await fields({ incidentUrl: 'u', constructor: 'x' })).toMatchObject({
      fields: [
        expect.objectContaining({ input: 'constructor', issue: 'unknown' }),
      ],
    });
    expect(await fields({})).toMatchObject({
      fields: [
        expect.objectContaining({ input: 'incidentUrl', issue: 'required' }),
      ],
    });
    expect(await fields({ incidentUrl: 3 })).toMatchObject({
      fields: [expect.objectContaining({ issue: 'type' })],
    });
    expect(
      await fields({ incidentUrl: 'u', severity: 'medium' }),
    ).toMatchObject({
      fields: [expect.objectContaining({ issue: 'choice' })],
    });
    expect(await fields({ incidentUrl: 'u', retries: 9 })).toMatchObject({
      fields: [expect.objectContaining({ issue: 'range' })],
    });
    const tooLarge = await startWorkflowWebhookRun(
      {
        bearer: secret,
        bindingId,
        idempotencyKey: 'big',
        readBody: async () => ({ kind: 'too_large' }),
      },
      deps,
    );
    expect(tooLarge.status).toBe(413);
    const privateCallback = await start(secret, bindingId, 'cb', {
      inputs: { incidentUrl: 'u' },
      callbackUrl: 'https://10.0.0.5/hook',
    });
    expect(privateCallback.body.error).toMatchObject({
      code: 'callback_url_not_allowed',
    });
    expect(state.requests).toHaveLength(0);
  });
});

describe('one run per binding', () => {
  it('serializes two tokens in FIFO order and keeps bindings independent', async () => {
    const { bindingId, secret } = await enable();
    const second = await tokenFor(bindingId);
    const other = await enable({ name: 'Other' });
    const r1 = runIdOf(await start(secret, bindingId, 'a'));
    const r2 = runIdOf(await start(second, bindingId, 'b'));
    const r3 = runIdOf(await start(secret, bindingId, 'c'));
    const o1 = runIdOf(await start(other.secret, other.bindingId, 'a'));
    await pass();
    expect(requestOf(r1).state).toBe('running');
    expect(requestOf(r2)).toMatchObject({
      state: 'queued',
      queueReason: 'busy',
    });
    expect(requestOf(o1).state).toBe('running');
    setExecution(r1, {
      execution: 'success',
      outputs: { ok: true, values: { summary: 'x' } },
    });
    advance(5_000);
    await pass();
    expect(requestOf(r1).state).toBe('succeeded');
    expect(requestOf(r2).state).toBe('running');
    expect(requestOf(r3).state).toBe('queued');
    // FIFO within each binding; bindings run side by side in a pass, so
    // their starts interleave in no fixed order.
    const startsOf = (id: string): string[] =>
      computer.startCalls.filter((c) => c.bindingId === id).map((c) => c.runId);
    expect(startsOf(bindingId)).toEqual([r1, r2]);
    expect(startsOf(other.bindingId)).toEqual([o1]);
  });

  it('rejects while busy when the binding refuses, and caps the queue', async () => {
    const reject = await enable({
      queue: { busy: 'reject', offline: 'refuse', deadlineMs: 60_000 },
    });
    await start(reject.secret, reject.bindingId, 'a');
    const busy = await start(reject.secret, reject.bindingId, 'b');
    expect(busy.body.error).toMatchObject({ code: 'binding_busy' });

    const queue = await enable({ name: 'Queue' });
    const binding = state.bindings.find(
      (b) => b.externalId === queue.bindingId,
    );
    if (binding === undefined) throw new Error('no binding');
    for (let i = 0; i < 100; i += 1)
      state.requests.push({
        ...requestTemplate(binding),
        id: BigInt(10_000 + i),
        externalId: newId(),
        keyHash: `h${i}`,
      });
    const full = await start(queue.secret, queue.bindingId, 'z');
    expect(full.status).toBe(429);
    expect(full.body.error).toMatchObject({ code: 'queue_full' });
  });

  it('refuses or waits offline, and expires requests that never started', async () => {
    const refuse = await enable();
    const wait = await enable({
      name: 'Wait',
      queue: { busy: 'queue', offline: 'wait', deadlineMs: 60_000 },
    });
    online = false;
    expect(
      (await start(refuse.secret, refuse.bindingId, 'a')).body.error,
    ).toMatchObject({ code: 'computer_unavailable' });
    const waiting = runIdOf(await start(wait.secret, wait.bindingId, 'a'));
    const expiring = runIdOf(await start(wait.secret, wait.bindingId, 'b'));
    expect(requestOf(waiting)).toMatchObject({
      state: 'queued',
      queueReason: 'offline',
    });
    await pass();
    expect(computer.startCalls).toHaveLength(0);
    online = true;
    await pass();
    expect(requestOf(waiting).state).toBe('running');
    advance(61_000);
    await pass();
    expect(requestOf(expiring)).toMatchObject({
      state: 'expired',
      errorCode: 'queue_deadline',
    });
    expect(eventTypes(expiring)).toEqual(['run.queued', 'run.expired']);
    expect(computer.startCalls.map((c) => c.runId)).toEqual([waiting]);
  });
});

describe('recovery never starts twice', () => {
  it('reconciles a lost acknowledgement and holds the slot', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    const next = runIdOf(await start(secret, bindingId, 'b'));
    computer.failStart = 'after_admit';
    await pass();
    expect(requestOf(run).state).toBe('reconciling');
    expect(state.bindings[0]?.activeRequestId).toBe(requestOf(run).id);
    expect(requestOf(next).state).toBe('queued');
    advance(5_000);
    await pass();
    expect(requestOf(run).state).toBe('running');
    expect(computer.executions).toHaveLength(1);
    expect(eventTypes(run)).toEqual([
      'run.queued',
      'run.reconciling',
      'run.started',
    ]);
  });

  it('re-sends the same start when the computer never admitted it', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    computer.failStart = 'before_admit';
    await pass();
    expect(requestOf(run).state).toBe('reconciling');
    advance(5_000);
    await pass();
    expect(requestOf(run).state).toBe('running');
    expect(computer.startCalls.map((c) => c.runId)).toEqual([run, run]);
    expect(computer.executions).toHaveLength(1);
  });

  it('fails a start the computer never confirms, counting only reachable time', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    const next = runIdOf(await start(secret, bindingId, 'b'));
    computer.failStart = 'before_admit';
    await pass();
    expect(requestOf(run).state).toBe('reconciling');
    // Time with the computer away doesn't count.
    online = false;
    for (let i = 0; i < 200; i += 1) {
      advance(5_000);
      await pass();
    }
    expect(requestOf(run)).toMatchObject({
      state: 'reconciling',
      startAttempts: 1,
    });
    online = true;
    computer.failStatus = true;
    for (let i = 0; i < 119; i += 1) {
      advance(5_000);
      await pass();
    }
    expect(requestOf(run).state).toBe('reconciling');
    computer.failStatus = false;
    advance(5_000);
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'failed',
      errorCode: 'computer_unavailable',
    });
    expect(requestOf(next).state).toBe('running');
    expect(computer.startCalls.map((c) => c.runId)).toEqual([run, next]);
  });

  it('keeps queued work while the flags cannot be read, and starts it after', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    flagUnknown = true;
    await pass();
    expect(requestOf(run).state).toBe('queued');
    expect(computer.startCalls).toHaveLength(0);
    flagUnknown = false;
    advance(5_000);
    await pass();
    expect(requestOf(run).state).toBe('running');
  });

  it('expires a never-admitted start the flags could not clear by its deadline', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    computer.failStart = 'before_admit';
    await pass();
    expect(requestOf(run).state).toBe('reconciling');
    flagUnknown = true;
    advance(5_000);
    await pass();
    expect(requestOf(run).state).toBe('reconciling');
    advance(60 * 60_000);
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'expired',
      errorCode: 'queue_deadline',
    });
    expect(computer.executions).toHaveLength(0);
  });

  it('fails a never-admitted start after its binding is disabled, starting nothing', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    computer.failStart = 'before_admit';
    await pass();
    // Offline: the computer never hears of the disable.
    online = false;
    await disableWorkflowWebhook(SETTINGS_USER, bindingId, deps);
    online = true;
    advance(5_000);
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'failed',
      errorCode: 'binding_disabled',
    });
    expect(computer.startCalls).toHaveLength(1);
    expect(computer.executions).toHaveLength(0);
  });

  it('settles a run whose execution vanished, freeing the binding', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    const next = runIdOf(await start(secret, bindingId, 'b'));
    await pass();
    setExecution(run, { execution: 'running' });
    advance(5_000);
    await pass();
    expect(requestOf(run).executionRevision).toBe(2);
    setExecution(run, { execution: 'missing' });
    advance(5_000);
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'failed',
      errorCode: 'execution_missing',
    });
    expect(requestOf(next).state).toBe('running');
  });

  it('expires a request the computer never admitted while an earlier run held it', async () => {
    const { bindingId, secret } = await enable();
    // A run the hosted side already let go of, still alive on the computer.
    computer.admissions.set('orphan', {
      bindingId,
      executionId: 'webhook-orphan',
      execution: 'paused',
      pauseReasons: ['approval'],
      revision: 1,
    });
    const run = runIdOf(await start(secret, bindingId, 'a'));
    await pass();
    expect(requestOf(run).state).toBe('reconciling');
    advance(60 * 60_000);
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'expired',
      errorCode: 'queue_deadline',
    });
    expect(computer.executions).toHaveLength(0);
    expect(state.bindings[0]?.activeRequestId).toBeNull();
  });

  it('sends the start again while the computer is still finishing it', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    computer.failStart = 'after_admit';
    await pass();
    setExecution(run, { execution: 'starting' });
    advance(5_000);
    await pass();
    expect(computer.startCalls.map((c) => c.runId)).toEqual([run, run]);
    expect(requestOf(run).state).toBe('running');
    expect(computer.executions).toHaveLength(1);
  });

  it('lets only one of two competing workers start, and recovers a dead worker by lease', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    await Promise.all([
      pass(),
      pass(),
      new WorkflowWebhookDispatcher(deps).runPass(),
    ]);
    expect(computer.startCalls).toHaveLength(1);
    // A worker that died mid-start leaves `starting`; past the lease, the
    // next worker reconciles by the same run ID.
    const binding = state.bindings[0];
    if (binding === undefined) throw new Error('no binding');
    const other = runIdOf(await start(secret, bindingId, 'b'));
    setExecution(run, {
      execution: 'success',
      outputs: { ok: true, values: { summary: 'x' } },
    });
    advance(5_000);
    await pass();
    expect(requestOf(other).state).toBe('running');
    patchRequest(requestOf(other).id, {
      state: 'starting',
      nextPollAt: new Date(clock + 60_000),
    });
    await pass();
    expect(computer.startCalls.filter((c) => c.runId === other)).toHaveLength(
      1,
    );
    advance(61_000);
    await pass();
    expect(requestOf(other).state).toBe('running');
    expect(
      computer.executions.filter((e) => e.includes(other.replace(/-/g, ''))),
    ).toHaveLength(1);
  });

  it('fails a queued request whose computer needs an update, starting nothing', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    computer.mode = 'unsupported';
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'failed',
      errorCode: 'computer_unsupported',
    });
    expect(computer.startCalls).toHaveLength(0);
  });
});

describe('pauses and results', () => {
  it('projects approval and input pauses, holding the slot', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    const next = runIdOf(await start(secret, bindingId, 'b'));
    await pass();
    setExecution(run, { execution: 'paused', pauseReasons: ['approval'] });
    advance(5_000);
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'needs_approval',
      pauseReasons: ['approval'],
    });
    expect(requestOf(next).state).toBe('queued');
    setExecution(run, { execution: 'paused', pauseReasons: ['input'] });
    advance(15_000);
    await pass();
    expect(requestOf(run).state).toBe('waiting_for_input');
    setExecution(run, { execution: 'paused', pauseReasons: ['other'] });
    advance(15_000);
    await pass();
    expect(requestOf(run)).toMatchObject({
      state: 'running',
      pauseReasons: ['other'],
    });
    expect(eventTypes(run)).toEqual([
      'run.queued',
      'run.started',
      'run.needs_approval',
      'run.waiting_for_input',
      'run.resumed',
    ]);
    expect(requestOf(next).state).toBe('queued');
  });

  it('keeps the workflow outcome when result publication fails, and never regresses', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    await pass();
    setExecution(run, {
      execution: 'success',
      outputs: {
        ok: false,
        error: { code: 'output_missing', message: 'Missing summary.' },
      },
    });
    advance(5_000);
    await pass();
    const view = await read(secret, run);
    expect(view.body).toMatchObject({
      status: 'failed',
      outputsState: 'failed',
      outputs: null,
      error: { code: 'output_missing' },
      execution: { status: 'success' },
    });
    const sequence = requestOf(run).sequence;
    // A stale read can't move it back.
    setExecution(run, { execution: 'running' });
    patchRequest(requestOf(run).id, { nextPollAt: null });
    await pass();
    expect(requestOf(run)).toMatchObject({ state: 'failed', sequence });
    expect(computer.startCalls).toHaveLength(1);
  });
});

describe('callbacks', () => {
  it('retries without touching the run and stops for a revoked token', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(
      await start(secret, bindingId, 'a', {
        inputs: { incidentUrl: 'u' },
        callbackUrl: 'https://automation.example/events',
      }),
    );
    let status = 500;
    const send: CallbackSender = async () => ({ status });
    await runWorkflowWebhookCallbackPass(deps, send);
    expect((await read(secret, run)).body).toMatchObject({
      status: 'queued',
      callback: { state: 'pending', attempts: 1, lastError: 'http_500' },
    });
    advance(30_000);
    status = 200;
    await runWorkflowWebhookCallbackPass(deps, send);
    expect((await read(secret, run)).body.callback).toMatchObject({
      state: 'delivered',
    });
    await pass();
    const token = state.tokens.find(
      (t) => t.workflowBindingId === state.bindings[0]?.id,
    );
    if (token !== undefined) token.revokedAt = now();
    await runWorkflowWebhookCallbackPass(deps, send);
    const started = state.events.find((e) => e.type === 'run.started');
    expect(started).toMatchObject({
      callbackStatus: 'failed',
      callbackLastError: 'token_revoked',
    });
    expect(requestOf(run).state).toBe('running');
  });
});

describe('retention', () => {
  it('expires results after a day and keeps the tombstone for a week', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    await pass();
    setExecution(run, {
      execution: 'success',
      outputs: { ok: true, values: { summary: 'x' } },
    });
    advance(5_000);
    await pass();
    advance(23 * 60 * 60_000);
    await pruneWorkflowWebhooks(deps);
    expect((await read(secret, run)).status).toBe(200);
    advance(2 * 60 * 60_000);
    await pruneWorkflowWebhooks(deps);
    expect((await read(secret, run)).status).toBe(410);
    const replay = await start(secret, bindingId, 'a');
    expect(replay.status).toBe(200);
    expect(replay.body.runId).toBe(run);
    advance(7 * 24 * 60 * 60_000);
    await pruneWorkflowWebhooks(deps);
    expect(state.requests).toHaveLength(0);
  });

  it('removes a setup that never finished a day later, stopping it on its computer', async () => {
    computer.failPublish = true;
    const failed = await publishWorkflowWebhook(
      SETTINGS_USER,
      {
        publicationKey: newId(),
        remoteId: REMOTE_ID,
        definitionRevision: '0123456789abcdef',
        config: CONFIG,
        retainedFixed: [],
        consent: true as const,
      },
      deps,
    );
    computer.failPublish = false;
    expect(failed).toMatchObject({ ok: false, reason: 'computer_unreachable' });
    const pending = state.bindings[0];
    if (pending === undefined) throw new Error('no pending setup');
    // The computer recorded it although the save never finished here.
    computer.bindings.set(pending.externalId, {
      revision: 'r',
      enabled: true,
      fixed: {},
    });
    advance(23 * 60 * 60_000);
    expect(await removeAbandonedSetups(deps)).toBe(0);
    advance(2 * 60 * 60_000);
    expect(await removeAbandonedSetups(deps)).toBe(1);
    expect(state.bindings).toHaveLength(0);
    expect(computer.bindings.get(pending.externalId)?.enabled).toBe(false);
  });

  it('never prunes a run that has not settled', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    await pass();
    advance(8 * 24 * 60 * 60_000);
    await pruneWorkflowWebhooks(deps);
    expect(requestOf(run).state).toBe('running');
  });
});

describe('publication', () => {
  it('finishes an interrupted setup with the same key, never duplicating it', async () => {
    const key = newId();
    const input = {
      publicationKey: key,
      remoteId: REMOTE_ID,
      definitionRevision: '0123456789abcdef',
      config: CONFIG,
      retainedFixed: [],
      consent: true as const,
    };
    computer.failPublish = true;
    const failed = await publishWorkflowWebhook(SETTINGS_USER, input, deps);
    expect(failed).toMatchObject({ ok: false, reason: 'computer_unreachable' });
    expect(state.bindings).toHaveLength(1);
    expect(state.bindings[0]?.state).toBe('pending');
    const pendingId = failed.ok ? '' : (failed.bindingId ?? '');
    computer.failPublish = false;
    // "Finish setup": the stored key, the binding, fixed values named only.
    const finished = await publishWorkflowWebhook(
      SETTINGS_USER,
      {
        ...input,
        bindingId: pendingId,
        config: { ...CONFIG, inputs: { ...CONFIG.inputs, fixed: {} } },
        retainedFixed: ['service'],
      },
      deps,
    );
    expect(finished.ok).toBe(true);
    expect(state.bindings).toHaveLength(1);
    expect(state.bindings[0]).toMatchObject({
      state: 'enabled',
      pendingConfig: null,
    });
    expect(computer.bindings.get(pendingId)?.fixed).toEqual({
      service: 'checkout',
    });
    // A replay of the original setup returns the same binding.
    const replay = await publishWorkflowWebhook(SETTINGS_USER, input, deps);
    expect(replay.ok && replay.binding.bindingId).toBe(pendingId);
    expect(state.bindings).toHaveLength(1);
  });

  it('fails queued requests of a superseded revision and of a disabled binding', async () => {
    const { bindingId, secret } = await enable({
      queue: { busy: 'queue', offline: 'wait', deadlineMs: 60 * 60_000 },
    });
    online = false;
    const oldAnswer = await start(secret, bindingId, 'a');
    expect(oldAnswer.body).toMatchObject({ status: 'queued' });
    const old = runIdOf(oldAnswer);
    const refreshed = await publishWorkflowWebhook(
      SETTINGS_USER,
      {
        publicationKey: newId(),
        bindingId,
        remoteId: REMOTE_ID,
        definitionRevision: 'fedcba9876543210',
        config: {
          ...CONFIG,
          inputs: { ...CONFIG.inputs, fixed: {} },
          queue: { busy: 'queue', offline: 'wait', deadlineMs: 60 * 60_000 },
        },
        retainedFixed: ['service'],
        consent: true,
      },
      { ...deps, isOnline: async () => true },
    );
    expect(refreshed.ok).toBe(true);
    expect(requestOf(old)).toMatchObject({
      state: 'failed',
      errorCode: 'binding_revision_changed',
    });
    // The recorded fixed value survived the refresh on the computer.
    expect(computer.bindings.get(bindingId)?.fixed).toEqual({
      service: 'checkout',
    });
    const queued = runIdOf(await start(secret, bindingId, 'b'));
    await disableWorkflowWebhook(SETTINGS_USER, bindingId, deps);
    expect(requestOf(queued)).toMatchObject({
      state: 'failed',
      errorCode: 'binding_disabled',
    });
  });

  it('runs one save per binding at a time, and a dead save gives way after a minute', async () => {
    const { bindingId } = await enable();
    const save = (name: string) =>
      publishWorkflowWebhook(
        SETTINGS_USER,
        {
          bindingId,
          publicationKey: newId(),
          remoteId: REMOTE_ID,
          definitionRevision: '0123456789abcdef',
          config: { ...CONFIG, name },
          retainedFixed: [],
          consent: true,
        },
        deps,
      );
    let second: Awaited<ReturnType<typeof save>> | undefined;
    computer.duringPublish = async () => {
      computer.duringPublish = null;
      second = await save('Second');
    };
    expect(await save('First')).toMatchObject({ ok: true });
    expect(second).toMatchObject({
      ok: false,
      reason: 'publication_in_progress',
    });
    // A claim ages by its own time, however often the queue touches the row.
    let late: Awaited<ReturnType<typeof save>> | undefined;
    computer.duringPublish = async () => {
      computer.duringPublish = null;
      advance(61_000);
      const binding = state.bindings[0];
      if (binding === undefined) throw new Error('no binding');
      patchBinding(binding.id, {});
      late = await save('Late');
    };
    const overtaken = await save('Overtaken');
    expect(late).toMatchObject({ ok: true });
    expect(overtaken).toMatchObject({
      ok: false,
      reason: 'publication_superseded',
    });
    expect(state.bindings[0]?.name).toBe('Late');
  });

  it('keeps a binding off when it is disabled while a change saves', async () => {
    const { bindingId } = await enable();
    computer.duringPublish = async () => {
      computer.duringPublish = null;
      await disableWorkflowWebhook(SETTINGS_USER, bindingId, deps);
    };
    const saved = await publishWorkflowWebhook(
      SETTINGS_USER,
      {
        bindingId,
        publicationKey: newId(),
        remoteId: REMOTE_ID,
        definitionRevision: '0123456789abcdef',
        config: { ...CONFIG, name: 'Renamed' },
        retainedFixed: [],
        consent: true,
      },
      deps,
    );
    expect(saved).toMatchObject({ ok: false, reason: 'binding_disabled' });
    expect(state.bindings[0]?.state).toBe('disabled');
    expect(computer.bindings.get(bindingId)?.enabled).toBe(false);
  });

  it('keeps a running run when its binding is disabled', async () => {
    const { bindingId, secret } = await enable();
    const run = runIdOf(await start(secret, bindingId, 'a'));
    await pass();
    await disableWorkflowWebhook(SETTINGS_USER, bindingId, deps);
    expect(requestOf(run).state).toBe('running');
    setExecution(run, {
      execution: 'success',
      outputs: { ok: true, values: { summary: 'x' } },
    });
    advance(5_000);
    await pass();
    expect(requestOf(run).state).toBe('succeeded');
  });

  it('answers available false while the feature is off', async () => {
    flagOn = false;
    expect(await readAccountWorkflowWebhooks(SETTINGS_USER, {}, deps)).toEqual({
      available: false,
      bindings: [],
      computers: [],
    });
  });
});

function requestTemplate(binding: BindingRecord): RequestRecord {
  return {
    id: BigInt(0),
    externalId: '',
    bindingId: binding.id,
    tokenId: 0,
    keyHash: '',
    fingerprint: '',
    bindingRevision: binding.revision ?? '',
    state: 'queued',
    queueReason: null,
    pauseReasons: [],
    sequence: 1,
    inputs: null,
    callbackUrl: null,
    deadlineAt: new Date(clock + 60 * 60_000),
    executionId: null,
    executionStatus: null,
    executionRevision: null,
    projectId: null,
    worktreeId: null,
    outputsState: 'pending',
    outputs: null,
    resultsExpiredAt: null,
    errorCode: null,
    errorMessage: null,
    startAttempts: 0,
    nextPollAt: null,
    startedAt: null,
    finishedAt: null,
    createdAt: now(),
  };
}
