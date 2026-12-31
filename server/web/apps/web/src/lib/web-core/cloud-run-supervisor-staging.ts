import 'server-only';
import { z } from 'zod';
import {
  ExecutionSecretBindingSchema,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  type ExecutionSecretBinding,
} from '@canopy/protocol/canopy-core';
import {
  decryptSecret,
  encryptSecret,
  isEncryptionConfigured,
} from '@/lib/crypto/envelope-encryption';
import type { CloudRunIncarnationRef } from './cloud-run-supervisor';

export interface CloudRunIncarnationStaging {
  readonly credentialId: string;
  readonly bindings: readonly ExecutionSecretBinding[];
  readonly env: Readonly<Record<string, string>>;
  readonly guardValues: readonly string[];
  readonly activation: string;
  readonly resumeReasonIds?: readonly string[];
  readonly aiCredits?: boolean;
}

export const CLOUD_RUN_SECRET_INTEGRATIONS = Object.freeze([
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
] as const);

export type CloudRunSecretIntegration =
  (typeof CLOUD_RUN_SECRET_INTEGRATIONS)[number];

export function cloudRunSecretIntegrationServed(
  provider: string,
): provider is CloudRunSecretIntegration {
  return CLOUD_RUN_SECRET_INTEGRATIONS.some((served) => served === provider);
}

export function unservedCloudRunSecretIntegration(
  bindings: readonly ExecutionSecretBinding[],
): string | null {
  for (const { source } of bindings)
    if (
      source.kind === 'integration-token' &&
      !cloudRunSecretIntegrationServed(source.provider)
    )
      return source.provider;
  return null;
}

const CloudRunSecretBindingSchema = ExecutionSecretBindingSchema.refine(
  (binding) => unservedCloudRunSecretIntegration([binding]) === null,
  { message: 'Cloud runs can’t use this integration’s key.' },
);

const StagingSchema = z.strictObject({
  credentialId: z.string().min(1),
  bindings: z.array(CloudRunSecretBindingSchema),
  env: z.record(z.string(), z.string()),
  guardValues: z.array(z.string()),
  activation: z.string().min(1),
  resumeReasonIds: z.array(z.string().min(1)).optional(),
  aiCredits: z.boolean().optional(),
});

export interface CloudRunStagingStore {
  save(
    ref: CloudRunIncarnationRef,
    staging: CloudRunIncarnationStaging,
  ): Promise<boolean>;
  load(ref: CloudRunIncarnationRef): Promise<CloudRunIncarnationStaging | null>;
  keepResume(
    ref: CloudRunIncarnationRef,
    resumeReasonIds: readonly string[],
  ): Promise<'kept' | 'unavailable' | 'failed'>;
  clear(ref: CloudRunIncarnationRef): Promise<void>;
}

function aadOf(ref: CloudRunIncarnationRef): string {
  return JSON.stringify([
    'cloud-run-staging',
    ref.operationId.toLowerCase(),
    ref.incarnationId,
  ]);
}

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
