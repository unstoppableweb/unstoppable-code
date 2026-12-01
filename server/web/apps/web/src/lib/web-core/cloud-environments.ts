// ---------------------------------------------------------------------------
// Cloud Environments (CAN-6215, plan CP-27): the public and secret variables
// cloud workflow runs receive, at user, organization and project scope. One
// scope's list mirrors one desktop environment's variables
// (`EnvironmentDefinition.variables`): each is public or secret.
//
// - At rest: the whole list is one envelope (`lib/crypto/envelope-encryption`,
//   the web's audited AES-256-GCM pattern), its AAD bound to the scope key
//   and the revision, public values included.
// - On read: a secret's value is never returned; its slot's `ssr1_`
//   reference stands in for it (the CAN-4411 reference scheme desktop
//   replies use), and saving the reference back keeps the stored value.
// - Who: the caller's own user scope; an organization's to its members, and
//   to its owners and admins for writes; a project's to whoever owns it (the
//   person for a Personal project, the organization's members to read and
//   owners and admins to write for an organization's).
//
// `resolveCloudRunEnvironment` layers the scopes for one run: the run
// owner's scope (the person for a Personal run, the organization for an
// organization's), then its project's when the project has the same owner.
// A person's own variables never reach an organization's run.
//
// This is the first slice of CAN-672's hosted secrets, not a separate vault:
// the store sits behind `CloudEnvironmentStore`, and the vault replaces it
// without changing references, bindings or the runner.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CLOUD_ENVIRONMENT_VALUE_MAX_LENGTH,
  CanopyChildEnvironmentSchema,
  CloudEnvironmentScopeSchema,
  CloudEnvironmentVariableNameSchema,
  type CloudEnvironment,
  type CloudEnvironmentSaveParams,
  type CloudEnvironmentScope,
  type CloudEnvironmentVariableView,
  type OperationOwner,
} from '@canopy/protocol/canopy-core';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { refuse, type WebCoreError } from '@/lib/web-core/operations';
import { Prisma } from '../../../generated/client';

/** A variable as the store holds it, decrypted: plaintext in memory only. */
export interface CloudEnvironmentVariable {
  readonly key: string;
  readonly secret: boolean;
  readonly value: string;
}

/** A scope the caller may use, with its owner row. */
export type ResolvedCloudEnvironmentScope =
  | {
      readonly kind: 'user';
      readonly scopeKey: string;
      readonly userId: number;
    }
  | {
      readonly kind: 'organization';
      readonly scopeKey: string;
      readonly organizationId: number;
    }
  | {
      readonly kind: 'project';
      readonly scopeKey: string;
      readonly cloudWorkspaceId: number;
    };

/** A stored row: ciphertext and counts, never a value. */
export interface CloudEnvironmentRow {
  readonly scopeKey: string;
  readonly revision: number;
  readonly variablesEnc: string;
  readonly keyVersion: string;
  readonly updatedAt: Date;
}

export interface CloudEnvironmentRowWrite {
  readonly variablesEnc: string;
  readonly keyVersion: string;
  readonly variableCount: number;
  readonly secretCount: number;
  readonly updatedByUserId: number;
  readonly now: Date;
}

/** Where scopes are kept; Postgres outside tests. */
export interface CloudEnvironmentStore {
  read(scopeKey: string): Promise<CloudEnvironmentRow | null>;
  /**
   * Writes the row at `expectedRevision + 1` only while it is at
   * `expectedRevision` (0: not yet saved); null when it was not.
   */
  write(
    scope: ResolvedCloudEnvironmentScope,
    expectedRevision: number,
    row: CloudEnvironmentRowWrite,
  ): Promise<CloudEnvironmentRow | null>;
}

/** The caller facts scope checks read; the web core session supplies them. */
export interface CloudEnvironmentCaller {
  readonly userId: number;
  readonly userExternalId: string;
}

/** Who owns a cloud project, by external ids. */
export interface CloudProjectOwner {
  readonly cloudWorkspaceId: number;
  readonly ownerUserExternalId: string;
  /** Null for a Personal project. */
  readonly ownerOrganizationExternalId: string | null;
}

/** Ownership and membership reads; Postgres outside tests. */
export interface CloudEnvironmentDirectory {
  /** The caller's role in an organization that is not deleted, or null. */
  organizationRole(
    userId: number,
    organizationExternalId: string,
  ): Promise<{
    readonly organizationId: number;
    readonly role: 'OWNER' | 'ADMIN' | 'MEMBER';
  } | null>;
  projectOwner(projectExternalId: string): Promise<CloudProjectOwner | null>;
}

