// ---------------------------------------------------------------------------
// Web core workspace and worktree commands (CAN-4158 PR 2).
//
// `core.workspace.update`, `core.workspace.cowork.update`,
// `core.worktree.update` and `core.worktree.archive` over the cloud services
// that own them (REG-2847, REG-3022). The two workspace commands split the
// REST settings save (CAN-6114, A28′(a)): the host fields on the update, the
// description, default model and start page on the Cowork settings command,
// which serves every cloud project. Each command
// names the aggregate `revision` the reads publish; the services check it
// inside their own locks (worktrees) or as a compare and set (projects), so a
// stale write is a conflict, never a silent overwrite. The workspace update's
// revision is optional (DM-3(a)): without one, the key's first attempt applies
// the field-scoped patch to the current row, and a retry under the key is
// checked against the revision that attempt read. Patch fields the cloud has
// no column for are refused as a whole, before any write.
//
// A plain archive never wakes: a block that needs a wake answers with the
// shared sleeping-sandbox details, and any other block answers its reason.
// Restore is `archived: false` through the lifecycle change. An archive with
// a lifecycle param (`wake`, `cancelProvisioning`, `choice`,
// `continueArchive`; CAN-6110) is the lifecycle route's body over its
// service instead, answered as that route answers.
// ---------------------------------------------------------------------------

