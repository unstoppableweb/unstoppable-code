import { prisma } from '@/lib/prisma';
import type { SharedMultiRepoCreationOptions } from './shared-multi-repo-org-projects';
import {
  isOpaqueLocalWorkspaceId,
  LOCAL_WORKSPACE_ID_ERROR,
} from './local-workspace-id';
import { createHash } from 'node:crypto';
import {
  ORG_PROJECT_CLAIM_CONFLICT_REASONS,
  type ClaimOrgProjectInstanceRequest,
  type ClaimOrgProjectInstanceResponse,
  type CompleteOrgProjectInstanceRequest,
  type OrgProjectClaimConflictReason,
  type OrgProjectInstanceView,
} from '@canopy/protocol/org-projects';
import type { Prisma } from '../../../generated/client';
import { isUuid } from '@/lib/uuid';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import {
  settleCheckoutReturnedToPersonal,
  settleCompletedCheckoutMove,
} from './project-identity/checkout-moves';
import { refuseOwnPersonalRedirect } from './project-identity/duplicates';
import {
  currentProjectEventCursor,
  recordProjectLifecycleEvent,
} from './project-identity/lifecycle-events';
import { loadOrgProjectSummary } from './tracked-workspace-service';
import { runSerializableWrite } from './serializable';
import { writeAudit } from './tracked-workspace-mutations';
import { resolveTrackedWorkspaceAccess } from './tracked-workspace-authorizer';
import {
  applyCheckoutTakeover,
  findCheckoutTakeoverForClaim,
  isReleasedLocalWorkspaceId,
  returnLocalCheckoutToPersonal,
} from './local-checkout-binding';

/**
 * Per-member materialization records (CAN-2942, part 2; plan chapter 05
 * "Materialization state machine"). A claim is idempotent per actor and key:
 * the same request replays its original outcome, a different body under the
 * same key is a 409. Completion carries the fencing generation the claim
 * handed out so a stale desktop attempt cannot finish a newer claim.
 */

/**
 * At most 32 non-DETACHED instances per actor across administrator-created
 * organization projects and Personal projects. Member-owned definitions have
 * their own definition cap and do not consume this budget. Replays and joins
 * do not grow the active set, while reclaiming a detached instance consumes a
 * slot.
 */
export const MAX_ACTIVE_INSTANCES_PER_ACTOR = 32;

/**
 * Bound durable device setups per actor and project across every state,
 * including DETACHED. Count inside the serializable transaction only for new
 * rows so claim/detach cycles cannot grow the instance set without limit;
 * reclaiming an existing device row does not consume another slot.
 */
export const MAX_INSTANCES_PER_ACTOR_PER_PROJECT = 128;

/**
 * Bound durable receipts for fresh keys joining one canonical claim. Counting
 * and creating inside the serializable transaction enforces the cap even for
 * concurrent joins; replaying an existing key does not consume another receipt.
 */
export const MAX_CLAIM_ALIAS_RECEIPTS_PER_OPERATION = 16;

const CLAIM_LEASE_MS = 15 * 60 * 1000;

async function countBudgetedActiveInstances(
  tx: Prisma.TransactionClient,
  actorUserId: number,
  excludedInstanceId?: number,
): Promise<number> {
  return tx.workspaceInstance.count({
    where: {
      actorUserId,
      state: { not: 'DETACHED' },
      trackedWorkspace: { purpose: 'PROJECT', source: { not: 'MEMBER' } },
      ...(excludedInstanceId === undefined
        ? {}
        : { id: { not: excludedInstanceId } }),
    },
  });
}

function invalid(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(400, message, 'invalid_request');
}

function conflict(
  message: string,
  reason?: OrgProjectClaimConflictReason,
): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(409, message, 'conflict', reason);
}

function requestDigest(input: Record<string, string | number>): string {
  const canonical = JSON.stringify(
    Object.keys(input)
      .sort()
      .map((key) => [key, input[key]]),
  );
  return createHash('sha256').update(canonical).digest('hex');
}

export interface ClaimInstanceOptions extends SharedMultiRepoCreationOptions {
  /**
   * Claim only the caller's Personal projects: a desktop bound through cloud
   * project identity (CAN-5189) outside the organization projects rollout.
   */
  personalOnly?: boolean;
}

/**
 * A claim's own receipt, or the canonical claim an alias receipt joined;
 * `reread` reads even a canonical receipt again, for a current state.
 */
async function canonicalClaim<
  T extends { id: number; canonicalOperationId: number | null },
>(client: Prisma.TransactionClient, receipt: T, reread = false) {
  return receipt.canonicalOperationId || reread
    ? client.workspaceOperation.findUnique({
        where: { id: receipt.canonicalOperationId ?? receipt.id },
        include: {
          instance: {
            select: { externalId: true, state: true, bindingGeneration: true },
          },
        },
      })
    : receipt;
}