const AAD_KIND = 'cloud-environment';
const STORED_SECRET_REF_PREFIX = 'ssr1_';
const STORED_SECRET_DOMAIN = 'canopy.stored-secret.v1';
/** The stored-secret family cloud Environment secrets bind under (CAN-5067). */
export const CLOUD_ENVIRONMENT_SECRET_FAMILY = 'environment';

const StoredVariablesSchema = z
  .array(
    z.strictObject({
      key: CloudEnvironmentVariableNameSchema,
      secret: z.boolean(),
      value: z.string().max(CLOUD_ENVIRONMENT_VALUE_MAX_LENGTH),
    }),
  )
  .max(256);

/** The scope key a scope is stored, encrypted and referenced under. */
export function cloudEnvironmentScopeKey(
  scope: CloudEnvironmentScope,
  caller: Pick<CloudEnvironmentCaller, 'userExternalId'>,
): string {
  switch (scope.kind) {
    case 'user':
      return `user:${caller.userExternalId.toLowerCase()}`;
    case 'organization':
      return `org:${scope.organizationId.toLowerCase()}`;
    case 'project':
      return `project:${scope.projectId.toLowerCase()}`;
  }
}

/**
 * The reference that stands in for a secret: the CAN-4411 `ssr1_` digest of
 * the family, the record (the scope key) and the slot (the variable name),
 * exactly as desktop's `storedSecretRef` computes it. It names the slot only:
 * it reveals nothing about the value and is not a capability.
 */
export function cloudEnvironmentSecretRef(
  scopeKey: string,
  key: string,
): string {
  const digest = createHash('sha256')
    .update(
      [
        STORED_SECRET_DOMAIN,
        CLOUD_ENVIRONMENT_SECRET_FAMILY,
        scopeKey,
        key,
      ].join('\0'),
    )
    .digest('base64url');
  return `${STORED_SECRET_REF_PREFIX}${digest}`;
}

function aadOf(scopeKey: string, revision: number): string {
  if (scopeKey.includes(AAD_FIELD_SEPARATOR)) throw new Error('invalid_scope');
  return [AAD_KIND, scopeKey, String(revision)].join(AAD_FIELD_SEPARATOR);
}

function storageUnavailable(cause: unknown): WebCoreError {
  return refuse(
    'unavailable',
    "This environment can't be read or saved right now. Try again.",
    {
      code: 'core.cloudEnvironment.storageUnavailable',
      retry: { kind: 'same_request', delayMs: 1000 },
      cause,
    },
  );
}

/** Decrypts a row; a row that fails to decrypt is never shown or used. */
export function openCloudEnvironmentRow(
  row: CloudEnvironmentRow,
): readonly CloudEnvironmentVariable[] {
  try {
    return StoredVariablesSchema.parse(
      JSON.parse(
        decryptSecret(
          row.variablesEnc,
          row.keyVersion,
          aadOf(row.scopeKey, row.revision),
        ),
      ),
    );
  } catch (error) {
    throw storageUnavailable(error);
  }
}

function sealVariables(
  scopeKey: string,
  revision: number,
  variables: readonly CloudEnvironmentVariable[],
): { readonly variablesEnc: string; readonly keyVersion: string } {
  try {
    const { envelope, keyVersion } = encryptSecret(
      JSON.stringify(variables),
      aadOf(scopeKey, revision),
    );
    return { variablesEnc: envelope, keyVersion };
  } catch (error) {
    throw storageUnavailable(error);
  }
}