import 'server-only';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { z, type ZodType } from 'zod';
import {
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS,
  CoreWorkspaceCloudSettingsSchema,
  type CanopyErrorPayload,
  type CanopyWorkspaceScope,
  type CoreWorkspaceCoworkUpdateParams,
  type CoreWorkspaceCoworkUpdateResult,
  type CoreWorkspaceInstructionsUpdateParams,
  type CoreWorkspaceInstructionsUpdateResult,
  type CoreWorkspacePluginsUpdateParams,
  type CoreWorkspacePluginsUpdateResult,
  type CoreWorkspaceUpdateParams,
  type CoreWorkspaceUpdateResult,
  type CoreWorktreeArchiveParams,
  type CoreWorktreeArchiveResult,
  type CoreWorktreeCommandResult,
  type CoreWorktreeUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  CloudLifecycleConflictError,
  CloudMcpAccountRefError,
  CloudMcpAccountUnusableError,
  CloudNotFoundError,
  CloudWorkspaceDefaultsLimitError,
  CloudWorkspaceDefaultsConflictError,
  WORKSPACE_DEFAULTS_CONFLICT_CODES,
} from '@/lib/cloud/cloud-errors';
import type { CloudWorkspaceSettingsPatch } from '@/lib/cloud/cloud-service';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import {
  cloudWorktreeLifecycleActionWakes,
  parseCloudWorktreeLifecycleAction,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import type {
  CloudWorktreeArchiveRequest,
  CloudWorktreeLifecycleRequest,
  CloudWorktreeUpdatePatch,
} from '@/lib/cloud/cloud-worktrees';
import { parseWorkspaceSettingsPatch } from '@/lib/cloud/workspace-settings-input';
import type { WebCoreSession } from '@/lib/web-core/connections';
import type {
  withIdempotency,
  withTransactionalIdempotency,
} from '@/lib/web-core/idempotency';
import type { Prisma } from '../../../generated/client';
import {
  defineWebCoreOperation,
  refuse,
  sandboxSleeping,
  unservedScope,
  WebCoreError,
} from '@/lib/web-core/operations';
import { requireWakeProof } from '@/lib/web-core/wake-proof';
import {
  getWebCoreWorkspace,
  projectWorktree,
  record,
} from '@/lib/web-core/workspaces';
import {
  json,
  refusal,
  routes,
  WORKTREE_RETRY_AFTER_MS,
  worktreeFailure,
} from '@/lib/web-core/worktree-recovery';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export type Namespace = 'core.workspace' | 'core.worktree';

const definitions = CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS;

/** A worktree as the commands answer it, with the row's own write time. */
export interface WebCoreCommandWorktree {
  readonly summary: CloudWorktreeSummaryDto;
  readonly updatedAt: Date;
}

/** The workspace update result with every stamp the catalog lets a host omit (DM-2). */
export type WebCoreWorkspaceUpdateResult = CoreWorkspaceUpdateResult & {
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
};

/** The cloud writes and reads these commands use; injectable for tests. */
export interface WebCoreWorkspaceCommandDeps {
  /** The REST save's service, with the user REST passes (its model policy owner). */
  readonly updateWorkspace: (
    user: WebCoreSession['user'],
    workspaceId: string,
    patch: CloudWorkspaceSettingsPatch,
    /** Checked as a compare and set when given; absent applies unconditionally. */
    expectedRevision: number | undefined,
    /** REST's `expectedDefaultPluginSelectionsRevision` (REG-3015), given only when sent. */
    expectedDefaultPluginSelectionsRevision?: number,
  ) => Promise<
    | {
        readonly warnings?: readonly string[];
        /** The stored settings, as the REST PATCH answers them. */
        readonly settings?: unknown;
      }
    | undefined
  >;
  /** The project's plugin defaults revision (REG-3015), for a replay's pin. */
  readonly readDefaultPluginSelectionsRevision: (
    session: WebCoreSession,
    workspaceId: string,
  ) => Promise<number>;
  /** The project as `core.workspace.get` reads it, with its write time. */
  readonly readWorkspace: (
    session: WebCoreSession,
    workspaceId: string,
  ) => Promise<WebCoreWorkspaceUpdateResult>;
  /** The caller's worktree, archived included; null when not theirs. */
  readonly readWorktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<WebCoreCommandWorktree | null>;
  readonly updateWorktree: (
    userId: number,
    worktreeId: string,
    patch: CloudWorktreeUpdatePatch,
  ) => Promise<unknown>;
  readonly archiveWorktree: (
    userId: number,
    worktreeId: string,
    request: CloudWorktreeArchiveRequest,
  ) => Promise<unknown>;
  readonly setWorktreeLifecycle: (
    userId: number,
    worktreeId: string,
    request: CloudWorktreeLifecycleRequest,
  ) => Promise<unknown>;
  /** PR 0b's keyed replay store (CAN-4161). */
  readonly withIdempotency: typeof withIdempotency;
  /** PR 0b's keyed replay store, committing the effect with its receipt. */
  readonly withTransactionalIdempotency: typeof withTransactionalIdempotency;
  /** Whether the caller may use account connections: a signed-in person. */
  readonly accountConnectionsAvailable: (
    session: WebCoreSession,
  ) => Promise<boolean>;
  /** Whether a curated account is usable under the request's brand. */
  readonly mcpAccountBrandUsable: (
    userId: number,
    ref: { readonly serverId: string; readonly configId: string },
    brandExternalId: string,
  ) => Promise<boolean>;
  /** The guarded account add (CAN-8460 Use here) under the workspace lock. */
  readonly addMcpAccount: (
    tx: Prisma.TransactionClient,
    userId: number,
    workspaceId: string,
    input: {
      readonly ref: { readonly serverId: string; readonly configId: string };
      readonly replaceConfigIds: readonly string[];
      readonly onlyIfNoneSelected: boolean;
      readonly expectedOrganizationId?: string;
    },
  ) => Promise<{
    readonly written: boolean;
    readonly skipped?:
      | 'alreadySelected'
      | 'ownerChanged'
      | 'unresolvedSelection';
  }>;
}

export const DEFAULT_DEPS: WebCoreWorkspaceCommandDeps = {
  // Loaded lazily: the cloud services bring the persistence layer.
  withTransactionalIdempotency: async (
    session,
    operation,
    key,
    params,
    run,
    claimTtlMs,
    beforeTransaction,
  ) =>
    (await import('@/lib/web-core/idempotency')).withTransactionalIdempotency(
      session,
      operation,
      key,
      params,
      run,
      claimTtlMs,
      beforeTransaction,
    ),
  accountConnectionsAvailable: async (session) =>
    (
      await import('@/lib/web-core/catalogs/recommended-connectors')
    ).accountConnectionsAvailable(session),
  mcpAccountBrandUsable: async (userId, ref, brandExternalId) =>
    (await import('@/lib/cloud/cloud-service')).mcpAccountBrandUsable(
      userId,
      ref,
      brandExternalId,
    ),
  addMcpAccount: async (tx, userId, workspaceId, input) =>
    (await import('@/lib/cloud/cloud-service')).addWorkspaceMcpAccount(
      tx,
      userId,
      workspaceId,
      input,
    ),
  updateWorkspace: async (
    user,
    workspaceId,
    patch,
    expectedRevision,
    expectedDefaultPluginSelectionsRevision,
  ) =>
    (await import('@/lib/cloud/cloud-service')).updateWorkspaceSettings(
      user,
      workspaceId,
      patch,
      {
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(expectedDefaultPluginSelectionsRevision === undefined
          ? {}
          : { expectedDefaultPluginSelectionsRevision }),
      },
    ),
  readDefaultPluginSelectionsRevision: async (session, workspaceId) =>
    (
      await (
        await import('@/lib/cloud/cloud-service')
      ).getWorkspaceSettings(session.user.id, workspaceId)
    ).defaultPluginSelectionsRevision,
  readWorkspace: async (session, workspaceId) => {
    const workspace = await getWebCoreWorkspace(session, { workspaceId });
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.cloudWorkspace.findUnique({
      where: { externalId: workspaceId },
      select: { updatedAt: true },
    });
    if (row === null || workspace.revision === undefined)
      throw refuse('internal', 'The project could not be read back.');
    return {
      ...workspace,
      revision: workspace.revision,
      createdAt: workspace.createdAt ?? row.updatedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  },
  readWorktree: async (userId, worktreeId) => {
    const [{ readOwnedWorktreeRow }, { toCloudWorktreeSummaryDto }] =
      await Promise.all([
        import('@/lib/cloud/cloud-worktree-store'),
        import('@/lib/cloud/cloud-worktree-projection'),
      ]);
    const row = await readOwnedWorktreeRow(userId, worktreeId);
    return row === null
      ? null
      : {
          summary: toCloudWorktreeSummaryDto(
            row,
            row.cloudWorkspace.externalId,
          ),
          updatedAt: row.updatedAt,
        };
  },
  updateWorktree: async (userId, worktreeId, patch) =>
    (await import('@/lib/cloud/cloud-worktrees')).updateCloudWorktree(
      userId,
      worktreeId,
      patch,
    ),
  archiveWorktree: async (userId, worktreeId, request) =>
    (await import('@/lib/cloud/cloud-worktrees')).archiveCloudWorktree(
      userId,
      worktreeId,
      request,
    ),
  setWorktreeLifecycle: async (userId, worktreeId, request) =>
    (await import('@/lib/cloud/cloud-worktrees')).setCloudWorktreeLifecycle(
      userId,
      worktreeId,
      request,
    ),
  withIdempotency: async (session, operation, key, params, run) =>
    (await import('@/lib/web-core/idempotency')).withIdempotency(
      session,
      operation,
      key,
      params,
      run,
    ),
};

/** Runs a keyed command once per idempotency key; a retry replays its result. */
export function keyed<Result extends ZodType>(
  deps: Pick<WebCoreWorkspaceCommandDeps, 'withIdempotency'>,
  session: Pick<WebCoreSession, 'principalId'>,
  operation: { readonly name: string; readonly result: Result },
  params: { readonly _meta: { readonly idempotencyKey: string } },
  run: () => Promise<z.output<Result>>,
): Promise<z.output<Result>> {
  return deps.withIdempotency(
    session,
    operation,
    params._meta.idempotencyKey,
    params,
    run,
  );
}

export function notFound(namespace: Namespace): WebCoreError {
  return refuse(
    'not_found',
    namespace === 'core.workspace'
      ? 'Workspace not found.'
      : 'Worktree not found.',
    { code: `${namespace}.notFound` },
  );
}

function unsupported(fields: readonly string[]): WebCoreError {
  return refuse(
    'capability_unavailable',
    `This core cannot change ${fields.join(', ')}.`,
  );
}

export function notServed(what: readonly string[]): WebCoreError {
  return refuse(
    'capability_unavailable',
    `This core does not serve ${what.join(', ')}.`,
  );
}

/**
 * Refuses the worktree command params this core does not check yet, before
 * any read or key: a selected scope and the creation guard.
 */
export function refuseUnservedWorktreeParams(
  session: WebCoreSession,
  params: {
    readonly scope?: CanopyWorkspaceScope;
    readonly expectedCreatedAt?: string;
    readonly worktreeOrder?: readonly string[];
  },
): void {
  const scope = unservedScope(session, params.scope, []);
  if (scope) throw scope;
  if (params.expectedCreatedAt !== undefined)
    throw notServed(['expectedCreatedAt']);
  // `core.worktree.update` schema revision 2 (CAN-9912): the cloud keeps no
  // worktree order, and the web core does not advertise the revision.
  if (params.worktreeOrder !== undefined) throw notServed(['worktreeOrder']);
}

/** A cloud refusal as the catalog's typed error; anything else propagates. */
export function cloudRefusal(
  namespace: Namespace,
  error: unknown,
): WebCoreError {
  if (error instanceof CloudNotFoundError) return notFound(namespace);
  const changed =
    (error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-changed') ||
    (namespace === 'core.workspace' &&
      error instanceof CloudLifecycleConflictError);
  if (changed)
    return refuse('conflict', 'The revision changed. Reread and retry.', {
      code: `${namespace}.revisionConflict`,
      retry: { kind: 'after_refresh', resource: namespace },
    });
  if (
    error instanceof CloudWorktreeError &&
    (error.code === 'cloud-worktree-request-invalid' ||
      error.code === 'cloud-worktree-branch-invalid')
  )
    // REST answers these coded, so the page shows their copy (CAN-6924).
    return refuse('invalid_argument', error.message, {
      details: { reason: 'cloud_refused', cloudCode: error.code },
    });
  if (
    error instanceof CloudWorktreeError ||
    error instanceof CloudLifecycleConflictError
  )
    return refuse('failed_precondition', error.message, {
      code: `${namespace}.invalidState`,
      details: {
        reason: 'cloud_refused',
        cloudCode:
          error instanceof CloudWorktreeError
            ? error.code
            : 'cloud-lifecycle-conflict',
        // The worktrees to archive first, when the cloud names them.
        ...(error instanceof CloudWorktreeError && error.details?.worktreeIds
          ? { worktreeIds: [...error.details.worktreeIds] }
          : {}),
      },
      retry: { kind: 'after_refresh', resource: namespace },
    });
  throw error;
}

/** Runs a cloud write, answering its refusals as typed errors. */
export async function write<Result>(
  namespace: Namespace,
  run: () => Promise<Result>,
): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    throw cloudRefusal(namespace, error);
  }
}

/** The command result of a worktree read back after its write. */
function worktreeResult(
  read: WebCoreCommandWorktree,
): CoreWorktreeCommandResult {
  const projected = projectWorktree(read.summary);
  // Every cloud worktree repository records a base (REG-3022).
  if (projected.revision === undefined || !projected.baseBranch)
    throw refuse('internal', 'The worktree has no base branch.');
  return {
    ...projected,
    revision: projected.revision,
    baseBranch: projected.baseBranch,
    createdAt: projected.createdAt,
    updatedAt: read.updatedAt.toISOString(),
  };
}

export async function readWorktreeOrNotFound(
  deps: Pick<WebCoreWorkspaceCommandDeps, 'readWorktree'>,
  session: WebCoreSession,
  worktreeId: string,
): Promise<WebCoreCommandWorktree> {
  const read = await deps.readWorktree(session.user.id, worktreeId);
  if (read === null) throw notFound('core.worktree');
  return read;
}

const PinnedRevision = z.object({ revision: z.number().int().nonnegative() });

/**
 * The revision an unrevisioned update writes at, kept under its key in its
 * own record: none on the key's first attempt, which patches the current
 * row; on a retry, the revision that attempt read. A retry after a write
 * that committed (and then failed) is a conflict, never a second write over
 * a newer change: the update's own record is released on that failure.
 */
async function retryRevision(
  deps: Pick<WebCoreWorkspaceCommandDeps, 'readWorkspace' | 'withIdempotency'>,
  session: WebCoreSession,
  operation: 'core.workspace.update' | 'core.workspace.cowork.update',
  params: CoreWorkspaceUpdateParams | CoreWorkspaceCoworkUpdateParams,
): Promise<number | undefined> {
  let firstAttempt = false;
  const { revision } = await deps.withIdempotency(
    session,
    { name: `${operation}#revision`, result: PinnedRevision },
    params._meta.idempotencyKey,
    params,
    async () => {
      firstAttempt = true;
      const read = await deps.readWorkspace(session, params.workspaceId);
      return { revision: read.revision };
    },
  );
  return firstAttempt ? undefined : revision;
}

/**
 * `retryRevision` for plugin defaults, which REST guards by their own
 * revision (REG-3015), never the project's: none on the key's first attempt;
 * on a retry, the defaults revision that attempt read, so a replay after a
 * save that committed is a conflict, never an overwrite of a newer edit.
 */
async function retryDefaultsRevision(
  deps: Pick<
    WebCoreWorkspaceCommandDeps,
    'readDefaultPluginSelectionsRevision' | 'withIdempotency'
  >,
  session: WebCoreSession,
  params: CoreWorkspacePluginsUpdateParams,
): Promise<number | undefined> {
  let firstAttempt = false;
  const { revision } = await deps.withIdempotency(
    session,
    {
      name: 'core.workspace.plugins.update#defaultsRevision',
      result: PinnedRevision,
    },
    params._meta.idempotencyKey,
    params,
    async () => {
      firstAttempt = true;
      return {
        revision: await deps
          .readDefaultPluginSelectionsRevision(session, params.workspaceId)
          .catch((error: unknown) => {
            throw cloudRefusal('core.workspace', error);
          }),
      };
    },
  );
  return firstAttempt ? undefined : revision;
}

/** The fields a caller sent, for the REST parser, which reads `null` as a clear. */
function sent(
  fields: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
}

/**
 * The REST save's refusal for a failure the typed mapping above does not
 * name: the route's own mapping, then its `cloudRoute` wrapper's (a locked
 * model, a refused work owner). A Core failure is no refusal of the
 * caller's, so it stays internal, as does anything neither maps.
 */
async function settingsRefusal(error: unknown): Promise<WebCoreError> {
  // Loaded on use: the route mappings bring the cloud services and auth.
  const [
    { CoreApiError },
    { workspaceSettingsErrorResponse },
    { cloudRouteFailureResponse },
    { fromResponse },
  ] = await Promise.all([
    import('@/lib/agentic-core/core-facade'),
    import('@/lib/cloud/workspace-settings-error-response'),
    import('@/lib/observability/api-route'),
    import('@/lib/web-core/chat'),
  ]);
  if (error instanceof CoreApiError) throw error;
  const response =
    workspaceSettingsErrorResponse(error) ??
    (await cloudRouteFailureResponse(
      error,
      'workspaces/[workspaceId]',
      'PATCH',
    ));
  return fromResponse(response, true);
}

/** Runs the REST settings save, answering its refusals as typed errors. */
async function saveSettings(
  deps: Pick<WebCoreWorkspaceCommandDeps, 'updateWorkspace'>,
  session: WebCoreSession,
  workspaceId: string,
  patch: CloudWorkspaceSettingsPatch,
  expectedRevision: number | undefined,
  expectedDefaultPluginSelectionsRevision?: number,
): Promise<
  | { readonly warnings?: readonly string[]; readonly settings?: unknown }
  | undefined
> {
  try {
    return await (expectedDefaultPluginSelectionsRevision === undefined
      ? deps.updateWorkspace(session.user, workspaceId, patch, expectedRevision)
      : deps.updateWorkspace(
          session.user,
          workspaceId,
          patch,
          expectedRevision,
          expectedDefaultPluginSelectionsRevision,
        ));
  } catch (error) {
    // REST's 409 with its code: the defaults changed or a chat kept changing;
    // both change nothing and clear on a reread and retry (REG-3015).
    if (error instanceof CloudWorkspaceDefaultsConflictError)
      throw refuse('conflict', error.message, {
        ...(error.code === WORKSPACE_DEFAULTS_CONFLICT_CODES.changed
          ? { code: 'core.workspace.revisionConflict' }
          : {}),
        details: { reason: 'cloud_refused', cloudCode: error.code },
        retry: { kind: 'after_refresh', resource: 'core.workspace' },
      });
    let refusal: WebCoreError;
    try {
      refusal = cloudRefusal('core.workspace', error);
    } catch {
      refusal = await settingsRefusal(error);
    }
    throw refusal;
  }
}

export async function updateWebCoreWorkspace(
  session: WebCoreSession,
  params: CoreWorkspaceUpdateParams,
  deps: WebCoreWorkspaceCommandDeps = DEFAULT_DEPS,
): Promise<CoreWorkspaceUpdateResult> {
  const {
    name,
    color,
    hostModeEnabled,
    hostPorts,
    egressAllowedHosts,
    ...rest
  } = params.patch;
  const unserved = Object.keys(rest);
  if (unserved.length > 0) throw unsupported(unserved);
  // The cloud has no separate Cowork kind to check it against.
  if (params.requireKind !== undefined) throw notServed(['requireKind']);
  // The REST route's own validation, so both surfaces accept the same values.
  const parsed = parseWorkspaceSettingsPatch(
    sent({ name, color, hostModeEnabled, hostPorts, egressAllowedHosts }),
  );
  if (!parsed.ok) throw refuse('invalid_argument', parsed.error);
  return keyed(
    deps,
    session,
    {
      name: 'core.workspace.update',
      result: definitions['core.workspace.update'].result,
    },
    params,
    async () => {
      const expectedRevision =
        params.expectedRevision ??
        (await retryRevision(deps, session, 'core.workspace.update', params));
      const saved = await saveSettings(
        deps,
        session,
        params.workspaceId,
        parsed.patch,
        expectedRevision,
      );
      // As the REST update answers, without the project's chat rows, which
      // would also grow the replay record (CAN-6111).
      const { chats: _chats, ...workspace } = await deps.readWorkspace(
        session,
        params.workspaceId,
      );
      // The save landed; a best-effort side effect did not (REG-2859).
      return saved?.warnings === undefined
        ? workspace
        : { ...workspace, warnings: [...saved.warnings] };
    },
  );
}

/**
 * The REST save's description, default model and start page (CAN-6114). The
 * cloud has no separate Cowork kind for them, so every cloud project is
 * served. A full settings save is this call and `core.workspace.update`.
 */
export async function updateWebCoreCoworkSettings(
  session: WebCoreSession,
  params: CoreWorkspaceCoworkUpdateParams,
  deps: WebCoreWorkspaceCommandDeps = DEFAULT_DEPS,
): Promise<CoreWorkspaceCoworkUpdateResult> {
  const {
    description,
    defaultModel,
    startPage,
    deletionRetentionDays,
    ...rest
  } = params.settings;
  const unserved = Object.keys(rest);
  if (unserved.length > 0) throw unsupported(unserved);
  if (deletionRetentionDays !== undefined) {
    // Revision 2 (CAN-6093): the cloud Trash retention REST's PATCH saves.
    if (params.revision === undefined)
      throw refuse(
        'invalid_argument',
        'deletionRetentionDays is revision 2 of this operation.',
      );
    // REST's trash gate on the same field.
    if (session.user.isAnonymous)
      throw refuse('unauthenticated', 'Log in to change Trash retention.');
  }
  const parsed = parseWorkspaceSettingsPatch(
    sent({
      description,
      defaultModelDefinitionId: defaultModel,
      startPage,
      deletionRetentionDays,
    }),
  );
  if (!parsed.ok) throw refuse('invalid_argument', parsed.error);
  return keyed(
    deps,
    session,
    {
      name: 'core.workspace.cowork.update',
      result:
        CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
          'core.workspace.cowork.update'
        ].result,
    },
    params,
    async () => {
      const expectedRevision =
        params.expectedRevision ??
        (await retryRevision(
          deps,
          session,
          'core.workspace.cowork.update',
          params,
        ));
      const saved = await saveSettings(
        deps,
        session,
        params.workspaceId,
        parsed.patch,
        expectedRevision,
      );
      // Any save retries a host-port sync that failed before (REG-2859).
      const result: CoreWorkspaceCoworkUpdateResult = {
        workspaceId: params.workspaceId,
        // Revision 2: the stored settings, as the PATCH answers `workspace`.
        ...(params.revision === undefined || saved?.settings === undefined
          ? {}
          : {
              cloudSettings: CoreWorkspaceCloudSettingsSchema.parse(
                JSON.parse(JSON.stringify(saved.settings)),
              ),
            }),
      };
      return saved?.warnings === undefined
        ? result
        : { ...result, warnings: [...saved.warnings] };
    },
  );
}