export async function claimInstance(
  actor: { id: number },
  trackedWorkspaceExternalId: string,
  request: ClaimOrgProjectInstanceRequest,
  options: ClaimInstanceOptions = {},
): Promise<ClaimOrgProjectInstanceResponse> {
  if (
    typeof request.idempotencyKey !== 'string' ||
    request.idempotencyKey.length === 0 ||
    request.idempotencyKey.length > 128
  ) {
    throw invalid('idempotencyKey must be 1 to 128 characters');
  }
  if (typeof request.deviceId !== 'string' || !isUuid(request.deviceId)) {
    throw invalid('deviceId must be a UUID');
  }
  if (
    !Number.isSafeInteger(request.installationGeneration) ||
    request.installationGeneration < 0 ||
    request.installationGeneration > 2147483647
  ) {
    throw invalid('installationGeneration must be a non-negative integer');
  }
  if (!isOpaqueLocalWorkspaceId(request.localWorkspaceId)) {
    throw invalid(LOCAL_WORKSPACE_ID_ERROR);
  }
  const reclaim = request.reclaim;
  if (
    reclaim !== undefined &&
    (!isUuid(reclaim.instanceId) ||
      !isUuid(reclaim.operationId) ||
      !Number.isSafeInteger(reclaim.fencingGeneration) ||
      reclaim.fencingGeneration < 0)
  ) {
    throw invalid(
      'reclaim must name an instance, operation and fencing generation',
    );
  }
  // The reclaim target is part of the request only when present, so every
  // digest an older desktop stored still matches its own replays.
  const digest = requestDigest({
    project: trackedWorkspaceExternalId,
    deviceId: request.deviceId,
    installationGeneration: request.installationGeneration,
    localWorkspaceId: request.localWorkspaceId,
    ...(request.expectedDefinitionRevision === undefined
      ? {}
      : { expectedDefinitionRevision: request.expectedDefinitionRevision }),
    ...(request.materializationVersion === undefined
      ? {}
      : { materializationVersion: request.materializationVersion }),
    ...(reclaim === undefined
      ? {}
      : {
          reclaimInstanceId: reclaim.instanceId,
          reclaimOperationId: reclaim.operationId,
          reclaimFencingGeneration: reclaim.fencingGeneration,
        }),
  });

  const knownReceipt =
    request.materializationVersion === 1
      ? await prisma.workspaceOperation.findUnique({
          where: {
            actorUserId_idempotencyKey: {
              actorUserId: actor.id,
              idempotencyKey: request.idempotencyKey,
            },
          },
          select: { id: true },
        })
      : null;
  const setupVerification =
    request.materializationVersion === 1 && !knownReceipt
      ? await (
          await import('./shared-multi-repo-org-projects')
        ).verifySharedMultiRepoSetup(
          actor,
          trackedWorkspaceExternalId,
          request.expectedDefinitionRevision,
          options,
        )
      : null;
  // Every check a claim makes before it reads its replay, shared by the plain
  // read fast path below and the SERIALIZABLE path, so neither skips one.
  const prepare = async (client: Prisma.TransactionClient) => {
    await refuseOwnPersonalRedirect(client, actor, trackedWorkspaceExternalId);
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      trackedWorkspaceExternalId,
      'USE',
      client,
    );
    if (!access.ok) {
      throw trackedWorkspaceNotFound();
    }
    if (options.personalOnly === true && access.workspace.ownerType !== 'USER')
      throw trackedWorkspaceNotFound();

    // Personal definitions also default to ORGANIZATION visibility; only an
    // organization's own shared multi-repository project takes this path.
    const sharedMulti =
      access.workspace.ownerType === 'ORGANIZATION' &&
      access.workspace.topology === 'MULTI_REPO' &&
      access.workspace.visibility === 'ORGANIZATION';
    if (
      sharedMulti &&
      (request.materializationVersion !== 1 ||
        !Number.isSafeInteger(request.expectedDefinitionRevision) ||
        request.expectedDefinitionRevision !== access.workspace.revision)
    )
      throw new TrackedWorkspaceServiceError(
        409,
        'Refresh the complete project definition before setup',
        'stale_selection',
      );
    const respond = async (
      response: ClaimOrgProjectInstanceResponse,
      readCursor?: string,
    ): Promise<ClaimOrgProjectInstanceResponse> => {
      const eventsCursor =
        readCursor ??
        (await currentProjectEventCursor(client, access.workspace.id));
      return sharedMulti
        ? {
            ...response,
            eventsCursor,
            definitionRevision: access.workspace.revision,
            project: await loadOrgProjectSummary(
              client,
              access.workspace.id,
              actor.id,
              access.capabilities.administer,
              access.capabilities.manageCloud,
              request.deviceId,
            ),
          }
        : { ...response, eventsCursor };
    };
    const existingOperation = await client.workspaceOperation.findUnique({
      where: {
        actorUserId_idempotencyKey: {
          actorUserId: actor.id,
          idempotencyKey: request.idempotencyKey,
        },
      },
      include: {
        instance: {
          select: { externalId: true, state: true, bindingGeneration: true },
        },
      },
    });
    return { access, sharedMulti, respond, existingOperation };
  };
  // A device re-claiming the setup it already finished (desktops do on every
  // listing) gets its original answer from plain reads, as
  // ensureOrganizationDefaultChats does; any other claim takes the
  // SERIALIZABLE path below (CAN-6096).
  const settled = await prepare(prisma);
  if (
    settled.existingOperation &&
    !settled.sharedMulti &&
    settled.existingOperation.requestDigest === digest
  ) {
    // Outside a transaction the cursor is read before the state it answers
    // with, so a detach committed in between lands after the cursor and the
    // desktop replays it.
    const eventsCursor = await currentProjectEventCursor(
      prisma,
      settled.access.workspace.id,
    );
    const operation = await canonicalClaim(
      prisma,
      settled.existingOperation,
      true,
    );
    if (
      operation?.instance &&
      operation.state === 'SUCCEEDED' &&
      operation.instance.state === 'READY' &&
      operation.fencingGeneration === operation.instance.bindingGeneration
    )
      return settled.respond(
        {
          instanceId: operation.instance.externalId,
          operationId: operation.externalId,
          fencingGeneration: operation.fencingGeneration,
          state: operation.instance.state,
        },
        eventsCursor,
      );
  }
  // A competing first claim may win the instance unique key; retry to join it.
  return runSerializableWrite(
    async (tx) => {
      const { access, sharedMulti, respond, existingOperation } =
        await prepare(tx);
      if (sharedMulti && !existingOperation) {
        if (!setupVerification || access.workspace.ownerOrganizationId === null)
          throw conflict(
            'Setup verification must be retried with the same key',
          );
        await (
          await import('./shared-multi-repo-org-projects')
        ).recheckSharedMultiRepoSetup(
          tx,
          trackedWorkspaceExternalId,
          access.workspace.ownerOrganizationId,
          setupVerification,
        );
      }
      if (existingOperation) {
        if (existingOperation.requestDigest !== digest) {
          throw conflict(
            'This idempotency key was already used for a different request',
            ORG_PROJECT_CLAIM_CONFLICT_REASONS.idempotencyMismatch,
          );
        }
        const operation = await canonicalClaim(tx, existingOperation);
        if (!operation?.instance) {
          throw conflict('The original claim did not produce an instance');
        }
        const expiredPending =
          operation.state === 'PENDING' &&
          (operation.leaseExpiresAt === null ||
            operation.leaseExpiresAt <= new Date());
        if (
          operation.state === 'CANCELLED' ||
          operation.state === 'FAILED' ||
          operation.instance.state === 'DETACHED' ||
          operation.instance.state === 'ACCESS_REVOKED' ||
          operation.fencingGeneration !==
            operation.instance.bindingGeneration ||
          (expiredPending &&
            access.workspace.purpose !== 'DEFAULT_CHATS' &&
            access.workspace.source !== 'MEMBER' &&
            reclaim === undefined)
        ) {
          throw conflict(
            'The original claim is no longer valid; start a new claim',
            ORG_PROJECT_CLAIM_CONFLICT_REASONS.claimInvalid,
          );
        }
        if (expiredPending) {
          // Default Chats and member projects use deterministic local ids and
          // stable claim keys per installation. Renewing that exact
          // digest/fence lets a crash resume without an alias attempt. A
          // reclaim's own key is renewed for the same reason: its answer may
          // have been lost, and the checks above have just confirmed it is
          // still the instance's current claim, so a replay must not read as
          // a supersede.
          await tx.workspaceOperation.update({
            where: { id: operation.id },
            data: { leaseExpiresAt: new Date(Date.now() + CLAIM_LEASE_MS) },
          });
        }
        return respond({
          instanceId: operation.instance.externalId,
          operationId: operation.externalId,
          fencingGeneration: operation.fencingGeneration,
          state: operation.instance.state,
        });
      }

      const existingInstance = await tx.workspaceInstance.findUnique({
        where: {
          trackedWorkspaceId_actorUserId_deviceId_installationGeneration: {
            trackedWorkspaceId: access.workspace.id,
            actorUserId: actor.id,
            deviceId: request.deviceId,
            installationGeneration: request.installationGeneration,
          },
        },
        select: {
          id: true,
          externalId: true,
          state: true,
          bindingGeneration: true,
          localWorkspaceId: true,
        },
      });
      if (reclaim !== undefined) {
        const reclaimed = await reclaimExpiredClaim(tx, {
          actorUserId: actor.id,
          trackedWorkspaceId: access.workspace.id,
          organizationId: access.workspace.ownerOrganizationId,
          instance: existingInstance,
          target: reclaim,
          localWorkspaceId: request.localWorkspaceId,
          idempotencyKey: request.idempotencyKey,
          digest,
        });
        if (sharedMulti)
          await tx.workspaceOperation.updateMany({
            where: { externalId: reclaimed.operationId },
            data: { definitionRevision: access.workspace.revision },
          });
        return respond(reclaimed);
      }
      // Converting a Personal checkout in place (CAN-3415) takes it over from
      // the member's Personal catalog registration (CAN-3417).
      const checkout = {
        actorUserId: actor.id,
        deviceId: request.deviceId,
        installationGeneration: request.installationGeneration,
        localWorkspaceId: request.localWorkspaceId,
      };
      const takeover = await findCheckoutTakeoverForClaim(
        tx,
        checkout,
        access.workspace.id,
      );
      if (!existingInstance || existingInstance.state === 'DETACHED') {
        if (
          access.workspace.purpose !== 'DEFAULT_CHATS' &&
          access.workspace.source !== 'MEMBER'
        ) {
          // Default Chats and MEMBER definitions neither consume nor enforce
          // the shared active-instance budget. The live Personal binding this
          // claim takes over also does not stay active.
          const activeCount = await countBudgetedActiveInstances(
            tx,
            actor.id,
            takeover?.live ? takeover.instanceId : undefined,
          );
          if (activeCount >= MAX_ACTIVE_INSTANCES_PER_ACTOR) {
            throw conflict(
              'Active instance limit reached',
              ORG_PROJECT_CLAIM_CONFLICT_REASONS.instanceLimit,
            );
          }
        }
      }
      if (!existingInstance) {
        const instanceCount = await tx.workspaceInstance.count({
          where: {
            trackedWorkspaceId: access.workspace.id,
            actorUserId: actor.id,
          },
        });
        if (instanceCount >= MAX_INSTANCES_PER_ACTOR_PER_PROJECT) {
          throw conflict(
            'Too many device setups recorded for this project; detach and reuse an existing device or contact support',
            ORG_PROJECT_CLAIM_CONFLICT_REASONS.projectInstanceLimit,
          );
        }
      }
      if (existingInstance) {
        const active = await tx.workspaceOperation.findFirst({
          where: {
            instanceId: existingInstance.id,
            type: 'CLAIM_INSTANCE',
            canonicalOperationId: null,
            fencingGeneration: existingInstance.bindingGeneration,
          },
          orderBy: { id: 'desc' },
        });
        if (
          existingInstance.state !== 'DETACHED' &&
          active &&
          ((active.state === 'PENDING' &&
            active.leaseExpiresAt !== null &&
            active.leaseExpiresAt > new Date()) ||
            (existingInstance.state === 'READY' &&
              active.state === 'SUCCEEDED'))
        ) {
          if (existingInstance.state === 'ACCESS_REVOKED')
            throw conflict('This device already has a different active setup');
          if (existingInstance.localWorkspaceId !== request.localWorkspaceId)
            throw conflict(
              'This device already has a different active setup',
              ORG_PROJECT_CLAIM_CONFLICT_REASONS.checkoutConflict,
            );
          const aliasCount = await tx.workspaceOperation.count({
            where: { canonicalOperationId: active.id },
          });
          if (aliasCount >= MAX_CLAIM_ALIAS_RECEIPTS_PER_OPERATION) {
            throw conflict(
              'Too many claim attempts for this setup; reuse the original idempotency key or detach',
              ORG_PROJECT_CLAIM_CONFLICT_REASONS.claimAliasLimit,
            );
          }
          // Persist an alias receipt so the joined key retains its own digest;
          // lifecycle state and replay outcomes belong to the canonical operation.
          await tx.workspaceOperation.create({
            data: {
              actorUserId: actor.id,
              trackedWorkspaceId: access.workspace.id,
              instanceId: existingInstance.id,
              type: 'CLAIM_INSTANCE',
              idempotencyKey: request.idempotencyKey,
              requestDigest: digest,
              fencingGeneration: active.fencingGeneration,
              state: 'SUCCEEDED',
              leaseExpiresAt: null,
              canonicalOperationId: active.id,
            },
          });
          return respond({
            instanceId: existingInstance.externalId,
            operationId: active.externalId,
            fencingGeneration: active.fencingGeneration,
            state: existingInstance.state,
          });
        }
        // A Personal catalog registration, or a merge that revived this
        // installation's released row, binds the checkout READY without a
        // claim. The same checkout claiming it adopts that binding at its
        // generation instead of being told to detach it.
        if (
          existingInstance.state === 'READY' &&
          active === null &&
          existingInstance.localWorkspaceId === request.localWorkspaceId
        ) {
          const adopted = await tx.workspaceOperation.create({
            data: {
              actorUserId: actor.id,
              trackedWorkspaceId: access.workspace.id,
              instanceId: existingInstance.id,
              type: 'CLAIM_INSTANCE',
              ...(sharedMulti
                ? { definitionRevision: access.workspace.revision }
                : {}),
              idempotencyKey: request.idempotencyKey,
              requestDigest: digest,
              fencingGeneration: existingInstance.bindingGeneration,
              state: 'SUCCEEDED',
              leaseExpiresAt: null,
            },
            select: { externalId: true },
          });
          return respond({
            instanceId: existingInstance.externalId,
            operationId: adopted.externalId,
            fencingGeneration: existingInstance.bindingGeneration,
            state: existingInstance.state,
          });
        }
        if (existingInstance.state === 'READY') {
          throw conflict(
            'Detach the existing ready instance before setting it up again',
            existingInstance.localWorkspaceId === request.localWorkspaceId
              ? undefined
              : ORG_PROJECT_CLAIM_CONFLICT_REASONS.checkoutConflict,
          );
        }
        await cancelPendingOperations(tx, existingInstance.id);
      }
      // A retry that binds another checkout releases the previous one, which
      // returns to the Personal registration it was taken from, as detach does.
      if (
        existingInstance &&
        existingInstance.localWorkspaceId !== request.localWorkspaceId &&
        !isReleasedLocalWorkspaceId(existingInstance.localWorkspaceId)
      ) {
        const returnedTo = await returnLocalCheckoutToPersonal(
          tx,
          { ...checkout, localWorkspaceId: existingInstance.localWorkspaceId },
          {
            instanceId: existingInstance.id,
            trackedWorkspaceId: access.workspace.id,
          },
        );
        if (returnedTo !== null)
          await settleCheckoutReturnedToPersonal(tx, {
            actorUserId: actor.id,
            from: {
              id: access.workspace.id,
              externalId: access.workspace.externalId,
            },
            personalTrackedWorkspaceId: returnedTo,
            at: new Date(),
          });
      }
      await applyCheckoutTakeover(tx, takeover);
      const instance = existingInstance
        ? await tx.workspaceInstance.update({
            where: { id: existingInstance.id },
            data: {
              state: 'CLAIMED',
              bindingGeneration: { increment: 1 },
              localWorkspaceId: request.localWorkspaceId,
              readyAt: null,
              detachedAt: null,
            },
            select: {
              id: true,
              externalId: true,
              state: true,
              bindingGeneration: true,
            },
          })
        : await tx.workspaceInstance.create({
            data: {
              trackedWorkspaceId: access.workspace.id,
              actorUserId: actor.id,
              deviceId: request.deviceId,
              installationGeneration: request.installationGeneration,
              bindingGeneration: 1,
              localWorkspaceId: request.localWorkspaceId,
              location: 'LOCAL',
            },
            select: {
              id: true,
              externalId: true,
              state: true,
              bindingGeneration: true,
            },
          });
      const operation = await tx.workspaceOperation.create({
        data: {
          actorUserId: actor.id,
          trackedWorkspaceId: access.workspace.id,
          instanceId: instance.id,
          type: 'CLAIM_INSTANCE',
          ...(sharedMulti
            ? { definitionRevision: access.workspace.revision }
            : {}),
          idempotencyKey: request.idempotencyKey,
          requestDigest: digest,
          fencingGeneration: instance.bindingGeneration,
          leaseExpiresAt: new Date(Date.now() + CLAIM_LEASE_MS),
        },
        select: { externalId: true },
      });
      await writeAudit(tx, {
        organizationId: access.workspace.ownerOrganizationId,
        trackedWorkspaceId: access.workspace.id,
        actorUserId: actor.id,
        eventType: 'INSTANCE_CLAIMED',
        changedFields: ['instance'],
      });
      return respond({
        instanceId: instance.externalId,
        operationId: operation.externalId,
        fencingGeneration: instance.bindingGeneration,
        state: instance.state,
      });
    },
    'Another setup of this project is in progress',
    { uniqueViolationRetries: 1 },
  );
}

