// ---------------------------------------------------------------------------
// The workflow webhook store over Postgres (see `store.ts`).
//
// `withBinding` runs its body in one interactive transaction that first
// takes `pg_advisory_xact_lock` on the binding, so admission, the FIFO
// claim, the slot and every transition with its event are serialized per
// binding across web pods and workers, and released at commit or rollback.
// The partial unique index `workflow_webhook_requests_one_active_uq` backs
// the slot in the database itself: a second request in a slot-holding state
// for one binding fails to commit. Callback claims use
// `FOR UPDATE SKIP LOCKED`, so runners on other pods take other rows.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import {
  workflowWebhookDestinationSchema,
  workflowWebhookManifestSchema,
  workflowWebhookOutputMappingSchema,
  workflowWebhookWorkflowRefSchema,
  WORKFLOW_WEBHOOK_PAUSE_REASONS,
  WORKFLOW_WEBHOOK_RUN_STATES,
  WORKFLOW_WEBHOOK_QUEUE_REASONS,
  type WorkflowWebhookOutputsState,
} from '@canopy/protocol/workflow-webhooks';
import { WORKFLOW_WEBHOOK_BINDING_STATES } from '@canopy/protocol/settings/account-workflow-webhooks';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { WEBHOOK_TOKEN_EVALUATION_SELECT } from '@/lib/messaging-channels/webhook/tokens';
import type {
  BindingComputer,
  BindingPatch,
  BindingRecord,
  BindingTx,
  CallbackStatus,
  ClaimedEvent,
  Envelope,
  EventForDelivery,
  EventRecord,
  NewBinding,
  NewEvent,
  NewRequest,
  NewWorkflowToken,
  RequestPatch,
  RequestRecord,
  WorkflowTokenRow,
  WorkflowTokenView,
  WorkflowWebhookStore,
} from './store';

type Db = Prisma.TransactionClient;

const SLOT_STATES = [
  'starting',
  'running',
  'needs_approval',
  'waiting_for_input',
  'reconciling',
] as const;

const TOKEN_SELECT = {
  ...WEBHOOK_TOKEN_EVALUATION_SELECT,
  name: true,
  purpose: true,
  workflowBindingId: true,
  callbackKeyEnc: true,
  callbackKeyVersion: true,
} satisfies Prisma.ChannelWebhookTokenSelect;

type TokenPayload = Prisma.ChannelWebhookTokenGetPayload<{
  select: typeof TOKEN_SELECT;
}>;

function tokenRow(row: TokenPayload | null): WorkflowTokenRow | null {
  if (row === null) return null;
  return {
    ...row,
    purpose: row.purpose === 'workflow' ? 'workflow' : 'message',
  };
}

function envelope(
  enc: string | null,
  keyVersion: string | null,
): Envelope | null {
  return enc === null || keyVersion === null ? null : { enc, keyVersion };
}

type BindingRow = Prisma.WorkflowWebhookBindingGetPayload<object>;

const stateSchema = z.enum(WORKFLOW_WEBHOOK_BINDING_STATES);
const queueBusy = z.enum(['queue', 'reject']);
const queueOffline = z.enum(['refuse', 'wait']);