function viewOf(
  scope: CloudEnvironmentScope,
  scopeKey: string,
  row: CloudEnvironmentRow | null,
  variables: readonly CloudEnvironmentVariable[],
): CloudEnvironment {
  return {
    scope,
    revision: row?.revision ?? 0,
    variables: variables.map(
      (variable): CloudEnvironmentVariableView => ({
        key: variable.key,
        secret: variable.secret,
        // An empty secret stays empty, as desktop shows it.
        value:
          variable.secret && variable.value.length > 0
            ? {
                kind: 'stored-secret',
                ref: cloudEnvironmentSecretRef(scopeKey, variable.key),
              }
            : variable.value,
      }),
    ),
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}

function forbidden(): WebCoreError {
  return refuse(
    'permission_denied',
    "You can't change this environment. Ask an owner or admin.",
    { code: 'core.cloudEnvironment.forbidden' },
  );
}

function scopeNotFound(): WebCoreError {
  return refuse('not_found', "This environment doesn't exist.", {
    code: 'core.cloudEnvironment.scopeNotFound',
  });
}

/**
 * The caller's organization row id when they may use its scope: members read,
 * owners and admins write.
 */
async function organizationScopeId(
  caller: CloudEnvironmentCaller,
  organizationExternalId: string,
  mode: 'read' | 'write',
  directory: CloudEnvironmentDirectory,
): Promise<number> {
  const membership = await directory.organizationRole(
    caller.userId,
    organizationExternalId,
  );
  if (membership === null) throw scopeNotFound();
  if (mode === 'write' && membership.role === 'MEMBER') throw forbidden();
  return membership.organizationId;
}

/** A project's row id when the caller may use its scope, as its owner allows. */
async function projectScopeId(
  caller: CloudEnvironmentCaller,
  projectId: string,
  mode: 'read' | 'write',
  directory: CloudEnvironmentDirectory,
): Promise<number> {
  const owner = await directory.projectOwner(projectId);
  if (owner === null) throw scopeNotFound();
  if (owner.ownerOrganizationExternalId !== null)
    await organizationScopeId(
      caller,
      owner.ownerOrganizationExternalId,
      mode,
      directory,
    );
  else if (
    owner.ownerUserExternalId.toLowerCase() !==
    caller.userExternalId.toLowerCase()
  )
    throw scopeNotFound();
  return owner.cloudWorkspaceId;
}

/**
 * The scope the caller may read (`read`) or change (`write`), or a refusal.
 * A scope the caller can't see answers `scopeNotFound`, so its existence is
 * not revealed; one they can see but not change answers `forbidden`.
 */
export async function resolveCloudEnvironmentScope(
  caller: CloudEnvironmentCaller,
  scope: CloudEnvironmentScope,
  mode: 'read' | 'write',
  directory: CloudEnvironmentDirectory,
): Promise<ResolvedCloudEnvironmentScope> {
  const scopeKey = cloudEnvironmentScopeKey(scope, caller);
  switch (scope.kind) {
    case 'user':
      return { kind: 'user', scopeKey, userId: caller.userId };
    case 'organization':
      return {
        kind: 'organization',
        scopeKey,
        organizationId: await organizationScopeId(
          caller,
          scope.organizationId,
          mode,
          directory,
        ),
      };
    case 'project':
      return {
        kind: 'project',
        scopeKey,
        cloudWorkspaceId: await projectScopeId(
          caller,
          scope.projectId,
          mode,
          directory,
        ),
      };
  }
}

export interface CloudEnvironmentDeps {
  readonly store: CloudEnvironmentStore;
  readonly directory: CloudEnvironmentDirectory;
  readonly now?: () => Date;
}

/** `core.cloudEnvironment.get`: the scope's variables, secrets by reference. */
export async function getCloudEnvironment(
  caller: CloudEnvironmentCaller,
  scope: CloudEnvironmentScope,
  deps: CloudEnvironmentDeps,
): Promise<CloudEnvironment> {
  const parsed = CloudEnvironmentScopeSchema.parse(scope);
  const resolved = await resolveCloudEnvironmentScope(
    caller,
    parsed,
    'read',
    deps.directory,
  );
  const row = await readRow(deps.store, resolved.scopeKey);
  return viewOf(
    parsed,
    resolved.scopeKey,
    row,
    row ? openCloudEnvironmentRow(row) : [],
  );
}

async function readRow(
  store: CloudEnvironmentStore,
  scopeKey: string,
): Promise<CloudEnvironmentRow | null> {
  try {
    return await store.read(scopeKey);
  } catch (error) {
    throw storageUnavailable(error);
  }
}

/** The plaintext list a save asks for, with references resolved to the stored values. */
function requestedVariables(
  scopeKey: string,
  params: CloudEnvironmentSaveParams,
  current: readonly CloudEnvironmentVariable[],
): CloudEnvironmentVariable[] {
  const stored = new Map(current.map((variable) => [variable.key, variable]));
  return params.variables.map((variable) => {
    if (typeof variable.value === 'string')
      return {
        key: variable.key,
        secret: variable.secret,
        value: variable.value,
      };
    const kept = stored.get(variable.key);
    if (
      !variable.secret ||
      kept === undefined ||
      !kept.secret ||
      kept.value.length === 0 ||
      cloudEnvironmentSecretRef(scopeKey, variable.key) !== variable.value.ref
    )
      throw refuse(
        'invalid_argument',
        `The saved value of ${variable.key} has changed or been removed. Enter it again.`,
        { code: 'core.cloudEnvironment.unknownSecretRef' },
      );
    return { key: variable.key, secret: true, value: kept.value };
  });
}

function sameVariables(
  left: readonly CloudEnvironmentVariable[],
  right: readonly CloudEnvironmentVariable[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (variable, index) =>
        variable.key === right[index]?.key &&
        variable.secret === right[index]?.secret &&
        variable.value === right[index]?.value,
    )
  );
}