/**
 * Replace this device's own lapsed claim (CAN-3129). The desktop promoted and
 * bound a checkout under the named claim, then its lease ran out before the
 * completion landed. Only that exact claim is replaced: the instance found for
 * this device and installation must be the one named, still CLAIMED, still at
 * the named fence and for the same local workspace, and the named operation
 * must be its current canonical claim, still pending. Anything else — a
 * detached or completed instance, a fence another claim moved on, another
 * device's or member's instance — is the server's 409, so a superseded setup
 * can never be taken back by asking again. Nothing here creates or revives an
 * instance, or joins a claim as an alias.
 */
async function reclaimExpiredClaim(
  tx: Prisma.TransactionClient,
  input: {
    actorUserId: number;
    trackedWorkspaceId: number;
    organizationId: number | null;
    instance: {
      id: number;
      externalId: string;
      state: OrgProjectInstanceView['state'];
      bindingGeneration: number;
      localWorkspaceId: string;
    } | null;
    target: NonNullable<ClaimOrgProjectInstanceRequest['reclaim']>;
    localWorkspaceId: string;
    idempotencyKey: string;
    digest: string;
  },
): Promise<ClaimOrgProjectInstanceResponse> {
  const { instance, target } = input;
  const superseded = (): TrackedWorkspaceServiceError =>
    conflict('A newer setup of this project superseded this attempt');
  if (
    instance === null ||
    instance.externalId !== target.instanceId ||
    instance.state !== 'CLAIMED' ||
    instance.bindingGeneration !== target.fencingGeneration ||
    instance.localWorkspaceId !== input.localWorkspaceId
  ) {
    throw superseded();
  }
  const previous = await tx.workspaceOperation.findFirst({
    where: {
      externalId: target.operationId,
      actorUserId: input.actorUserId,
      instanceId: instance.id,
      type: 'CLAIM_INSTANCE',
      canonicalOperationId: null,
    },
    select: {
      externalId: true,
      state: true,
      fencingGeneration: true,
      leaseExpiresAt: true,
    },
  });
  if (
    previous === null ||
    previous.state !== 'PENDING' ||
    previous.fencingGeneration !== instance.bindingGeneration
  ) {
    throw superseded();
  }
  const now = new Date();
  if (previous.leaseExpiresAt !== null && previous.leaseExpiresAt > now) {
    // Nothing lapsed: the named claim is still live, and completing it is
    // all that is left to do.
    return {
      instanceId: instance.externalId,
      operationId: previous.externalId,
      fencingGeneration: previous.fencingGeneration,
      state: instance.state,
    };
  }
  await cancelPendingOperations(tx, instance.id);
  const updated = await tx.workspaceInstance.updateMany({
    where: {
      id: instance.id,
      state: 'CLAIMED',
      bindingGeneration: target.fencingGeneration,
    },
    data: { bindingGeneration: { increment: 1 } },
  });
  if (updated.count !== 1) throw superseded();
  const fencingGeneration = target.fencingGeneration + 1;
  const operation = await tx.workspaceOperation.create({
    data: {
      actorUserId: input.actorUserId,
      trackedWorkspaceId: input.trackedWorkspaceId,
      instanceId: instance.id,
      type: 'CLAIM_INSTANCE',
      idempotencyKey: input.idempotencyKey,
      requestDigest: input.digest,
      fencingGeneration,
      leaseExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS),
    },
    select: { externalId: true },
  });
  await writeAudit(tx, {
    organizationId: input.organizationId,
    trackedWorkspaceId: input.trackedWorkspaceId,
    actorUserId: input.actorUserId,
    eventType: 'INSTANCE_CLAIMED',
    changedFields: ['instance'],
  });
  return {
    instanceId: instance.externalId,
    operationId: operation.externalId,
    fencingGeneration,
    state: 'CLAIMED',
  };
}