/**
 * A settings refusal inside `core.workspace.instructions.update`'s error
 * schema: none of the `core.workspace` codes, and a query's retry.
 */
function instructionsRefusal(error: WebCoreError): WebCoreError {
  const payload: CanopyErrorPayload = { ...error.payload };
  delete payload.code;
  const { retry } = payload;
  return new WebCoreError({
    ...payload,
    retry:
      retry.kind === 'same_idempotency_key'
        ? {
            kind: 'same_request',
            ...(retry.delayMs === undefined ? {} : { delayMs: retry.delayMs }),
          }
        : retry,
  });
}

export async function updateWebCoreInstructions(
  session: WebCoreSession,
  params: CoreWorkspaceInstructionsUpdateParams,
  deps: WebCoreWorkspaceCommandDeps = DEFAULT_DEPS,
): Promise<CoreWorkspaceInstructionsUpdateResult> {
  const parsed = parseWorkspaceSettingsPatch({
    defaultAgentInstructions: params.content,
  });
  if (!parsed.ok) throw refuse('invalid_argument', parsed.error);
  // Inherent: the same content converges, so no key is taken.
  const saved = await saveSettings(
    deps,
    session,
    params.workspaceId,
    parsed.patch,
    undefined,
  ).catch((error: unknown) => {
    throw error instanceof WebCoreError ? instructionsRefusal(error) : error;
  });
  // Any save retries a host-port sync that failed before (REG-2859); only a
  // revision 2 caller reads its warning, as the revision 1 result is closed.
  return params.revision === undefined || saved?.warnings === undefined
    ? {}
    : { warnings: [...saved.warnings] };
}