/**
 * Whether a run could carry these variables: its public ones as the launch's
 * `env` and its secret ones as its `secretEnv`, each within the host's
 * environment limits (count and size, no NUL).
 */
export function cloudRunEnvironmentFits(
  variables: Iterable<CloudEnvironmentVariable>,
): boolean {
  const env: Record<string, string> = {};
  const secretEnv: Record<string, string> = {};
  for (const variable of variables)
    (variable.secret ? secretEnv : env)[variable.key] = variable.value;
  return (
    CanopyChildEnvironmentSchema.safeParse(env).success &&
    CanopyChildEnvironmentSchema.safeParse(secretEnv).success
  );
}

function revisionConflict(): WebCoreError {
  return refuse(
    'conflict',
    'This environment changed since you opened it. Reload it and save again.',
    { code: 'core.cloudEnvironment.revisionConflict' },
  );
}

/**
 * `core.cloudEnvironment.save`: replaces the scope's list under
 * compare-and-swap. A save whose list is already stored answers it whatever
 * revision it expected, so a resend after a lost reply changes nothing.
 */
export async function saveCloudEnvironment(
  caller: CloudEnvironmentCaller,
  params: CloudEnvironmentSaveParams,
  deps: CloudEnvironmentDeps,
): Promise<CloudEnvironment> {
  const resolved = await resolveCloudEnvironmentScope(
    caller,
    params.scope,
    'write',
    deps.directory,
  );
  const row = await readRow(deps.store, resolved.scopeKey);
  const current = row ? openCloudEnvironmentRow(row) : [];
  const requested = requestedVariables(resolved.scopeKey, params, current);
  const revision = row?.revision ?? 0;
  if (sameVariables(requested, current))
    return viewOf(params.scope, resolved.scopeKey, row, current);
  if (params.expectedRevision !== revision) throw revisionConflict();
  if (!cloudRunEnvironmentFits(requested))
    throw refuse(
      'invalid_argument',
      'This environment is too large for a run. Remove variables or shorten their values.',
      { code: 'core.cloudEnvironment.tooLarge' },
    );
  const sealed = sealVariables(resolved.scopeKey, revision + 1, requested);
  let written: CloudEnvironmentRow | null;
  try {
    written = await deps.store.write(resolved, revision, {
      ...sealed,
      variableCount: requested.length,
      secretCount: requested.filter((variable) => variable.secret).length,
      updatedByUserId: caller.userId,
      now: deps.now?.() ?? new Date(),
    });
  } catch (error) {
    throw storageUnavailable(error);
  }
  if (written === null) throw revisionConflict();
  return viewOf(params.scope, resolved.scopeKey, written, requested);
}

// ---------------------------------------------------------------------------
// One run's environment.

/** A variable a run receives, with the scope that supplied it. */
export interface CloudRunVariable extends CloudEnvironmentVariable {
  readonly scopeKey: string;
}

/**
 * The variables one run receives, by name: the owner's scope, then its
 * project's when the project has the same owner; a later scope's variable
 * replaces an earlier one of the same name, secret or not. A row that fails
 * to decrypt refuses the run rather than running without it.
 */
export async function resolveCloudRunEnvironment(input: {
  readonly owner: OperationOwner;
  readonly projectId?: string | null;
  readonly store: CloudEnvironmentStore;
  readonly directory: CloudEnvironmentDirectory;
}): Promise<ReadonlyMap<string, CloudRunVariable>> {
  const scopeKeys: string[] = [];
  switch (input.owner.kind) {
    case 'principal': {
      const userExternalId = input.owner.id.replace(/^user:/, '');
      scopeKeys.push(`user:${userExternalId.toLowerCase()}`);
      break;
    }
    case 'organization':
      scopeKeys.push(`org:${input.owner.id.toLowerCase()}`);
      break;
    case 'system':
      return new Map();
  }
  if (input.projectId) {
    const project = await input.directory.projectOwner(input.projectId);
    if (project !== null && projectOwnedBy(project, input.owner))
      scopeKeys.push(`project:${input.projectId.toLowerCase()}`);
  }
  const variables = new Map<string, CloudRunVariable>();
  for (const scopeKey of scopeKeys) {
    const row = await readRow(input.store, scopeKey);
    if (row === null) continue;
    for (const variable of openCloudEnvironmentRow(row))
      variables.set(variable.key, { ...variable, scopeKey });
  }
  return variables;
}