async function cancelPendingOperations(
  tx: Prisma.TransactionClient,
  instanceId: number,
): Promise<void> {
  await tx.workspaceOperation.updateMany({
    where: { instanceId, state: 'PENDING', canonicalOperationId: null },
    data: {
      state: 'CANCELLED',
      leaseExpiresAt: null,
      revision: { increment: 1 },
    },
  });
}

async function loadOwnInstance(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  instanceExternalId: string,
): Promise<{
  id: number;
  externalId: string;
  trackedWorkspaceId: number;
  bindingGeneration: number;
  state: OrgProjectInstanceView['state'];
  readyAt: Date | null;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
  trackedWorkspace: {
    externalId: string;
    ownerType: 'USER' | 'ORGANIZATION';
    ownerOrganizationId: number | null;
    state: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
    ownerOrganization: { externalId: string } | null;
  };
}> {
  if (isUuid(instanceExternalId) === false) {
    throw trackedWorkspaceNotFound();
  }
  const instance = await tx.workspaceInstance.findFirst({
    where: { externalId: instanceExternalId, actorUserId: actor.id },
    select: {
      id: true,
      externalId: true,
      trackedWorkspaceId: true,
      bindingGeneration: true,
      state: true,
      readyAt: true,
      deviceId: true,
      installationGeneration: true,
      localWorkspaceId: true,
      trackedWorkspace: {
        select: {
          externalId: true,
          ownerType: true,
          ownerOrganizationId: true,
          state: true,
          ownerOrganization: { select: { externalId: true } },
        },
      },
    },
  });
  if (instance === null) {
    throw trackedWorkspaceNotFound();
  }
  return instance;
}

