// ---------------------------------------------------------------------------
// An incarnation's staging, kept encrypted at rest (CAN-6619 part 3, plan
// CP-19).
//
// The worker that activates an incarnation stages its hosted secrets and
// keeps what the runner was handed: the start's bindings and public
// variables, and every value the redaction guard looks for. A worker that
// takes the run over (the first one restarted, as every deploy does) needs
// the same to guard what the runner sends and to start the run. So the
// activating worker stores them on the run's supervision, encrypted with the
// web's envelope key (`envelope-encryption.ts`) and bound to the run and the
// incarnation; the next incarnation's staging replaces them, and ending the
// incarnation clears them (a worker that only shuts down leaves them for the
// next one).
//
// Without an encryption key (local development) nothing is stored, and a
// worker that takes a run over cannot guard it: the supervisor rolls the run
// over onto an incarnation that worker stages.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import {
  ExecutionSecretBindingSchema,
  type ExecutionSecretBinding,
} from '@canopy/protocol/canopy-core';
import {
  decryptSecret,
  encryptSecret,
  isEncryptionConfigured,
} from '@/lib/crypto/envelope-encryption';
import type { CloudRunIncarnationRef } from './cloud-run-supervisor';

/** What a worker that takes an incarnation over needs of its staging. */
export interface CloudRunIncarnationStaging {
  readonly credentialId: string;
  readonly bindings: readonly ExecutionSecretBinding[];
  readonly env: Readonly<Record<string, string>>;
  /** Every value the guard looks for. Never log or record it. */
  readonly guardValues: readonly string[];
  /**
   * The activation the incarnation's process was started with, sent again
   * on a replayed process start: a new one would revoke the credential the
   * process Core already started holds. Never log or record it.
   */
  readonly activation: string;
  /**
   * The status reasons the incarnation's first resume of its restored run
   * selected, kept before it is sent: every retry under the same request id
   * sends the same resume, whichever worker sends it.
   */
  readonly resumeReasonIds?: readonly string[];
  /** Whether the incarnation was handed an AI Credits session. */
  readonly aiCredits?: boolean;
}

const StagingSchema = z.strictObject({
  credentialId: z.string().min(1),
  bindings: z.array(ExecutionSecretBindingSchema),
  env: z.record(z.string(), z.string()),
  guardValues: z.array(z.string()),
  activation: z.string().min(1),
  resumeReasonIds: z.array(z.string().min(1)).optional(),
  aiCredits: z.boolean().optional(),
});

export interface CloudRunStagingStore {
  /** Stores the incarnation's staging; false when it could not be kept. */
  save(
    ref: CloudRunIncarnationRef,
    staging: CloudRunIncarnationStaging,
  ): Promise<boolean>;
  /** The incarnation's staging, or null when none is kept for it. */
  load(ref: CloudRunIncarnationRef): Promise<CloudRunIncarnationStaging | null>;
  /**
   * Keeps the reasons the incarnation's resume selects with its staging:
   * `kept`; `unavailable` when no staging is kept for it (no key is
   * configured, or its save failed), so no worker could restore one; or
   * `failed` when the staging moved on to another incarnation.
   */
  keepResume(
    ref: CloudRunIncarnationRef,
    resumeReasonIds: readonly string[],
  ): Promise<'kept' | 'unavailable' | 'failed'>;
  /** Drops the incarnation's staging, if it is still the one kept. */
  clear(ref: CloudRunIncarnationRef): Promise<void>;
}

/** Binds an envelope to its run and incarnation. */
function aadOf(ref: CloudRunIncarnationRef): string {
  return JSON.stringify([
    'cloud-run-staging',
    ref.operationId.toLowerCase(),
    ref.incarnationId,
  ]);
}

/**
 * A staging save for an incarnation the run's supervision has moved past: the
 * worker that issued it lost the run, and its activation stops.
 */
export class CloudRunStagingSupersededError extends Error {
  readonly name = 'CloudRunStagingSupersededError';
}

export const PRISMA_CLOUD_RUN_STAGING_STORE: CloudRunStagingStore = {
  async save(ref, staging) {
    if (!isEncryptionConfigured()) return false;
    const { prisma } = await import('@/lib/prisma');
    const { envelope, keyVersion } = encryptSecret(
      JSON.stringify(staging),
      aadOf(ref),
    );
    // Only while the supervision is on this incarnation: a worker whose
    // claim lapsed never replaces a newer incarnation's staging.
    const { count } = await prisma.webCoreRunSupervision.updateMany({
      where: {
        operation: { externalId: ref.operationId.toLowerCase() },
        incarnation: ref.incarnation,
      },
      data: {
        stagingIncarnationId: ref.incarnationId,
        stagingEnvelope: envelope,
        stagingKeyVersion: keyVersion,
      },
    });
    if (count === 0) throw new CloudRunStagingSupersededError();
    return true;
  },

  async load(ref) {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.webCoreRunSupervision.findFirst({
      where: {
        operation: { externalId: ref.operationId.toLowerCase() },
        stagingIncarnationId: ref.incarnationId,
      },
      select: { stagingEnvelope: true, stagingKeyVersion: true },
    });
    if (
      row === null ||
      row.stagingEnvelope === null ||
      row.stagingKeyVersion === null
    )
      return null;
    try {
      const parsed = StagingSchema.safeParse(
        JSON.parse(
          decryptSecret(row.stagingEnvelope, row.stagingKeyVersion, aadOf(ref)),
        ),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      // A key no longer configured, or an envelope that doesn't open.
      return null;
    }
  },

  async keepResume(ref, resumeReasonIds) {
    if (!isEncryptionConfigured()) return 'unavailable';
    const kept = await PRISMA_CLOUD_RUN_STAGING_STORE.load(ref);
    if (kept === null) return 'unavailable';
    const { prisma } = await import('@/lib/prisma');
    const { envelope, keyVersion } = encryptSecret(
      JSON.stringify({ ...kept, resumeReasonIds }),
      aadOf(ref),
    );
    // Only over this incarnation's staging: a newer one is never replaced.
    const { count } = await prisma.webCoreRunSupervision.updateMany({
      where: {
        operation: { externalId: ref.operationId.toLowerCase() },
        stagingIncarnationId: ref.incarnationId,
      },
      data: { stagingEnvelope: envelope, stagingKeyVersion: keyVersion },
    });
    return count > 0 ? 'kept' : 'failed';
  },

  async clear(ref) {
    const { prisma } = await import('@/lib/prisma');
    await prisma.webCoreRunSupervision.updateMany({
      where: {
        operation: { externalId: ref.operationId.toLowerCase() },
        stagingIncarnationId: ref.incarnationId,
      },
      data: {
        stagingIncarnationId: null,
        stagingEnvelope: null,
        stagingKeyVersion: null,
      },
    });
  },
};
