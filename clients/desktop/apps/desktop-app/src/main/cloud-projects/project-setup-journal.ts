import { isAbsolute, join, normalize } from 'node:path';
import { isCanopyJsonId } from '@canopy/protocol/canopy-json';
import {
  CloudProjectEventCursorSchema,
  CloudProjectRepositorySchema,
  CloudProjectIdSchema,
  LowercaseUuidSchema,
  RepoFingerprintSchema,
} from '@canopy/protocol/project-identity';
import { z } from 'zod';
import {
  isDestinationEntry,
  normalizeDestinationRoot,
} from './destination-root';

export const PROJECT_SETUP_PHASES = [
  'claimed',
  'cloning',
  'validated',
  'promoted',
  'bound',
  'completing',
  'done',
  'failed',
  'cancelled',
] as const;
export type ProjectSetupPhase = (typeof PROJECT_SETUP_PHASES)[number];

export const RESUMABLE_PHASES: readonly ProjectSetupPhase[] = [
  'promoted',
  'bound',
  'completing',
];

const RelativePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (value): boolean =>
      !isAbsolute(value) &&
      normalize(value) === value &&
      value.split(/[\\/]/).every((part) => part !== '' && part !== '..'),
    'Not a contained relative path',
  );

const LocalRepoIdSchema = z.string().max(128).refine(isCanopyJsonId);

export const ProjectSetupRepositorySchema = z.strictObject({
  repositoryId: LowercaseUuidSchema,
  fingerprint: RepoFingerprintSchema,
  directoryName: CloudProjectRepositorySchema.shape.directoryName,
  sourceKey: z.string().max(128).refine(isCanopyJsonId).nullable(),
  localRepoId: LocalRepoIdSchema.nullable(),
  relativePath: RelativePathSchema.nullable(),
  cloned: z.boolean(),
});
export type ProjectSetupRepository = z.output<
  typeof ProjectSetupRepositorySchema
>;

export const SetupClaimSchema = z.strictObject({
  projectId: CloudProjectIdSchema,
  instanceId: LowercaseUuidSchema,
  fencingGeneration: z.int().min(0),
});
export type SetupClaim = z.output<typeof SetupClaimSchema>;

const LocalWorkspaceIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);

export const SetupCreationSchema = z.strictObject({
  path: z.string().min(1),
  localWorkspaceId: LocalWorkspaceIdSchema,
  name: z.string().min(1).max(256),
  repositories: z
    .array(
      z.strictObject({
        id: LocalRepoIdSchema,
        name: z.string().min(1).max(256),
        repoPath: z.string().min(1),
      }),
    )
    .max(100),
  suppressedRepoIds: z.array(z.string().min(1).max(128)).max(100),
  idempotencyKey: z.string().min(1).max(256),
});

export const ProjectSetupJournalSchema = z
  .strictObject({
    version: z.literal(1),
    journalId: LowercaseUuidSchema,
    accountId: LowercaseUuidSchema,
    deviceId: LowercaseUuidSchema,
    installationGeneration: z.int().min(0),
    projectId: CloudProjectIdSchema,
    projectName: z.string().min(1).max(256),
    topology: z.enum(['single_repo', 'multi_repo']),
    repoListSource: z.enum(['canopy_json', 'cloud_manifest']),
    manifestRevision: z.int().min(1),
    instanceId: LowercaseUuidSchema,
    operationId: LowercaseUuidSchema,
    fencingGeneration: z.int().min(0),
    eventsCursor: CloudProjectEventCursorSchema.optional(),
    claimFeed: z
      .strictObject({
        projectId: CloudProjectIdSchema,
        instanceId: LowercaseUuidSchema,
        fencingGeneration: z.int().min(0),
        cursor: CloudProjectEventCursorSchema,
        ended: z.boolean(),
        redirect: z
          .strictObject({
            kind: z.enum(['merged', 'moved']),
            projectId: CloudProjectIdSchema,
          })
          .nullable(),
      })
      .optional(),
    rebinding: SetupClaimSchema.optional(),
    bound: SetupClaimSchema.optional(),
    suppressed: z.array(z.string().min(1).max(128)).max(100).optional(),
    creation: SetupCreationSchema.optional(),
    attemptNonce: LowercaseUuidSchema,
    idempotencyKey: z.string().regex(/^[0-9a-f]{64}$/),
    localWorkspaceId: LocalWorkspaceIdSchema,
    destinationRoot: z.string().min(1),
    finalPath: z.string().min(1),
    stagingPath: z.string().min(1),
    root: z.enum(['none', 'cloned', 'generated']),
    repositories: z.array(ProjectSetupRepositorySchema).min(1).max(100),
    declined: z
      .array(
        z.strictObject({
          repositoryId: LowercaseUuidSchema,
          sourceKey: z.string().min(1).max(128).nullable(),
          fingerprint: RepoFingerprintSchema.optional(),
        }),
      )
      .max(100),
    phase: z.enum(PROJECT_SETUP_PHASES),
    errorCode: z.string().min(1).max(64).optional(),
    updatedAt: z.iso.datetime(),
  })
  .superRefine((journal, context): void => {
    const root = journal.destinationRoot;
    if (!isAbsolute(root) || normalizeDestinationRoot(root) !== root)
      context.addIssue({ code: 'custom', message: 'Invalid destination' });
    if (
      journal.stagingPath !== join(root, `.canopy-setup-${journal.journalId}`)
    )
      context.addIssue({ code: 'custom', message: 'Unexpected staging path' });
    if (!isDestinationEntry(root, journal.finalPath))
      context.addIssue({ code: 'custom', message: 'Escaping final path' });
    const nested = journal.repositories.filter(
      (repository) => repository.relativePath !== null,
    );
    const expectedNested =
      journal.root === 'none'
        ? 0
        : journal.repositories.length - (journal.root === 'cloned' ? 1 : 0);
    if (
      nested.length !== expectedNested ||
      (journal.root === 'none' && journal.repositories.length !== 1)
    )
      context.addIssue({ code: 'custom', message: 'Inconsistent layout' });
    const localRepoIds = nested.map((repository) => repository.localRepoId);
    if (
      journal.repositories.some(
        (repository) =>
          (repository.relativePath === null) !==
          (repository.localRepoId === null),
      ) ||
      new Set(localRepoIds).size !== localRepoIds.length
    )
      context.addIssue({ code: 'custom', message: 'Invalid repository IDs' });
    const creation = journal.creation;
    if (
      creation !== undefined &&
      (journal.root === 'none' ||
        creation.path !== journal.finalPath ||
        creation.localWorkspaceId !== journal.localWorkspaceId ||
        !creation.repositories.every((entry) =>
          nested.some(
            (repository) =>
              repositoryPath(journal, repository, 'final') === entry.repoPath &&
              repository.localRepoId === entry.id,
          ),
        ))
    )
      context.addIssue({ code: 'custom', message: 'Unexpected creation' });
  });
export type ProjectSetupJournal = z.output<typeof ProjectSetupJournalSchema>;

export function parseProjectSetupJournal(
  value: unknown,
): ProjectSetupJournal | null {
  const parsed = ProjectSetupJournalSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function repositoryPath(
  journal: Pick<ProjectSetupJournal, 'finalPath' | 'stagingPath'>,
  repository: Pick<ProjectSetupRepository, 'relativePath'>,
  stage: 'staging' | 'final',
): string {
  const base = stage === 'staging' ? journal.stagingPath : journal.finalPath;
  return repository.relativePath === null
    ? base
    : join(base, repository.relativePath);
}