function toView(instance: {
  externalId: string;
  state: 'CLAIMED' | 'READY' | 'DETACHED' | 'ACCESS_REVOKED';
  readyAt: Date | null;
}): OrgProjectInstanceView {
  return {
    instanceId: instance.externalId,
    state: instance.state,
    readyAt: instance.readyAt?.toISOString() ?? null,
  };
}

export async function completeInstance(
  actor: { id: number },
  instanceExternalId: string,
  request: CompleteOrgProjectInstanceRequest,
): Promise<OrgProjectInstanceView> {
  if (isUuid(request.operationId) === false) {
    throw trackedWorkspaceNotFound();
  }
  if (request.outcome !== 'ready' && request.outcome !== 'failed') {
    throw invalid('outcome must be ready or failed');
  }
  // Every check a completion makes, shared by the plain-read fast path and the
  // SERIALIZABLE path below, so neither skips one.
  const check = async (client: Prisma.TransactionClient) => {
    const instance = await loadOwnInstance(client, actor, instanceExternalId);
    const operation = await client.workspaceOperation.findFirst({
      where: {
        externalId: request.operationId,
        actorUserId: actor.id,
        instanceId: instance.id,
        type: 'CLAIM_INSTANCE',
        canonicalOperationId: null,
      },
      select: {
        id: true,
        state: true,
        fencingGeneration: true,
        definitionRevision: true,
        leaseExpiresAt: true,
      },
    });
    if (operation === null) {
      throw trackedWorkspaceNotFound();
    }
    if (
      request.fencingGeneration !== instance.bindingGeneration ||
      operation.fencingGeneration !== instance.bindingGeneration ||
      instance.state === 'DETACHED' ||
      instance.state === 'ACCESS_REVOKED' ||
      operation.state === 'CANCELLED'
    ) {
      throw conflict('A newer setup of this project superseded this attempt');
    }
    if (instance.trackedWorkspace.state !== 'ACTIVE') {
      throw conflict('Inactive projects cannot complete setup');
    }
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      instance.trackedWorkspace.externalId,
      'USE',
      client,
    );
    if (access.ok === false) {
      throw new TrackedWorkspaceServiceError(
        403,
        'Project access was revoked',
        'forbidden',
      );
    }
    if (
      access.workspace.ownerType === 'ORGANIZATION' &&
      access.workspace.topology === 'MULTI_REPO' &&
      access.workspace.visibility === 'ORGANIZATION' &&
      (request.expectedDefinitionRevision !== access.workspace.revision ||
        operation.definitionRevision !== access.workspace.revision)
    )
      throw new TrackedWorkspaceServiceError(
        409,
        'The project definition changed during setup',
        'stale_selection',
      );
    // Terminal retries do not transition state and their leases were cleared.
    const settled =
      (operation.state === 'SUCCEEDED' &&
        request.outcome === 'ready' &&
        instance.state === 'READY') ||
      (operation.state === 'FAILED' &&
        request.outcome === 'failed' &&
        instance.state === 'CLAIMED');
    return { instance, operation, settled };
  };
  // Desktops complete their finished setup again on every listing; answer that
  // retry from plain reads (CAN-6096).
  const retry = await check(prisma);
  if (retry.settled) return toView(retry.instance);
  return runSerializableWrite(async (tx) => {
    const { instance, operation, settled } = await check(tx);
    if (settled) return toView(instance);
    const now = new Date();
    if (
      operation.state !== 'PENDING' ||
      instance.state !== 'CLAIMED' ||
      operation.leaseExpiresAt === null ||
      operation.leaseExpiresAt <= now
    ) {
      throw conflict('The setup claim is no longer active');
    }
    const completed = await tx.workspaceOperation.updateMany({
      where: {
        id: operation.id,
        state: 'PENDING',
        fencingGeneration: instance.bindingGeneration,
        leaseExpiresAt: { gt: now },
      },
      data: {
        state: request.outcome === 'ready' ? 'SUCCEEDED' : 'FAILED',
        leaseExpiresAt: null,
        revision: { increment: 1 },
        ...(request.outcome === 'failed'
          ? { errorCode: request.errorCode?.slice(0, 64) ?? 'setup-failed' }
          : {}),
      },
    });
    if (completed.count !== 1) {
      throw conflict('The setup claim is no longer active');
    }
    const updated = await tx.workspaceInstance.updateMany({
      where: {
        id: instance.id,
        state: 'CLAIMED',
        bindingGeneration: request.fencingGeneration,
      },
      data:
        request.outcome === 'ready'
          ? { state: 'READY', readyAt: now }
          : { state: 'CLAIMED' },
    });
    if (updated.count !== 1) {
      throw conflict('A newer setup of this project superseded this attempt');
    }
    await writeAudit(tx, {
      organizationId: instance.trackedWorkspace.ownerOrganizationId,
      trackedWorkspaceId: instance.trackedWorkspaceId,
      actorUserId: actor.id,
      eventType: 'INSTANCE_COMPLETED',
      changedFields: ['instance'],
    });
    if (request.outcome === 'ready') {
      await settleCompletedCheckoutMove(
        tx,
        {
          actorUserId: actor.id,
          deviceId: instance.deviceId,
          installationGeneration: instance.installationGeneration,
          localWorkspaceId: instance.localWorkspaceId,
        },
        {
          id: instance.trackedWorkspaceId,
          externalId: instance.trackedWorkspace.externalId,
          ownerType: instance.trackedWorkspace.ownerType,
          organizationExternalId:
            instance.trackedWorkspace.ownerOrganization?.externalId ?? null,
        },
        now,
      );
    }
    return toView({
      ...instance,
      ...(request.outcome === 'ready'
        ? { state: 'READY' as const, readyAt: now }
        : {}),
    });
  }, 'Another completion of this setup is in progress');
}