function projectOwnedBy(
  project: CloudProjectOwner,
  owner: OperationOwner,
): boolean {
  if (owner.kind === 'organization')
    return (
      project.ownerOrganizationExternalId?.toLowerCase() ===
      owner.id.toLowerCase()
    );
  return (
    owner.kind === 'principal' &&
    project.ownerOrganizationExternalId === null &&
    `user:${project.ownerUserExternalId.toLowerCase()}` ===
      owner.id.toLowerCase()
  );
}

// ---------------------------------------------------------------------------
// Postgres.

function rowOf(row: {
  scopeKey: string;
  revision: number;
  variablesEnc: string;
  keyVersion: string;
  updatedAt: Date;
}): CloudEnvironmentRow {
  return {
    scopeKey: row.scopeKey,
    revision: row.revision,
    variablesEnc: row.variablesEnc,
    keyVersion: row.keyVersion,
    updatedAt: row.updatedAt,
  };
}

const ROW_SELECT = {
  scopeKey: true,
  revision: true,
  variablesEnc: true,
  keyVersion: true,
  updatedAt: true,
} as const;

export const PRISMA_CLOUD_ENVIRONMENT_STORE: CloudEnvironmentStore = {
  read: async (scopeKey) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.cloudEnvironment.findUnique({
      where: { scopeKey },
      select: ROW_SELECT,
    });
    return row ? rowOf(row) : null;
  },
  write: async (scope, expectedRevision, write) => {
    const { prisma } = await import('@/lib/prisma');
    const data = {
      revision: expectedRevision + 1,
      variablesEnc: write.variablesEnc,
      keyVersion: write.keyVersion,
      variableCount: write.variableCount,
      secretCount: write.secretCount,
      updatedByUserId: write.updatedByUserId,
      updatedAt: write.now,
    };
    if (expectedRevision === 0) {
      try {
        const created = await prisma.cloudEnvironment.create({
          data: {
            ...data,
            scopeKey: scope.scopeKey,
            scopeKind:
              scope.kind === 'user'
                ? 'USER'
                : scope.kind === 'organization'
                  ? 'ORGANIZATION'
                  : 'PROJECT',
            ...(scope.kind === 'user' && { userId: scope.userId }),
            ...(scope.kind === 'organization' && {
              organizationId: scope.organizationId,
            }),
            ...(scope.kind === 'project' && {
              cloudWorkspaceId: scope.cloudWorkspaceId,
            }),
            createdAt: write.now,
          },
          select: ROW_SELECT,
        });
        return rowOf(created);
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
          return null;
        throw error;
      }
    }
    const { count } = await prisma.cloudEnvironment.updateMany({
      where: { scopeKey: scope.scopeKey, revision: expectedRevision },
      data,
    });
    if (count === 0) return null;
    const row = await prisma.cloudEnvironment.findUnique({
      where: { scopeKey: scope.scopeKey },
      select: ROW_SELECT,
    });
    return row && row.revision === expectedRevision + 1 ? rowOf(row) : null;
  },
};

export const PRISMA_CLOUD_ENVIRONMENT_DIRECTORY: CloudEnvironmentDirectory = {
  organizationRole: async (userId, organizationExternalId) => {
    const { prisma } = await import('@/lib/prisma');
    const parsed = z.uuid().safeParse(organizationExternalId);
    if (!parsed.success) return null;
    const membership = await prisma.organizationUser.findFirst({
      where: {
        userId,
        organization: { externalId: parsed.data, deletedAt: null },
      },
      select: { organizationId: true, role: true },
    });
    return membership
      ? { organizationId: membership.organizationId, role: membership.role }
      : null;
  },
  projectOwner: async (projectExternalId) => {
    const { prisma } = await import('@/lib/prisma');
    const parsed = z.uuid().safeParse(projectExternalId);
    if (!parsed.success) return null;
    const project = await prisma.cloudWorkspace.findUnique({
      where: { externalId: parsed.data },
      select: {
        id: true,
        account: { select: { user: { select: { externalId: true } } } },
        ownerOrganization: { select: { externalId: true, deletedAt: true } },
      },
    });
    if (project === null || project.ownerOrganization?.deletedAt) return null;
    return {
      cloudWorkspaceId: project.id,
      ownerUserExternalId: project.account.user.externalId,
      ownerOrganizationExternalId:
        project.ownerOrganization?.externalId ?? null,
    };
  },
};

export const WEB_CORE_CLOUD_ENVIRONMENT_DEPS: CloudEnvironmentDeps = {
  store: PRISMA_CLOUD_ENVIRONMENT_STORE,
  directory: PRISMA_CLOUD_ENVIRONMENT_DIRECTORY,
};