const PLUGINS_ERROR =
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS['core.workspace.plugins.update']
    .error;

/**
 * A settings refusal inside `core.workspace.plugins.update`'s error schema: a
 * code it does not declare (a running combine's `invalidState`) is dropped,
 * keeping the refusal's details and retry.
 */
function pluginsRefusal(error: WebCoreError): WebCoreError {
  if (PLUGINS_ERROR.safeParse(error.payload).success) return error;
  const payload: CanopyErrorPayload = { ...error.payload };
  delete payload.code;
  return new WebCoreError(payload);
}

/**
 * The guarded account add (CAN-8460 Use here) for a cloud workspace: keyed,
 * with the owner, the guard and the write under the workspace lock. A cloud
 * workspace belongs to an organization without being one of its tracked
 * projects, so an expected project is not served here.
 */
async function addWebCoreMcpAccount(
  session: WebCoreSession,
  params: CoreWorkspacePluginsUpdateParams,
  change: Extract<
    CoreWorkspacePluginsUpdateParams['change'],
    { kind: 'addMcpAccount' }
  >,
  deps: WebCoreWorkspaceCommandDeps,
): Promise<CoreWorkspacePluginsUpdateResult> {
  if (params.expectedRevision !== undefined)
    throw notServed(['expectedRevision']);
  if (change.expectedOwner?.projectId !== undefined)
    throw notServed(['expectedOwner.projectId']);
  if (session.user.isAnonymous)
    throw refuse('unauthenticated', 'Sign in to turn on your account here.');
  // The write and its receipt commit in one transaction: a retry after a
  // lost reply replays the outcome, never the write.
  return deps.withTransactionalIdempotency(
    session,
    {
      name: 'core.workspace.plugins.update',
      result:
        CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
          'core.workspace.plugins.update'
        ].result,
    },
    params._meta.idempotencyKey,
    params,
    async (tx) => {
      let outcome: Awaited<
        ReturnType<WebCoreWorkspaceCommandDeps['addMcpAccount']>
      >;
      try {
        outcome = await deps.addMcpAccount(
          tx,
          session.user.id,
          params.workspaceId,
          {
            ref: change.ref,
            replaceConfigIds: change.replaceConfigIds,
            onlyIfNoneSelected: change.onlyIfNoneSelected,
            ...(change.expectedOwner === undefined
              ? {}
              : {
                  expectedOrganizationId: change.expectedOwner.organizationId,
                }),
          },
        );
      } catch (error) {
        if (error instanceof CloudMcpAccountRefError)
          throw refuse('failed_precondition', error.message, {
            details: { reason: 'not_your_account' },
          });
        if (error instanceof CloudMcpAccountUnusableError)
          throw refuse('failed_precondition', error.message, {
            details: { reason: 'account_needs_attention' },
          });
        if (error instanceof CloudWorkspaceDefaultsLimitError)
          throw refuse('failed_precondition', error.message, {
            details: { reason: 'defaults_limit' },
          });
        // A chat kept changing while the write pinned its selection: nothing
        // changed, and a retry clears it.
        if (error instanceof CloudWorkspaceDefaultsConflictError)
          throw refuse('conflict', error.message, {
            details: { reason: 'cloud_refused', cloudCode: error.code },
            retry: { kind: 'after_refresh', resource: 'core.workspace' },
          });
        throw pluginsRefusal(cloudRefusal('core.workspace', error));
      }
      return {
        workspaceId: params.workspaceId,
        written: outcome.written,
        ...(outcome.skipped === undefined ? {} : { skipped: outcome.skipped }),
      };
    },
    undefined,
    // Checked for a new claim only, so a retry after a lost reply replays its
    // outcome even if the catalog changed since. Checked before the
    // transaction: a catalog cache miss reads the database, which must not
    // wait on the connection the transaction holds.
    async () => {
      // Cloud chats load no account connection before its rollout reaches
      // the caller, so the add would save one they skip.
      if (!(await deps.accountConnectionsAvailable(session)))
        throw refuse(
          'failed_precondition',
          'Your own accounts aren’t available here yet.',
          { details: { reason: 'account_connections_unavailable' } },
        );
      if (
        !(await deps.mcpAccountBrandUsable(
          session.user.id,
          change.ref,
          session.brandId,
        ))
      )
        throw refuse(
          'failed_precondition',
          'This account needs attention first: sign in or turn it on.',
          { details: { reason: 'account_needs_attention' } },
        );
    },
  );
}