export async function detachInstance(
  actor: { id: number },
  instanceExternalId: string,
  fence?: Pick<
    CompleteOrgProjectInstanceRequest,
    'operationId' | 'fencingGeneration'
  >,
): Promise<OrgProjectInstanceView> {
  return runSerializableWrite(async (tx) => {
    const instance = await loadOwnInstance(tx, actor, instanceExternalId);
    if (fence) {
      const operation = await tx.workspaceOperation.findUnique({
        where: { externalId: fence.operationId },
        select: { instanceId: true, fencingGeneration: true, state: true },
      });
      if (
        !operation ||
        operation.instanceId !== instance.id ||
        instance.bindingGeneration !== fence.fencingGeneration ||
        operation.fencingGeneration !== fence.fencingGeneration ||
        (instance.state !== 'DETACHED' &&
          (instance.state !== 'CLAIMED' || operation.state !== 'PENDING'))
      )
        throw conflict(
          'A newer setup of this project superseded this cancellation',
        );
    }
    if (instance.state === 'DETACHED') {
      return toView(instance);
    }
    await cancelPendingOperations(tx, instance.id);
    const updated = await tx.workspaceInstance.update({
      where: { id: instance.id },
      data: { state: 'DETACHED', detachedAt: new Date() },
      select: {
        externalId: true,
        state: true,
        readyAt: true,
        trackedWorkspaceId: true,
        deviceId: true,
        installationGeneration: true,
        localWorkspaceId: true,
        detachedAt: true,
      },
    });
    // Moving a converted checkout back to Personal returns it to the
    // Personal catalog registration the organization took it from.
    const returnedTo = await returnLocalCheckoutToPersonal(
      tx,
      {
        actorUserId: actor.id,
        deviceId: updated.deviceId,
        installationGeneration: updated.installationGeneration,
        localWorkspaceId: updated.localWorkspaceId,
      },
      {
        instanceId: instance.id,
        trackedWorkspaceId: updated.trackedWorkspaceId,
      },
    );
    const detachedAt = updated.detachedAt ?? new Date();
    if (returnedTo !== null) {
      await settleCheckoutReturnedToPersonal(tx, {
        actorUserId: actor.id,
        from: {
          id: updated.trackedWorkspaceId,
          externalId: instance.trackedWorkspace.externalId,
        },
        personalTrackedWorkspaceId: returnedTo,
        at: detachedAt,
      });
    }
    await recordProjectLifecycleEvent(tx, {
      trackedWorkspaceId: updated.trackedWorkspaceId,
      audienceUserId: actor.id,
      event: {
        type: 'instance_detached',
        projectId: instance.trackedWorkspace.externalId,
        instanceId: instance.externalId,
        deviceId: updated.deviceId,
        fencingGeneration: instance.bindingGeneration,
        at: detachedAt.toISOString(),
      },
    });
    await tx.workspaceOperation.create({
      data: {
        actorUserId: actor.id,
        trackedWorkspaceId: updated.trackedWorkspaceId,
        instanceId: instance.id,
        type: 'DETACH_INSTANCE',
        idempotencyKey: `detach:${instance.externalId}:${instance.bindingGeneration}`,
        requestDigest: createHash('sha256')
          .update(instance.externalId)
          .digest('hex'),
        fencingGeneration: instance.bindingGeneration,
        state: 'SUCCEEDED',
      },
    });
    await writeAudit(tx, {
      organizationId: instance.trackedWorkspace.ownerOrganizationId,
      trackedWorkspaceId: instance.trackedWorkspaceId,
      actorUserId: actor.id,
      eventType: 'INSTANCE_DETACHED',
      changedFields: ['instance'],
    });
    return toView(updated);
  }, 'Another change to this setup is in progress');
}
