import {
  EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS,
  LABS_EXPERIMENT_CHOICE_LIMIT,
  labsExperimentChoiceRequestSchema,
  migrateExtractedLabsChoices,
  type LabsExperimentChoiceResult,
} from '@canopy/protocol/experiments';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

export class ExperimentChoiceLimitError extends Error {
  readonly code = 'experiment_choice_limit';
  constructor() {
    super('Experiment choice limit reached.');
  }
}

/**
 * Freeze extracted preferences before any read or mutation, under the same
 * owner lock as explicit saves. A concurrent device's explicit choice wins
 * because it either commits first or updates the seeded row afterward.
 */
async function withOwnedChoices<T>(
  userId: number,
  extractEarlyAccess: boolean,
  work: (
    tx: Prisma.TransactionClient,
    choices: Record<string, boolean>,
  ) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
          const rows = await tx.userExperimentChoice.findMany({
            where: { userId },
            select: { experimentId: true, enabled: true },
          });
          const stored = Object.fromEntries(
            rows.map((row) => [row.experimentId, row.enabled]),
          );
          const choices = extractEarlyAccess
            ? migrateExtractedLabsChoices(stored)
            : stored;
          const added = EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS.filter(
            (id) =>
              extractEarlyAccess &&
              !Object.prototype.hasOwnProperty.call(stored, id),
          );
          if (added.length > 0)
            await tx.userExperimentChoice.createMany({
              data: added.map((experimentId) => ({
                userId,
                experimentId,
                enabled: choices[experimentId] === true,
              })),
            });
          return work(tx, choices);
        },
        { isolationLevel: 'ReadCommitted', maxWait: 5000, timeout: 10000 },
      );
    } catch (error) {
      if (
        attempt >= 2 ||
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'P2034'
      )
        throw error;
    }
  }
}

/**
 * One stored choice, read without the owner lock or extraction seeding, for
 * page renders. Extracted Early access ids inherit a seeded choice, so they
 * must go through {@link listExperimentChoices} instead.
 */
export async function readExperimentChoice(
  userId: number,
  experimentId: string,
): Promise<boolean | null> {
  if (EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS.includes(experimentId))
    return (await listExperimentChoices(userId)).choices[experimentId] ?? null;
  const row = await prisma.userExperimentChoice.findUnique({
    where: { userId_experimentId: { userId, experimentId } },
    select: { enabled: true },
  });
  return row?.enabled ?? null;
}

export async function listExperimentChoices(
  userId: number,
  extractEarlyAccess = true,
): Promise<{ choices: Record<string, boolean> }> {
  return withOwnedChoices(userId, extractEarlyAccess, (_tx, choices) =>
    Promise.resolve({ choices }),
  );
}

export async function setExperimentChoice(
  userId: number,
  experimentId: string,
  enabled: boolean,
  extractEarlyAccess = true,
): Promise<LabsExperimentChoiceResult> {
  const input = labsExperimentChoiceRequestSchema.parse({
    experimentId,
    enabled,
  });
  return withOwnedChoices(userId, extractEarlyAccess, async (tx, choices) => {
    // Automatically seeded entries have their own bounded slots, preserving
    // the complete pre-extraction budget, including retired registry ids.
    if (
      !Object.prototype.hasOwnProperty.call(choices, input.experimentId) &&
      Object.keys(choices).filter(
        (id) => !EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS.includes(id),
      ).length >= LABS_EXPERIMENT_CHOICE_LIMIT
    )
      throw new ExperimentChoiceLimitError();
    const row = await tx.userExperimentChoice.upsert({
      where: {
        userId_experimentId: { userId, experimentId: input.experimentId },
      },
      create: { userId, ...input },
      update: { enabled: input.enabled },
      select: { experimentId: true, enabled: true, updatedAt: true },
    });
    const result = { ...row, updatedAt: row.updatedAt.toISOString() };
    return extractEarlyAccess
      ? { ...result, choices: { ...choices, [row.experimentId]: row.enabled } }
      : result;
  });
}