export async function updateWebCorePlugins(
  session: WebCoreSession,
  params: CoreWorkspacePluginsUpdateParams,
  deps: WebCoreWorkspaceCommandDeps = DEFAULT_DEPS,
): Promise<CoreWorkspacePluginsUpdateResult> {
  const { change } = params;
  if (change.kind === 'addMcpAccount')
    return addWebCoreMcpAccount(session, params, change, deps);
  // REST saves only the defaults; the recommended picks are no REST save.
  if (change.kind !== 'setDefaults') throw unsupported([change.kind]);
  // REST guards a defaults save by the defaults' own revision only: its
  // service refuses a project revision beside one.
  if (params.expectedRevision !== undefined)
    throw notServed(['expectedRevision']);
  const parsed = parseWorkspaceSettingsPatch(
    sent({
      defaultPluginSelections: change.defaultPluginSelections,
      expectedDefaultPluginSelectionsRevision:
        change.expectedDefaultPluginSelectionsRevision,
    }),
  );
  if (!parsed.ok) throw refuse('invalid_argument', parsed.error);
  return keyed(
    deps,
    session,
    {
      name: 'core.workspace.plugins.update',
      result:
        CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
          'core.workspace.plugins.update'
        ].result,
    },
    params,
    async () => {
      const expectedDefaults =
        parsed.expectedDefaultPluginSelectionsRevision ??
        (await retryDefaultsRevision(deps, session, params).catch(
          (error: unknown) => {
            throw error instanceof WebCoreError ? pluginsRefusal(error) : error;
          },
        ));
      // Never the project revision: REST's service refuses it beside a defaults save.
      const saved = await saveSettings(
        deps,
        session,
        params.workspaceId,
        parsed.patch,
        undefined,
        expectedDefaults,
      ).catch((error: unknown) => {
        throw error instanceof WebCoreError ? pluginsRefusal(error) : error;
      });
      const result: CoreWorkspacePluginsUpdateResult = {
        workspaceId: params.workspaceId,
        written: true,
      };
      return saved?.warnings === undefined
        ? result
        : { ...result, warnings: [...saved.warnings] };
    },
  );
}