function bindingRecord(row: BindingRow): BindingRecord {
  const manifest = workflowWebhookManifestSchema.safeParse(row.manifest);
  return {
    id: row.id,
    externalId: row.externalId,
    userId: row.userId,
    agentRemoteIdentityId: row.agentRemoteIdentityId,
    creationKey: row.creationKey,
    pendingPublicationKey: row.pendingPublicationKey,
    name: row.name,
    state: stateSchema.catch('disabled').parse(row.state),
    workflowKey: row.workflowKey,
    workflowRef: workflowWebhookWorkflowRefSchema.parse(row.workflowRef),
    workflowName: row.workflowName,
    destination: workflowWebhookDestinationSchema.parse(row.destination),
    destinationLabel: row.destinationLabel,
    revision: row.revision,
    definitionRevision: row.definitionRevision,
    currentDefinitionRevision: row.currentDefinitionRevision,
    manifest: manifest.success ? manifest.data : null,
    outputs: workflowWebhookOutputMappingSchema.catch({}).parse(row.outputs),
    queue: {
      busy: queueBusy.catch('reject').parse(row.queueBusy),
      offline: queueOffline.catch('refuse').parse(row.queueOffline),
      deadlineMs: row.queueDeadlineMs,
    },
    pendingConfig: envelope(row.pendingConfigEnc, row.pendingConfigKeyVersion),
    publicationError: row.publicationError,
    activeRequestId: row.activeRequestId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function bindingData(
  patch: BindingPatch,
): Prisma.WorkflowWebhookBindingUncheckedUpdateInput {
  const data: Prisma.WorkflowWebhookBindingUncheckedUpdateInput = {};
  if (patch.pendingPublicationKey !== undefined)
    data.pendingPublicationKey = patch.pendingPublicationKey;
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.state !== undefined) data.state = patch.state;
  if (patch.workflowKey !== undefined) data.workflowKey = patch.workflowKey;
  if (patch.workflowRef !== undefined) data.workflowRef = patch.workflowRef;
  if (patch.workflowName !== undefined) data.workflowName = patch.workflowName;
  if (patch.destination !== undefined) data.destination = patch.destination;
  if (patch.destinationLabel !== undefined)
    data.destinationLabel = patch.destinationLabel;
  if (patch.revision !== undefined) data.revision = patch.revision;
  if (patch.definitionRevision !== undefined)
    data.definitionRevision = patch.definitionRevision;
  if (patch.currentDefinitionRevision !== undefined)
    data.currentDefinitionRevision = patch.currentDefinitionRevision;
  // A recorded manifest is only ever replaced, never cleared.
  if (patch.manifest !== undefined && patch.manifest !== null)
    data.manifest = patch.manifest;
  if (patch.outputs !== undefined) data.outputs = patch.outputs;
  if (patch.queue !== undefined) {
    data.queueBusy = patch.queue.busy;
    data.queueOffline = patch.queue.offline;
    data.queueDeadlineMs = patch.queue.deadlineMs;
  }
  if (patch.pendingConfig !== undefined) {
    data.pendingConfigEnc = patch.pendingConfig?.enc ?? null;
    data.pendingConfigKeyVersion = patch.pendingConfig?.keyVersion ?? null;
  }
  if (patch.publicationError !== undefined)
    data.publicationError = patch.publicationError;
  if (patch.activeRequestId !== undefined)
    data.activeRequestId = patch.activeRequestId;
  if (patch.agentRemoteIdentityId !== undefined)
    data.agentRemoteIdentityId = patch.agentRemoteIdentityId;
  if (patch.creationKey !== undefined) data.creationKey = patch.creationKey;
  return data;
}

type RequestRow = Prisma.WorkflowWebhookRequestGetPayload<object>;
const runState = z.enum(WORKFLOW_WEBHOOK_RUN_STATES);
const queueReason = z.enum(WORKFLOW_WEBHOOK_QUEUE_REASONS).nullable();
const pauseReasons = z.array(z.enum(WORKFLOW_WEBHOOK_PAUSE_REASONS));
const outputsState = z.enum(['pending', 'exported', 'none', 'failed']);

function requestRecord(row: RequestRow): RequestRecord {
  return {
    id: row.id,
    externalId: row.externalId,
    bindingId: row.bindingId,
    tokenId: row.tokenId,
    keyHash: row.keyHash,
    fingerprint: row.fingerprint,
    bindingRevision: row.bindingRevision,
    state: runState.catch('failed').parse(row.state),
    queueReason: queueReason.catch(null).parse(row.queueReason),
    pauseReasons: pauseReasons.catch([]).parse(row.pauseReasons),
    sequence: row.sequence,
    inputs: envelope(row.inputsEnc, row.inputsKeyVersion),
    callbackUrl: envelope(row.callbackUrlEnc, row.callbackUrlKeyVersion),
    deadlineAt: row.deadlineAt,
    executionId: row.executionId,
    executionStatus: row.executionStatus,
    // Stored as BIGINT (epoch milliseconds); a JS number holds it exactly.
    executionRevision:
      row.executionRevision === null ? null : Number(row.executionRevision),
    projectId: row.projectId,
    worktreeId: row.worktreeId,
    outputsState: outputsState
      .catch('none')
      .parse(row.outputsState) satisfies WorkflowWebhookOutputsState,
    outputs: envelope(row.outputsEnc, row.outputsKeyVersion),
    resultsExpiredAt: row.resultsExpiredAt,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    startAttempts: row.startAttempts,
    nextPollAt: row.nextPollAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
  };
}

function requestData(
  patch: RequestPatch,
): Prisma.WorkflowWebhookRequestUncheckedUpdateInput {
  const data: Prisma.WorkflowWebhookRequestUncheckedUpdateInput = {};
  const set = <K extends keyof RequestPatch>(
    key: K,
    apply: (value: NonNullable<RequestPatch[K]> | null) => void,
  ): void => {
    if (patch[key] !== undefined) apply(patch[key] ?? null);
  };
  set('bindingRevision', (v) => (data.bindingRevision = v ?? ''));
  set('state', (v) => (data.state = v ?? 'failed'));
  set('queueReason', (v) => (data.queueReason = v));
  set('pauseReasons', (v) => (data.pauseReasons = [...(v ?? [])]));
  set('sequence', (v) => (data.sequence = v ?? 0));
  set('inputs', (v) => {
    data.inputsEnc = v?.enc ?? null;
    data.inputsKeyVersion = v?.keyVersion ?? null;
  });
  set('callbackUrl', (v) => {
    data.callbackUrlEnc = v?.enc ?? null;
    data.callbackUrlKeyVersion = v?.keyVersion ?? null;
  });
  set('deadlineAt', (v) => {
    if (v !== null) data.deadlineAt = v;
  });
  set('executionId', (v) => (data.executionId = v));
  set('executionStatus', (v) => (data.executionStatus = v));
  set(
    'executionRevision',
    (v) => (data.executionRevision = v === null ? null : BigInt(v)),
  );
  set('projectId', (v) => (data.projectId = v));
  set('worktreeId', (v) => (data.worktreeId = v));
  set('outputsState', (v) => (data.outputsState = v ?? 'none'));
  set('outputs', (v) => {
    data.outputsEnc = v?.enc ?? null;
    data.outputsKeyVersion = v?.keyVersion ?? null;
  });
  set('resultsExpiredAt', (v) => (data.resultsExpiredAt = v));
  set('errorCode', (v) => (data.errorCode = v));
  set('errorMessage', (v) => (data.errorMessage = v));
  set('startAttempts', (v) => (data.startAttempts = v ?? 0));
  set('nextPollAt', (v) => (data.nextPollAt = v));
  set('startedAt', (v) => (data.startedAt = v));
  set('finishedAt', (v) => (data.finishedAt = v));
  return data;
}

type EventRow = Prisma.WorkflowWebhookEventGetPayload<object>;
const callbackStatus = z.enum(['none', 'pending', 'delivered', 'failed']);

function eventRecord(row: EventRow): EventRecord {
  return {
    id: row.id,
    externalId: row.externalId,
    requestId: row.requestId,
    sequence: row.sequence,
    type: row.type,
    body: envelope(row.bodyEnc, row.keyVersion),
    callbackStatus: callbackStatus.catch('failed').parse(row.callbackStatus),
    callbackAttempts: row.callbackAttempts,
    callbackNextAt: row.callbackNextAt,
    callbackClaimedTill: row.callbackClaimedTill,
    callbackLastError: row.callbackLastError,
    createdAt: row.createdAt,
  };
}

function bindingTx(db: Db, bindingId: number): BindingTx {
  return {
    binding: async () =>
      bindingRecord(
        await db.workflowWebhookBinding.findUniqueOrThrow({
          where: { id: bindingId },
        }),
      ),
    updateBinding: async (patch) =>
      bindingRecord(
        await db.workflowWebhookBinding.update({
          where: { id: bindingId },
          data: bindingData(patch),
        }),
      ),
    findRequestByKey: async (tokenId, keyHash) => {
      const row = await db.workflowWebhookRequest.findUnique({
        where: {
          tokenId_bindingId_keyHash: { tokenId, bindingId, keyHash },
        },
      });
      return row === null ? null : requestRecord(row);
    },
    countTokenRequestsSince: (tokenId, since) =>
      db.workflowWebhookRequest.count({
        where: { tokenId, createdAt: { gt: since } },
      }),
    countQueued: () =>
      db.workflowWebhookRequest.count({
        where: { bindingId, state: 'queued' },
      }),
    revokeTokens: async (at) =>
      (
        await db.channelWebhookToken.updateMany({
          where: { workflowBindingId: bindingId, revokedAt: null },
          data: { revokedAt: at },
        })
      ).count,
    queued: async (limit) =>
      (
        await db.workflowWebhookRequest.findMany({
          where: { bindingId, state: 'queued' },
          orderBy: { id: 'asc' },
          take: limit,
        })
      ).map(requestRecord),
    request: async (id) => {
      const row = await db.workflowWebhookRequest.findUnique({ where: { id } });
      return row === null || row.bindingId !== bindingId
        ? null
        : requestRecord(row);
    },
    insertRequest: async (data: NewRequest) =>
      requestRecord(
        await db.workflowWebhookRequest.create({
          data: {
            externalId: data.externalId,
            bindingId: data.bindingId,
            tokenId: data.tokenId,
            keyHash: data.keyHash,
            fingerprint: data.fingerprint,
            createdAt: data.createdAt,
            bindingRevision: data.bindingRevision,
            state: data.state,
            queueReason: data.queueReason,
            pauseReasons: [...data.pauseReasons],
            sequence: data.sequence,
            inputsEnc: data.inputs?.enc ?? null,
            inputsKeyVersion: data.inputs?.keyVersion ?? null,
            callbackUrlEnc: data.callbackUrl?.enc ?? null,
            callbackUrlKeyVersion: data.callbackUrl?.keyVersion ?? null,
            deadlineAt: data.deadlineAt,
            outputsState: data.outputsState,
            startAttempts: data.startAttempts,
            nextPollAt: data.nextPollAt,
          },
        }),
      ),
    updateRequest: async (id, patch) =>
      requestRecord(
        await db.workflowWebhookRequest.update({
          where: { id },
          data: requestData(patch),
        }),
      ),
    insertEvent: async (data: NewEvent) =>
      eventRecord(
        await db.workflowWebhookEvent.create({
          data: {
            externalId: data.externalId,
            requestId: data.requestId,
            sequence: data.sequence,
            type: data.type,
            bodyEnc: data.body?.enc ?? null,
            keyVersion: data.body?.keyVersion ?? null,
            callbackStatus: data.callbackStatus,
            callbackNextAt: data.callbackNextAt,
            createdAt: data.createdAt,
          },
        }),
      ),
  };
}

const ClaimedRowsSchema = z.array(
  z.object({
    id: z.bigint(),
    callback_attempts: z.number().int(),
    callback_claimed_till: z.date(),
  }),
);

const IdRowsSchema = z.array(z.object({ id: z.number().int() }));

export const PRISMA_WORKFLOW_WEBHOOK_STORE: WorkflowWebhookStore = {
  async loadTokenByHash(hash) {
    return tokenRow(
      await prisma.channelWebhookToken.findUnique({
        where: { tokenHash: hash },
        select: TOKEN_SELECT,
      }),
    );
  },
  async loadTokenById(id) {
    return tokenRow(
      await prisma.channelWebhookToken.findUnique({
        where: { id },
        select: TOKEN_SELECT,
      }),
    );
  },
  async markTokenUsed(id, now) {
    await prisma.channelWebhookToken.updateMany({
      where: { id, revokedAt: null },
      data: { lastUsedAt: now },
    });
  },

  async loadBindingByExternalId(externalId) {
    const row = await prisma.workflowWebhookBinding.findUnique({
      where: { externalId },
    });
    return row === null ? null : bindingRecord(row);
  },
  async loadBindingById(id) {
    const row = await prisma.workflowWebhookBinding.findUnique({
      where: { id },
    });
    return row === null ? null : bindingRecord(row);
  },
  async loadBindingComputer(bindingId): Promise<BindingComputer | null> {
    const row = await prisma.workflowWebhookBinding.findUnique({
      where: { id: bindingId },
      select: {
        userId: true,
        agentRemoteIdentity: {
          select: {
            userId: true,
            externalId: true,
            relayDeviceId: true,
            hostedPairedAt: true,
            hostedRemovalRequestedAt: true,
            hostedHostPublicKey: true,
            hostedDeviceName: true,
          },
        },
      },
    });
    if (row === null) return null;
    const identity = row.agentRemoteIdentity;
    return {
      remoteId: identity.externalId,
      relayDeviceId: identity.relayDeviceId,
      paired:
        identity.userId === row.userId &&
        identity.hostedPairedAt !== null &&
        identity.hostedRemovalRequestedAt === null &&
        identity.relayDeviceId !== null &&
        identity.hostedHostPublicKey !== null,
      name: identity.hostedDeviceName,
    };
  },
  async listBindingsForUser(userId, workflowKey) {
    return (
      await prisma.workflowWebhookBinding.findMany({
        where: {
          userId,
          ...(workflowKey === undefined ? {} : { workflowKey }),
        },
        orderBy: { createdAt: 'desc' },
      })
    ).map(bindingRecord);
  },
  async findBindingByCreationKey(userId, creationKey) {
    const row = await prisma.workflowWebhookBinding.findUnique({
      where: { userId_creationKey: { userId, creationKey } },
    });
    return row === null ? null : bindingRecord(row);
  },
  async createBinding(data: NewBinding, max) {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`workflow-webhook-bindings:${data.userId}`}, 0))`;
      // A retry of one setup finds the binding it made.
      const existing = await tx.workflowWebhookBinding.findUnique({
        where: {
          userId_creationKey: {
            userId: data.userId,
            creationKey: data.creationKey,
          },
        },
      });
      if (existing !== null) return bindingRecord(existing);
      // Disabled bindings don't hold a place, up to a ceiling of all rows.
      const [live, all] = await Promise.all([
        tx.workflowWebhookBinding.count({
          where: { userId: data.userId, state: { not: 'disabled' } },
        }),
        tx.workflowWebhookBinding.count({ where: { userId: data.userId } }),
      ]);
      if (live >= max || all >= max * 4) return null;
      return bindingRecord(
        await tx.workflowWebhookBinding.create({
          data: {
            externalId: data.externalId,
            userId: data.userId,
            agentRemoteIdentityId: data.agentRemoteIdentityId,
            creationKey: data.creationKey,
            pendingPublicationKey: data.pendingPublicationKey,
            name: data.name,
            state: 'pending',
            workflowKey: data.workflowKey,
            workflowRef: data.workflowRef,
            destination: data.destination,
            outputs: data.outputs,
            queueBusy: data.queue.busy,
            queueOffline: data.queue.offline,
            queueDeadlineMs: data.queue.deadlineMs,
            pendingConfigEnc: data.pendingConfig.enc,
            pendingConfigKeyVersion: data.pendingConfig.keyVersion,
          },
        }),
      );
    });
  },
  async updateBinding(id, patch) {
    return bindingRecord(
      await prisma.workflowWebhookBinding.update({
        where: { id },
        data: bindingData(patch),
      }),
    );
  },

  async listActiveTokensForBinding(
    bindingId,
  ): Promise<readonly WorkflowTokenView[]> {
    return prisma.channelWebhookToken.findMany({
      where: {
        workflowBindingId: bindingId,
        revokedAt: null,
        purpose: 'workflow',
      },
      orderBy: { createdAt: 'desc' },
      select: {
        externalId: true,
        name: true,
        lastUsedAt: true,
        createdAt: true,
      },
    });
  },
  async createWorkflowToken(data: NewWorkflowToken, max) {
    return prisma.$transaction(async (tx) => {
      // The binding's own lock first, the one Disable holds, then the
      // token count's.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`workflow-webhook-binding:${data.bindingId}`}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`workflow-webhook-tokens:${data.bindingId}`}, 0))`;
      const binding = await tx.workflowWebhookBinding.findUnique({
        where: { id: data.bindingId },
        select: { state: true },
      });
      if (binding?.state !== 'enabled') return 'not_enabled' as const;
      const active = await tx.channelWebhookToken.count({
        where: { workflowBindingId: data.bindingId, revokedAt: null },
      });
      if (active >= max) return 'too_many' as const;
      return tx.channelWebhookToken.create({
        data: {
          externalId: data.externalId,
          userId: data.userId,
          agentRemoteIdentityId: data.agentRemoteIdentityId,
          name: data.name,
          tokenHash: data.tokenHash,
          callbackKeyEnc: data.callbackKey.enc,
          callbackKeyVersion: data.callbackKey.keyVersion,
          purpose: 'workflow',
          workflowBindingId: data.bindingId,
        },
        select: {
          externalId: true,
          name: true,
          lastUsedAt: true,
          createdAt: true,
        },
      });
    });
  },
  async listRecentRequests(bindingId, limit) {
    return (
      await prisma.workflowWebhookRequest.findMany({
        where: { bindingId },
        orderBy: { id: 'desc' },
        take: limit,
      })
    ).map(requestRecord);
  },

  async loadRequestByExternalId(externalId) {
    const row = await prisma.workflowWebhookRequest.findUnique({
      where: { externalId },
    });
    return row === null ? null : requestRecord(row);
  },
  async loadRequestByKey(tokenId, bindingId, keyHash) {
    const row = await prisma.workflowWebhookRequest.findUnique({
      where: { tokenId_bindingId_keyHash: { tokenId, bindingId, keyHash } },
    });
    return row === null ? null : requestRecord(row);
  },
  async listEventsForRequest(requestId) {
    return (
      await prisma.workflowWebhookEvent.findMany({
        where: { requestId },
        orderBy: { sequence: 'asc' },
      })
    ).map((row) => {
      const { body: _body, ...rest } = eventRecord(row);
      return rest;
    });
  },
  async withBinding(bindingId, fn) {
    return prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`workflow-webhook-binding:${bindingId}`}, 0))`;
        return fn(bindingTx(tx, bindingId));
      },
      { timeout: 15_000, maxWait: 10_000 },
    );
  },
  async bindingsWithWork(now, limit) {
    const { Prisma } = await import('../../../generated/client');
    // Due work only, least recently served first, so every binding rotates
    // in: an active run whose status read is due, or a queue whose slot is
    // free, ranked by its head (the dispatcher stamps a head it checked but
    // couldn't start, so a queue behind an offline computer goes to the
    // back without waiting longer). A queue behind an active run waits for
    // that run.
    const slotStates = Prisma.join([...SLOT_STATES]);
    const rows = IdRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT due."binding_id" AS "id"
          FROM (
            SELECT r."binding_id", COALESCE(r."next_poll_at", r."created_at") AS "due_at"
              FROM "workflow_webhook_requests" AS r
             WHERE r."state" IN (${slotStates})
               AND (r."next_poll_at" IS NULL OR r."next_poll_at" <= ${now})
            UNION ALL
            -- Parenthesized: unwrapped, this ORDER BY would apply to the
            -- whole UNION, where q isn't in scope.
            (SELECT DISTINCT ON (q."binding_id")
                    q."binding_id", COALESCE(q."next_poll_at", q."created_at") AS "due_at"
               FROM "workflow_webhook_requests" AS q
              WHERE q."state" = 'queued'
                AND NOT EXISTS (
                      SELECT 1 FROM "workflow_webhook_requests" AS s
                       WHERE s."binding_id" = q."binding_id"
                         AND s."state" IN (${slotStates}))
              ORDER BY q."binding_id", q."id")
          ) AS due
         GROUP BY due."binding_id"
         ORDER BY MIN(due."due_at") ASC
         LIMIT ${limit}
      `),
    );
    return rows.map((row) => row.id);
  },

  async claimDueEvents(now, leaseTill, maxAttempts, limit) {
    const { Prisma } = await import('../../../generated/client');
    const rows = ClaimedRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        UPDATE "workflow_webhook_events" AS e
           SET "callback_claimed_till" = ${leaseTill},
               "callback_attempts" = e."callback_attempts" + 1,
               "updated_at" = ${now}
         WHERE e."id" IN (
           SELECT "id" FROM "workflow_webhook_events"
            WHERE "callback_status" = 'pending'
              AND "callback_next_at" <= ${now}
              AND ("callback_claimed_till" IS NULL OR "callback_claimed_till" <= ${now})
              AND "callback_attempts" < ${maxAttempts}
            ORDER BY "callback_next_at"
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED
         )
        RETURNING e."id", e."callback_attempts", e."callback_claimed_till"
      `),
    );
    return rows.map(
      (row): ClaimedEvent => ({
        id: row.id,
        attempts: row.callback_attempts,
        lease: row.callback_claimed_till,
      }),
    );
  },
  async loadEventForDelivery(id): Promise<EventForDelivery | null> {
    const row = await prisma.workflowWebhookEvent.findUnique({
      where: { id },
      include: {
        request: {
          select: {
            externalId: true,
            callbackUrlEnc: true,
            callbackUrlKeyVersion: true,
            token: { select: TOKEN_SELECT },
          },
        },
      },
    });
    if (row === null) return null;
    const { request, ...event } = row;
    return {
      event: eventRecord(event),
      request: {
        externalId: request.externalId,
        callbackUrl: envelope(
          request.callbackUrlEnc,
          request.callbackUrlKeyVersion,
        ),
      },
      token: tokenRow(request.token),
    };
  },
  async settleEvent(claim, patch) {
    const { count } = await prisma.workflowWebhookEvent.updateMany({
      where: {
        id: claim.id,
        callbackAttempts: claim.attempts,
        callbackClaimedTill: claim.lease,
      },
      data: {
        ...(patch.callbackStatus === undefined
          ? {}
          : { callbackStatus: patch.callbackStatus satisfies CallbackStatus }),
        ...(patch.callbackNextAt === undefined
          ? {}
          : { callbackNextAt: patch.callbackNextAt }),
        callbackClaimedTill: null,
        callbackLastError: patch.callbackLastError,
      },
    });
    return count === 1;
  },
  async failAbandonedEvents(now, maxAttempts) {
    const { count } = await prisma.workflowWebhookEvent.updateMany({
      where: {
        callbackStatus: 'pending',
        callbackAttempts: { gte: maxAttempts },
        OR: [
          { callbackClaimedTill: null },
          { callbackClaimedTill: { lte: now } },
        ],
      },
      data: {
        callbackStatus: 'failed',
        callbackClaimedTill: null,
        callbackLastError: 'lease_expired',
      },
    });
    return count;
  },

  async expireResults(cutoff, now, limit) {
    // A settled run's callback URL goes once no delivery is pending, also
    // for runs whose results expired while a delivery still was. Batched
    // like the rest of the pass.
    const spent = await prisma.workflowWebhookRequest.findMany({
      where: {
        finishedAt: { lt: cutoff },
        callbackUrlEnc: { not: null },
        events: { none: { callbackStatus: 'pending' } },
      },
      select: { id: true },
      orderBy: { finishedAt: 'asc' },
      take: limit,
    });
    if (spent.length > 0)
      await prisma.workflowWebhookRequest.updateMany({
        where: { id: { in: spent.map((row) => row.id) } },
        data: { callbackUrlEnc: null, callbackUrlKeyVersion: null },
      });
    const rows = await prisma.workflowWebhookRequest.findMany({
      where: { finishedAt: { lt: cutoff }, resultsExpiredAt: null },
      select: { id: true },
      orderBy: { finishedAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const ids = rows.map((row) => row.id);
    await prisma.$transaction([
      prisma.workflowWebhookEvent.updateMany({
        where: { requestId: { in: ids }, NOT: { callbackStatus: 'pending' } },
        data: { bodyEnc: null, keyVersion: null },
      }),
      prisma.workflowWebhookRequest.updateMany({
        where: { id: { in: ids } },
        data: {
          outputsEnc: null,
          outputsKeyVersion: null,
          inputsEnc: null,
          inputsKeyVersion: null,
          resultsExpiredAt: now,
        },
      }),
    ]);
    return rows.length;
  },
  async listAbandonedSetups(cutoff, limit) {
    return (
      await prisma.workflowWebhookBinding.findMany({
        where: { state: 'pending', revision: null, updatedAt: { lt: cutoff } },
        orderBy: { updatedAt: 'asc' },
        take: limit,
      })
    ).map(bindingRecord);
  },
  async deleteAbandonedSetups(ids) {
    if (ids.length === 0) return 0;
    const { count } = await prisma.workflowWebhookBinding.deleteMany({
      where: { id: { in: [...ids] }, state: 'pending', revision: null },
    });
    return count;
  },
  async deleteTombstones(acceptedBefore, settledBefore, limit) {
    const rows = await prisma.workflowWebhookRequest.findMany({
      where: {
        createdAt: { lt: acceptedBefore },
        finishedAt: { lt: settledBefore },
        events: { none: { callbackStatus: 'pending' } },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const { count } = await prisma.workflowWebhookRequest.deleteMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    return count;
  },
};

export type { BindingRow, RequestRow, TokenPayload };
