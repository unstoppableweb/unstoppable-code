// ---------------------------------------------------------------------------
// Where a cloud run's sandboxes are billed, and their size (CAN-6619 part 2,
// plan CP-19).
//
// A run's sandboxes are billed to its person: the principal that started it
// (`initiatorId`, `user:<externalId>`), whose Canopy cloud account holds a
// Core context account and billing profile (`ensureAccount`), as a cloud
// chat's sandbox is. An organization's run is billed the same way: no
// organization holds a Core account of its own yet. A run without a person
// (an automation without one, a deleted user) gets no sandbox and fails
// with `sandbox_refused`.
//
// The size is the one the start recorded (`sandbox.vcpus`, CAN-6325); a run
// that recorded none takes Core's default for its scope. Where the run
// executes is the place its start pinned (`location`, CAN-6672); a run that
// recorded none is global, and one whose place can't be read gets no
// sandbox, like a run without a person.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { PIPELINE_SANDBOX_VCPU_SIZES } from '@canopy/pipeline-interop/sandbox-size';
import { prisma } from '@/lib/prisma';
import { ensureAccount } from '@/lib/cloud/cloud-service';
import { getWebCoreOperation } from './run-records';
import { CloudRunLocationSchema } from './cloud-run-location';
import type { CloudRunPlacement } from './cloud-run-supervisor-core';

const PERSON = /^user:([0-9a-f-]{36})$/i;

const RecordedSizeSchema = z.object({
  sandbox: z
    .object({
      vcpus: z.union(
        PIPELINE_SANDBOX_VCPU_SIZES.map((size) => z.literal(size)),
      ),
      memoryBytes: z.number().int().positive().optional(),
    })
    .optional(),
});

const RecordedLocationSchema = z.object({
  location: CloudRunLocationSchema.optional(),
});

/** Core's sizes, which the recorded one is one of. */
function coreVcpusOf(vcpus: number | undefined): 1 | 2 | 4 | 8 | null {
  switch (vcpus) {
    case 1:
    case 2:
    case 4:
    case 8:
      return vcpus;
    default:
      return null;
  }
}

export interface CloudRunPlacementSource {
  readonly operation: (operationId: string) => Promise<{
    readonly initiatorId: string | null;
    readonly startParams: unknown;
  } | null>;
  readonly userIdOf: (externalId: string) => Promise<number | null>;
  readonly accountOf: (userId: number) => Promise<{
    readonly coreContextAccountId: string;
    readonly coreBillingProfileId: string;
  }>;
}

export const PRISMA_CLOUD_RUN_PLACEMENT_SOURCE: CloudRunPlacementSource = {
  operation: async (operationId) => {
    const operation = await getWebCoreOperation(operationId);
    return operation === null
      ? null
      : {
          initiatorId: operation.initiatorId,
          startParams: operation.startParams,
        };
  },
  userIdOf: async (externalId) =>
    (
      await prisma.user.findUnique({
        where: { externalId },
        select: { id: true },
      })
    )?.id ?? null,
  accountOf: ensureAccount,
};

/**
 * The run's placement, cached per run: a person's account ids never change
 * once settled.
 */
export function cloudRunPlacements(
  source: CloudRunPlacementSource = PRISMA_CLOUD_RUN_PLACEMENT_SOURCE,
): (operationId: string) => Promise<CloudRunPlacement | null> {
  const settled = new Map<string, CloudRunPlacement>();
  return async (operationId) => {
    const cached = settled.get(operationId);
    if (cached !== undefined) return cached;
    const operation = await source.operation(operationId);
    if (operation === null) return null;
    const person = PERSON.exec(operation.initiatorId ?? '');
    const externalId = person?.[1];
    if (externalId === undefined) return null;
    const userId = await source.userIdOf(externalId.toLowerCase());
    if (userId === null) return null;
    const recorded = RecordedLocationSchema.safeParse(operation.startParams);
    if (!recorded.success) return null;
    const account = await source.accountOf(userId);
    const size = RecordedSizeSchema.safeParse(operation.startParams);
    const placement: CloudRunPlacement = {
      coreContextAccountId: account.coreContextAccountId,
      coreBillingProfileId: account.coreBillingProfileId,
      vcpus: coreVcpusOf(size.success ? size.data.sandbox?.vcpus : undefined),
      memoryBytes: size.success
        ? (size.data.sandbox?.memoryBytes ?? null)
        : null,
      ...(recorded.data.location === undefined
        ? {}
        : { location: recorded.data.location }),
    };
    settled.set(operationId, placement);
    return placement;
  };
}