/**
 * A patch refused with the desktop's reason (`invalid-patch`, CAN-9498). The
 * cloud's code stays, since the page's copy reads it.
 */
function invalidPatch(message: string, cloudCode?: string): WebCoreError {
  return refuse('invalid_argument', message, {
    details: {
      reason: 'invalid-patch',
      ...(cloudCode === undefined ? {} : { cloudCode }),
    },
  });
}

/** The cloud metadata patch for a catalog worktree patch; throws refusals. */
function worktreePatch(
  params: CoreWorktreeUpdateParams,
): CloudWorktreeUpdatePatch {
  const { targetId, ...fields } = params.patch;
  // As the desktop answers it (A5): a null target is dropped.
  if (targetId !== undefined && targetId !== null)
    throw refuse(
      'capability_unavailable',
      "This host can't route a worktree to an execution target.",
      { details: { reason: 'target-unavailable' } },
    );
  if (Object.keys(fields).length === 0)
    throw refuse('invalid_argument', 'Patch is empty.');
  const { label, hidden, trackedBaseBranch, trackedRepoBaseBranches, ...rest } =
    fields;
  const unserved = Object.keys(rest);
  if (unserved.length > 0) throw unsupported(unserved);
  const repoBases = Object.entries(trackedRepoBaseBranches ?? {});
  // One base per call, as the cloud write takes it and every web caller sends.
  if (repoBases.length > (trackedBaseBranch === undefined ? 1 : 0))
    throw unsupported(['more than one base branch at once']);
  const [repoBase] = repoBases;
  const base = repoBase === undefined ? trackedBaseBranch : repoBase[1];
  // Every cloud worktree compares against a base; none can be cleared.
  if (base === null) throw unsupported(['a cleared base branch']);
  return {
    // The catalog clears a label with null or an empty one.
    ...(label === undefined
      ? {}
      : { label: label === null || label.trim() === '' ? null : label }),
    ...(hidden === undefined ? {} : { hidden }),
    ...(base === undefined ? {} : { baseBranch: base }),
    ...(repoBase === undefined ? {} : { repoId: repoBase[0] }),
    expectedAggregateRevision: params.expectedRevision,
  };
}

export async function updateWebCoreWorktree(
  session: WebCoreSession,
  params: CoreWorktreeUpdateParams,
  deps: WebCoreWorkspaceCommandDeps = DEFAULT_DEPS,
): Promise<CoreWorktreeCommandResult> {
  refuseUnservedWorktreeParams(session, params);
  const patch = worktreePatch(params);
  // The dropped null target is not part of the key's request, as on desktop.
  const { targetId, ...served } = params.patch;
  const request: CoreWorktreeUpdateParams =
    targetId === null ? { ...params, patch: served } : params;
  return keyed(
    deps,
    session,
    {
      name: 'core.worktree.update',
      result: definitions['core.worktree.update'].result,
    },
    request,
    async () => {
      // trackedBaseBranch (or the root alias) is the root's: name it by its
      // row id, which the store matches for any repository count.
      const root =
        patch.baseBranch !== undefined &&
        (patch.repoId === undefined || patch.repoId === WORKSPACE_ROOT_REPO_ID)
          ? (await readWorktreeOrNotFound(deps, session, params.worktreeId))
              .summary.repositories[0]
          : undefined;
      const routed =
        root === undefined ? patch : { ...patch, repoId: root.externalId };
      try {
        await deps.updateWorktree(session.user.id, params.worktreeId, routed);
      } catch (error) {
        if (
          error instanceof CloudWorktreeError &&
          (error.code === 'cloud-worktree-request-invalid' ||
            error.code === 'cloud-worktree-branch-invalid')
        )
          throw invalidPatch(error.message, error.code);
        // The store answers a repository the worktree lacks as a missing
        // worktree; a worktree that still reads back lacks the repository.
        if (
          error instanceof CloudNotFoundError &&
          root === undefined &&
          routed.repoId !== undefined
        ) {
          await readWorktreeOrNotFound(deps, session, params.worktreeId);
          throw invalidPatch('This worktree has no such repository.');
        }
        throw cloudRefusal('core.worktree', error);
      }
      return worktreeResult(
        await readWorktreeOrNotFound(deps, session, params.worktreeId),
      );
    },
  );
}

type ArchiveLifecycleParams = Pick<
  CoreWorktreeArchiveParams,
  | 'wake'
  | 'cancelProvisioning'
  | 'choice'
  | 'continueArchive'
  | 'expectedArchiveAttempt'
>;

/**
 * An archive with a lifecycle param (CAN-6110): the lifecycle route's body
 * over its service, refused and answered as that route answers it. The
 * body's revision is the lifecycle revision the read carries; the service's
 * locked writers check this operation's aggregate revision, as a plain
 * archive's do, and a stale one is refused as a plain archive refuses it. A
 * choice is fenced by its archive attempt alone, as the route's is.
 */
async function archiveThroughLifecycleRoute(
  session: WebCoreSession,
  params: CoreWorktreeArchiveParams,
  lifecycle: ArchiveLifecycleParams,
  deps: WebCoreWorkspaceCommandDeps,
): Promise<CoreWorktreeArchiveResult> {
  const {
    applyCloudWorktreeLifecycleAction,
    cloudWorktreeErrorResponse,
    cloudWorktreeNotFoundResponse,
  } = await routes();
  if (!isUuid(params.worktreeId))
    throw await refusal(cloudWorktreeNotFoundResponse(), false);
  const answersArchive =
    lifecycle.choice !== undefined || lifecycle.continueArchive !== undefined;
  const fencedByAttempt =
    lifecycle.choice !== undefined && lifecycle.continueArchive === undefined;
  const action = async (revision: number) => {
    const parsed = parseCloudWorktreeLifecycleAction(
      json({
        ...(params.archived && answersArchive
          ? {}
          : { state: params.archived ? 'archived' : 'active' }),
        ...(fencedByAttempt ? {} : { expectedRevision: revision }),
        ...lifecycle,
      }),
    );
    if (parsed.ok) return parsed.value;
    throw await refusal(
      cloudWorktreeErrorResponse(new CloudWorktreeError(parsed.code)),
      false,
    );
  };
  // Parsed, and a wake's consent proven, before any read, as the route does.
  if (cloudWorktreeLifecycleActionWakes(await action(params.expectedRevision)))
    requireWakeProof(session);
  const before = await readWorktreeOrNotFound(deps, session, params.worktreeId);
  const aggregate = fencedByAttempt ? undefined : params.expectedRevision;
  const answer = await applyCloudWorktreeLifecycleAction(
    session.user.id,
    canonicalizeUuid(params.worktreeId),
    await action(before.summary.lifecycleRevision),
    aggregate,
  ).catch(async (error: unknown) => {
    if (
      aggregate !== undefined &&
      error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-changed'
    )
      throw cloudRefusal('core.worktree', error);
    return worktreeFailure(false, 'worktrees/[worktreeId]/lifecycle')(error);
  });
  const after = await readWorktreeOrNotFound(deps, session, params.worktreeId);
  const { archive } = after.summary;
  return {
    ...worktreeResult(after),
    pending: answer.pending,
    archive: archive === null ? null : record(archive),
    ...(answer.pending ? { retryAfterMs: WORKTREE_RETRY_AFTER_MS } : {}),
  };
}

export async function archiveWebCoreWorktree(
  session: WebCoreSession,
  params: CoreWorktreeArchiveParams,
  deps: WebCoreWorkspaceCommandDeps = DEFAULT_DEPS,
): Promise<CoreWorktreeArchiveResult> {
  refuseUnservedWorktreeParams(session, params);
  const { wake, cancelProvisioning, choice, continueArchive } = params;
  const lifecycle = {
    wake,
    cancelProvisioning,
    choice,
    continueArchive,
    expectedArchiveAttempt: params.expectedArchiveAttempt,
  };
  if (Object.values(lifecycle).some((value) => value !== undefined))
    return archiveThroughLifecycleRoute(session, params, lifecycle, deps);
  // The lifecycle revision the services check alongside the aggregate one.
  const before = await readWorktreeOrNotFound(deps, session, params.worktreeId);
  const revisions = {
    expectedRevision: before.summary.lifecycleRevision,
    expectedAggregateRevision: params.expectedRevision,
  };
  // Only a running worktree archives through the job, as the REST lifecycle
  // action decides; one already stopped (restored but never woken) takes the
  // lifecycle change, which the job would refuse.
  const throughJob =
    params.archived &&
    before.summary.lifecycle === 'active' &&
    (before.summary.state === 'READY' || before.summary.state === 'ARCHIVING');
  await write('core.worktree', () =>
    throughJob
      ? deps.archiveWorktree(session.user.id, params.worktreeId, {
          ...revisions,
          wake: false,
        })
      : deps.setWorktreeLifecycle(session.user.id, params.worktreeId, {
          ...revisions,
          state: params.archived ? 'archived' : 'active',
        }),
  );
  const after = await readWorktreeOrNotFound(deps, session, params.worktreeId);
  // Still running after an archive: another client cancelled it.
  if (
    throughJob &&
    after.summary.state === 'READY' &&
    after.summary.lifecycle === 'active'
  )
    throw cloudRefusal(
      'core.worktree',
      new CloudWorktreeError('cloud-worktree-changed'),
    );
  const block = after.summary.archive?.block;
  if (params.archived && block)
    throw block.choices.includes('wake')
      ? sandboxSleeping('core.worktree', true)
      : refuse('failed_precondition', block.message, {
          code: 'core.worktree.invalidState',
          details: { reason: 'checkpoint_blocked', cloudCode: block.code },
          retry: { kind: 'after_refresh', resource: 'core.worktree' },
        });
  return worktreeResult(after);
}

export const WEB_CORE_WORKSPACE_COMMAND_OPERATIONS = {
  'core.workspace.update': defineWebCoreOperation(
    'core.workspace.update',
    definitions['core.workspace.update'],
    ({ session, params }) => updateWebCoreWorkspace(session, params),
  ),
  'core.workspace.cowork.update': defineWebCoreOperation(
    'core.workspace.cowork.update',
    CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
      'core.workspace.cowork.update'
    ],
    ({ session, params }) => updateWebCoreCoworkSettings(session, params),
  ),
  'core.workspace.instructions.update': defineWebCoreOperation(
    'core.workspace.instructions.update',
    CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS[
      'core.workspace.instructions.update'
    ],
    ({ session, params }) => updateWebCoreInstructions(session, params),
  ),
  'core.workspace.plugins.update': defineWebCoreOperation(
    'core.workspace.plugins.update',
    CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
      'core.workspace.plugins.update'
    ],
    ({ session, params }) => updateWebCorePlugins(session, params),
  ),
  'core.worktree.update': defineWebCoreOperation(
    'core.worktree.update',
    definitions['core.worktree.update'],
    ({ session, params }) => updateWebCoreWorktree(session, params),
  ),
  'core.worktree.archive': defineWebCoreOperation(
    'core.worktree.archive',
    definitions['core.worktree.archive'],
    ({ session, params }) => archiveWebCoreWorktree(session, params),
  ),
};
