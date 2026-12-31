import { createHash } from 'node:crypto';
import {
  CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS,
  CORE_WORKSPACE_PERSONAL_UPGRADE_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_NAME_LENGTH,
  CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_REASON_LENGTH,
  type CanopyCallerDescriptor,
  type CoreWorkspacePersonalUpgradeConvertParams,
  type CoreWorkspacePersonalUpgradeConvertResult,
  type CoreWorkspacePersonalUpgradeErrorCode,
  type CoreWorkspacePersonalUpgradeOperation,
  type CoreWorkspacePersonalUpgradeStatusParams,
  type CoreWorkspacePersonalUpgradeStatusResult,
} from '@canopy/protocol/canopy-core';
import {
  PersonalProjectConversionRequestSchema,
  type PersonalProjectConversionRequest,
  type PersonalProjectOperation,
  type PersonalProjectOutcome,
} from '@canopy/protocol/organizations';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../storage';
import {
  PersonalUpgradeJournalUnreadableError,
  PersonalUpgradeStorageNotOwnedError,
  type PersonalUpgradeJournal,
} from './personal-upgrade-journal';

/*
 * CAN-9912 L6: core-runtime orchestration for personal-to-organization
 * project conversion (`core.workspace.personalUpgrade.convert`), status
 * inspection + terminal acknowledgement (`core.workspace.personalUpgrade.status`),
 * and startup recovery (`resume()`).
 */

export const CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_OPERATIONS: readonly string[] =
  [
    'core.workspace.personalUpgrade.status',
    'core.workspace.personalUpgrade.convert',
  ];

export const CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS.write];

export class PersonalUpgradeInvalidCanopyJsonError extends Error {
  constructor(message = 'Invalid canopy.json') {
    super(message);
    this.name = 'PersonalUpgradeInvalidCanopyJsonError';
  }
}

export class PersonalUpgradeAccountChangedError extends Error {
  constructor(message = 'account-changed') {
    super(message);
    this.name = 'PersonalUpgradeAccountChangedError';
  }
}

export class PersonalUpgradeDestinationUnavailableError extends Error {
  constructor(message = 'Destination unavailable') {
    super(message);
    this.name = 'PersonalUpgradeDestinationUnavailableError';
  }
}

export class PersonalUpgradeInvalidRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersonalUpgradeInvalidRequestError';
  }
}

export class PersonalUpgradeStorageUnavailableError extends Error {
  constructor(message = 'Workspace index unavailable') {
    super(message);
    this.name = 'PersonalUpgradeStorageUnavailableError';
  }
}

export interface PersonalUpgradeWorkspace {
  readonly workspaceId: string;
  readonly name: string;
  readonly kind: 'single-repo' | 'multi-repo';
  readonly path: string;
  readonly owner?: {
    readonly organizationId: string;
    readonly projectId: string;
  };
}

export interface PersonalUpgradeIdentity {
  readonly accountId: string;
  readonly credentialGeneration: number;
  readonly capabilities: readonly string[];
}

export type PersonalUpgradeCreateOutcome =
  | {
      readonly ok: true;
      readonly organizationProjectId: string;
      readonly localWorkspaceId: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'limit-reached'
        | 'refused'
        | 'unavailable'
        | 'setup-failed'
        | 'create-failed';
      readonly reason?: string;
      readonly repositories?: readonly string[];
      readonly organizationProjectId?: string;
    };

export interface PersonalUpgradeCreationOptions {
  readonly scope: 'membership';
  readonly propagateErrors: true;
  readonly beforeMutation: () => Promise<void>;
  readonly onMemberCreated: (projectId: string) => Promise<void>;
  readonly identity: PersonalUpgradeIdentity;
}

export interface PersonalUpgradeMaterializationPort {
  createSingle(
    workspace: PersonalUpgradeWorkspace,
    organizationId: string,
    creationKey: string,
    projectId: string | undefined,
    options: PersonalUpgradeCreationOptions,
  ): Promise<PersonalUpgradeCreateOutcome>;
  createMulti(
    workspace: PersonalUpgradeWorkspace,
    organizationId: string,
    options: PersonalUpgradeCreationOptions,
  ): Promise<PersonalUpgradeCreateOutcome>;
}

export interface PersonalUpgradeConversionDeps {
  identity(): Promise<PersonalUpgradeIdentity>;
  destination(
    organizationId: string,
    identity: PersonalUpgradeIdentity,
  ): Promise<boolean>;
  workspaces(selected?: {
    readonly workspaceIds: readonly string[];
    readonly reportInvalidConfig: (workspaceId: string) => void;
  }): Promise<PersonalUpgradeWorkspace[]>;
  refreshAccount(
    identity: PersonalUpgradeIdentity,
  ): Promise<PersonalUpgradeIdentity>;
  checkContext(organizationId: string): Promise<void>;
  switchContext(organizationId: string): Promise<void>;
  materialization: PersonalUpgradeMaterializationPort;
  share(
    organizationId: string,
    projectId: string,
    identity: PersonalUpgradeIdentity,
  ): Promise<void>;
  refreshCatalog(organizationId: string): Promise<void>;
  journal: PersonalUpgradeJournal;
  now(): string;
  onResumeFailure?(): void;
}

export interface PersonalUpgradeConversionService {
  status(
    operationId: string,
    acknowledgeTerminal?: true,
  ): Promise<PersonalProjectOperation | null>;
  convert(
    request: PersonalProjectConversionRequest,
    options?: {
      readonly retry?: boolean;
      readonly background?: boolean;
    },
  ): Promise<PersonalProjectOperation>;
  resume(): Promise<void>;
}

class ObsoleteProjectResumeError extends Error {}

function isAccountChangedError(error: unknown): boolean {
  return (
    error instanceof PersonalUpgradeAccountChangedError ||
    (error instanceof Error && error.message === 'account-changed')
  );
}

export function createPersonalUpgradeConversionService(
  deps: PersonalUpgradeConversionDeps,
): PersonalUpgradeConversionService {
  let pending: Promise<void> = Promise.resolve();

  function serial<T>(run: () => Promise<T>): Promise<T> {
    const result = pending.then(run);
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function guard(
    identity: PersonalUpgradeIdentity,
    sessionId?: string,
  ): Promise<void> {
    const current = await deps.identity();
    if (
      current.accountId !== identity.accountId ||
      current.credentialGeneration !== identity.credentialGeneration ||
      // Portal is retired (CAN-5986): no desktop session can be current, so
      // work bound to one is refused.
      sessionId !== undefined
    ) {
      throw new PersonalUpgradeAccountChangedError();
    }
  }

  function status(
    operationId: string,
    acknowledgeTerminal?: true,
  ): Promise<PersonalProjectOperation | null> {
    const read = async (): Promise<PersonalProjectOperation | null> => {
      const identity = await deps.identity();
      const operation = (await deps.journal.read()).find(
        (entry) =>
          entry.accountId === identity.accountId &&
          entry.operationId === operationId,
      );
      await guard(identity);
      if (!operation || operation.desktopSessionId !== undefined) return null;
      if (acknowledgeTerminal && operation.terminalReason) {
        await deps.journal.remove(operation);
        return null;
      }
      return operation;
    };
    return acknowledgeTerminal ? serial(read) : read();
  }

  async function convertInternal(
    request: PersonalProjectConversionRequest,
    sessionId?: string,
    retry = false,
    expectedIdentity?: PersonalUpgradeIdentity,
    background = false,
  ): Promise<PersonalProjectOperation> {
    const input = PersonalProjectConversionRequestSchema.parse(request);
    const initiatingIdentity = expectedIdentity ?? (await deps.identity());

    return serial(async () => {
      let identity = initiatingIdentity;
      await guard(identity, sessionId);
      if (!(await deps.destination(input.organizationId, identity))) {
        throw new PersonalUpgradeDestinationUnavailableError();
      }
      await guard(identity, sessionId);

      const selection = Array.from(new Set(input.workspaceIds));
      if (input.retryWorkspaceIds?.some((id) => !selection.includes(id))) {
        throw new PersonalUpgradeInvalidRequestError(
          'Retry project was not selected',
        );
      }
      if (input.workspaceId && !selection.includes(input.workspaceId)) {
        throw new PersonalUpgradeInvalidRequestError(
          'Project was not selected',
        );
      }

      const recordedOperations = await deps.journal.read();
      const existing = recordedOperations.find(
        (entry) =>
          entry.accountId === identity.accountId &&
          entry.operationId === input.operationId,
      );
      if (expectedIdentity && !existing) throw new ObsoleteProjectResumeError();
      if (existing && existing.desktopSessionId !== sessionId) {
        throw new PersonalUpgradeInvalidRequestError('Desktop session changed');
      }
      if (
        existing &&
        (existing.organizationId !== input.organizationId ||
          JSON.stringify(existing.selection) !== JSON.stringify(selection))
      ) {
        throw new PersonalUpgradeInvalidRequestError(
          'Operation payload changed',
        );
      }
      if (existing?.terminalReason) return existing;

      const previouslyStarted = new Set(
        existing?.projects
          .filter(({ creationStarted }) => creationStarted !== false)
          .map(({ workspaceId }) => workspaceId),
      );
      let operation: PersonalProjectOperation = existing
        ? {
            ...existing,
            projects: existing.projects.map((project) => ({ ...project })),
          }
        : {
            operationId: input.operationId,
            accountId: identity.accountId,
            organizationId: input.organizationId,
            ...(sessionId ? { desktopSessionId: sessionId } : {}),
            selection,
            projects: selection.map((workspaceId) => ({
              workspaceId,
              stage: 'queued',
              outcome: 'pending',
              creationStarted: false,
            })),
            updatedAt: deps.now(),
          };
      await deps.journal.update(operation);

      async function save(): Promise<void> {
        operation = { ...operation, updatedAt: deps.now() };
        await deps.journal.update(operation);
      }

      async function endInvalidConfig(
        entries: readonly PersonalProjectOutcome[] = [],
      ): Promise<PersonalProjectOperation> {
        const invalid = new Set(entries);
        for (const entry of entries) {
          entry.reasonCode = 'invalid-canopy-json';
          delete entry.reason;
        }
        const hasUnfinishedEffects = operation.projects.some(
          (project) =>
            project.stage === 'member-created' ||
            project.stage === 'converted' ||
            (project.outcome === 'pending' &&
              project.creationStarted !== false &&
              (!invalid.has(project) ||
                previouslyStarted.has(project.workspaceId))),
        );
        if (hasUnfinishedEffects) {
          for (const entry of entries) {
            if (entry.stage === 'queued' && entry.creationStarted === false) {
              entry.outcome = 'failed';
            }
          }
          await save();
          return operation;
        }
        for (const project of operation.projects) {
          if (project.outcome === 'pending') project.outcome = 'failed';
        }
        operation.terminalReason = 'invalid-canopy-json';
        await save();
        return operation;
      }

      try {
        identity = await deps.refreshAccount(identity);
        await guard(identity, sessionId);
        if (background) await deps.checkContext(input.organizationId);
        else await deps.switchContext(input.organizationId);
        await guard(identity, sessionId);
      } catch (error) {
        if (error instanceof PersonalUpgradeInvalidCanopyJsonError) {
          return endInvalidConfig();
        }
        for (const entry of operation.projects) {
          if (
            entry.outcome !== 'pending' &&
            entry.outcome !== 'converted-private'
          ) {
            continue;
          }
          if (isAccountChangedError(error)) {
            entry.outcome = 'account-changed';
          }
          entry.reason = 'Account refresh unavailable';
        }
        await save();
        return operation;
      }

      const invalidConfigs = new Set<string>();
      let initial: PersonalUpgradeWorkspace[];
      try {
        initial = await deps.workspaces({
          workspaceIds: selection,
          reportInvalidConfig: (id): void => {
            invalidConfigs.add(id);
          },
        });
      } catch (error) {
        if (error instanceof PersonalUpgradeInvalidCanopyJsonError) {
          return endInvalidConfig();
        }
        throw error;
      }

      const invalidProjects = operation.projects.filter((entry) =>
        invalidConfigs.has(entry.workspaceId),
      );
      if (invalidProjects.length > 0) return endInvalidConfig(invalidProjects);

      const ordered = [...operation.projects].sort(
        (a, b) =>
          Number(
            initial.find((w) => w.workspaceId === a.workspaceId)?.kind ===
              'multi-repo',
          ) -
          Number(
            initial.find((w) => w.workspaceId === b.workspaceId)?.kind ===
              'multi-repo',
          ),
      );

      let prerequisiteFailed = false;
      for (const entry of ordered) {
        if (input.workspaceId && entry.workspaceId !== input.workspaceId) {
          continue;
        }
        if (entry.outcome === 'moved') {
          if (
            entry.refreshWarning &&
            input.retryWorkspaceIds?.includes(entry.workspaceId)
          ) {
            try {
              await guard(identity, sessionId);
              await deps.refreshCatalog(operation.organizationId);
              await guard(identity, sessionId);
              entry.refreshWarning = false;
              await save();
            } catch {
              prerequisiteFailed = true;
            }
          }
          continue;
        }
        if (
          !retry &&
          !input.retryWorkspaceIds?.includes(entry.workspaceId) &&
          !['pending', 'converted-private'].includes(entry.outcome)
        ) {
          continue;
        }
        delete entry.reasonCode;
        try {
          await guard(identity, sessionId);
          let invalidConfig = false;
          const workspaces = await deps.workspaces({
            workspaceIds: [entry.workspaceId],
            reportInvalidConfig: () => {
              invalidConfig = true;
            },
          });
          const workspace = workspaces.find(
            (w) => w.workspaceId === entry.workspaceId,
          );
          if (!workspace) {
            if (invalidConfig) return await endInvalidConfig([entry]);
            entry.outcome = 'workspace-not-found';
            delete entry.reason;
            await save();
            continue;
          }

          const unresolved = recordedOperations.find(
            (other) =>
              other.accountId === identity.accountId &&
              other.operationId !== operation.operationId &&
              !other.terminalReason &&
              other.projects.some(
                (project) =>
                  project.workspaceId === entry.workspaceId &&
                  ((project.creationStarted !== false &&
                    (project.outcome === 'pending' ||
                      project.outcome === 'converted-private')) ||
                    project.stage === 'member-created' ||
                    project.stage === 'converted'),
              ),
          );
          if (!workspace.owner && unresolved) {
            entry.outcome = 'pending';
            entry.reason = `Reconcile pending conversion ${unresolved.operationId} before starting another operation`;
            await save();
            continue;
          }

          if (
            workspace.owner &&
            (entry.projectId === undefined ||
              workspace.owner.organizationId !== operation.organizationId ||
              workspace.owner.projectId !== entry.projectId)
          ) {
            entry.outcome = 'not-personal';
            await save();
            continue;
          }
          if (workspace.owner) {
            entry.projectId = workspace.owner.projectId;
            entry.stage = 'converted';
          }

          const beforeMutation = async (): Promise<void> => {
            await guard(identity, sessionId);
            if (!(await deps.destination(operation.organizationId, identity))) {
              throw new PersonalUpgradeDestinationUnavailableError();
            }
            await guard(identity, sessionId);
          };
          const onMemberCreated = async (projectId: string): Promise<void> => {
            entry.projectId = projectId;
            entry.stage = 'member-created';
            await save();
          };

          if (workspace.kind === 'multi-repo' && !workspace.owner) {
            const singlePending = operation.projects.some(
              (p) =>
                initial.find((w) => w.workspaceId === p.workspaceId)?.kind ===
                  'single-repo' && p.outcome === 'pending',
            );
            if (singlePending || prerequisiteFailed) {
              entry.outcome = 'pending';
              entry.reason =
                'Waiting for single-repository projects and catalog refresh';
              await save();
              continue;
            }
            await deps.refreshCatalog(operation.organizationId);
            await guard(identity, sessionId);
          }

          if (!workspace.owner) {
            await beforeMutation();
            entry.name ??= workspace.name;
            entry.kind ??= workspace.kind;
            entry.creationStarted = true;
            await save();

            const creationOptions: PersonalUpgradeCreationOptions = {
              scope: 'membership',
              propagateErrors: true,
              beforeMutation,
              onMemberCreated,
              identity,
            };
            const creationKey = createHash('sha256')
              .update(`${operation.operationId}:${workspace.workspaceId}`)
              .digest('hex');
            const creationWorkspace =
              workspace.name === entry.name
                ? workspace
                : { ...workspace, name: entry.name };
            const result =
              workspace.kind === 'single-repo'
                ? await deps.materialization.createSingle(
                    creationWorkspace,
                    operation.organizationId,
                    creationKey,
                    entry.projectId,
                    creationOptions,
                  )
                : await deps.materialization.createMulti(
                    creationWorkspace,
                    operation.organizationId,
                    creationOptions,
                  );
            await guard(identity, sessionId);
            if (!result.ok) {
              entry.outcome =
                result.code === 'limit-reached'
                  ? 'limit-reached'
                  : result.code === 'refused'
                    ? 'repositories-not-in-team'
                    : result.code === 'unavailable'
                      ? 'offline'
                      : result.code === 'setup-failed'
                        ? 'pending'
                        : 'failed';
              entry.reason =
                result.code === 'refused'
                  ? formatRefusalReason(
                      result.reason ?? result.code,
                      result.repositories,
                    )
                  : result.code;
              await save();
              continue;
            }
            entry.projectId = result.organizationProjectId;
            entry.stage = 'converted';
            entry.outcome = 'converted-private';
            await save();
          }

          if (!entry.projectId) throw new Error('Missing converted project');
          await beforeMutation();
          await deps.share(operation.organizationId, entry.projectId, identity);
          entry.stage = 'shared';
          entry.outcome = 'moved';
          await save();
          await guard(identity, sessionId);
          try {
            await deps.refreshCatalog(operation.organizationId);
          } catch {
            entry.refreshWarning = true;
            prerequisiteFailed = true;
          }
          entry.stage = 'complete';
          await save();
        } catch (error) {
          if (error instanceof PersonalUpgradeInvalidCanopyJsonError) {
            return endInvalidConfig([entry]);
          }
          const changed = isAccountChangedError(error);
          entry.outcome =
            entry.stage === 'shared' || entry.stage === 'complete'
              ? 'moved'
              : changed
                ? 'account-changed'
                : entry.stage === 'converted'
                  ? 'converted-private'
                  : 'pending';
          entry.reason = 'Unknown outcome';
          await save();
          if (changed) {
            for (const remaining of operation.projects) {
              if (remaining.outcome === 'pending') {
                remaining.outcome = 'account-changed';
              }
            }
            await save();
            break;
          }
          if (entry.stage === 'queued' || entry.stage === 'member-created') {
            prerequisiteFailed = true;
          }
        }
      }
      return operation;
    });
  }

  return {
    status,
    convert(request, options) {
      return convertInternal(
        request,
        undefined,
        options?.retry ?? false,
        undefined,
        options?.background ?? false,
      );
    },
    async resume(): Promise<void> {
      for (const entry of await deps.journal.read()) {
        if (
          entry.terminalReason !== undefined ||
          Boolean(entry.desktopSessionId) ||
          !entry.projects.some(
            (p) => p.outcome === 'pending' || p.outcome === 'converted-private',
          )
        ) {
          continue;
        }
        try {
          const identity = await deps.identity();
          if (entry.accountId !== identity.accountId) continue;
          await convertInternal(
            {
              operationId: entry.operationId,
              organizationId: entry.organizationId,
              workspaceIds: entry.selection,
            },
            entry.desktopSessionId,
            false,
            identity,
            true,
          );
        } catch (error) {
          if (error instanceof ObsoleteProjectResumeError) continue;
          try {
            deps.onResumeFailure?.();
          } catch {
            /* Recovery survives observers. */
          }
        }
      }
    },
  };
}

function requireDesktopPeerCaller(caller: CanopyCallerDescriptor): void {
  if (
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes(
      CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS.write,
    )
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Personal project conversion operations are available only to the desktop app.',
      retry: { kind: 'never' },
    });
  }
}

function clampWireString(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 1) return value.slice(0, maxLength);
  let cut = maxLength - 1;
  const code = value.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${value.slice(0, cut)}…`;
}

function formatRefusalReason(
  base: string,
  repositories?: readonly string[],
): string {
  const maxLength = CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_REASON_LENGTH;
  if (!repositories || repositories.length === 0) {
    return clampWireString(base, maxLength);
  }
  const full = `${base}: ${repositories.join(', ')}`;
  if (full.length <= maxLength) return full;
  const prefix = `${base}: `;
  if (prefix.length >= maxLength) {
    return clampWireString(base, maxLength);
  }
  const included: string[] = [];
  let used = prefix.length;
  for (let index = 0; index < repositories.length; index += 1) {
    const repo = repositories[index];
    if (repo === undefined) continue;
    const remainingAfter = repositories.length - (index + 1);
    const suffix =
      remainingAfter > 0 ? `, and ${String(remainingAfter)} more` : '';
    const sep = included.length > 0 ? ', ' : '';
    if (used + sep.length + repo.length + suffix.length > maxLength) break;
    included.push(repo);
    used += sep.length + repo.length;
  }
  if (included.length === 0) {
    return clampWireString(
      `${prefix}and ${String(repositories.length)} more`,
      maxLength,
    );
  }
  const omitted = repositories.length - included.length;
  return `${prefix}${included.join(', ')}, and ${String(omitted)} more`;
}

function toWireOperation(
  operation: PersonalProjectOperation,
): CoreWorkspacePersonalUpgradeOperation {
  return {
    operationId: operation.operationId,
    accountId: operation.accountId,
    organizationId: operation.organizationId,
    ...(operation.desktopSessionId !== undefined
      ? { desktopSessionId: operation.desktopSessionId }
      : {}),
    selection: [...operation.selection],
    projects: operation.projects.map((project) => ({
      workspaceId: project.workspaceId,
      ...(project.name !== undefined
        ? {
            name: clampWireString(
              project.name,
              CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_NAME_LENGTH,
            ),
          }
        : {}),
      ...(project.kind !== undefined ? { kind: project.kind } : {}),
      stage: project.stage,
      outcome: project.outcome,
      ...(project.projectId !== undefined
        ? { projectId: project.projectId }
        : {}),
      ...(project.creationStarted !== undefined
        ? { creationStarted: project.creationStarted }
        : {}),
      ...(project.reasonCode !== undefined
        ? { reasonCode: project.reasonCode }
        : {}),
      ...(project.reason !== undefined
        ? {
            reason: clampWireString(
              project.reason,
              CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_REASON_LENGTH,
            ),
          }
        : {}),
      ...(project.refreshWarning !== undefined
        ? { refreshWarning: project.refreshWarning }
        : {}),
    })),
    ...(operation.terminalReason !== undefined
      ? { terminalReason: operation.terminalReason }
      : {}),
    ...(operation.journaled !== undefined
      ? { journaled: operation.journaled }
      : {}),
    updatedAt: operation.updatedAt,
  };
}

function mapPersonalUpgradeError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof PersonalUpgradeStorageNotOwnedError) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.workspace.personalUpgrade.notOwned' satisfies CoreWorkspacePersonalUpgradeErrorCode,
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (isAccountChangedError(error)) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.workspace.personalUpgrade.accountChanged' satisfies CoreWorkspacePersonalUpgradeErrorCode,
      message: 'Account changed',
      retry: { kind: 'never' },
    });
  }
  if (error instanceof PersonalUpgradeDestinationUnavailableError) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.workspace.personalUpgrade.destinationUnavailable' satisfies CoreWorkspacePersonalUpgradeErrorCode,
      message: error.message,
      retry: { kind: 'same_request' },
    });
  }
  if (error instanceof PersonalUpgradeInvalidRequestError) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.workspace.personalUpgrade.invalidRequest' satisfies CoreWorkspacePersonalUpgradeErrorCode,
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof PersonalUpgradeJournalUnreadableError) {
    throw new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.workspace.personalUpgrade.journalUnreadable' satisfies CoreWorkspacePersonalUpgradeErrorCode,
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof PersonalUpgradeStorageUnavailableError) {
    throw new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.workspace.personalUpgrade.storageUnavailable' satisfies CoreWorkspacePersonalUpgradeErrorCode,
      message: error.message,
      retry: { kind: 'same_request' },
    });
  }
  throw new CanopyOperationError({
    kind: 'unavailable',
    message:
      error instanceof Error ? error.message : 'Personal upgrade failed.',
    retry: { kind: 'same_request' },
  });
}

export interface CorePersonalUpgradeConversionModuleOptions {
  readonly service: PersonalUpgradeConversionService;
  readonly ownership?: readonly StorageOwnershipRow[];
}

export function createCorePersonalUpgradeConversionModule(
  options: CorePersonalUpgradeConversionModuleOptions,
): RuntimeModule {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;

  function assertOwned(): void {
    if (
      !evaluateStorageWrite(
        'personal_organization_upgrade',
        'daemon',
        ownership,
      ).allowed
    ) {
      throw new PersonalUpgradeStorageNotOwnedError();
    }
  }

  return defineRuntimeModule({
    name: 'core.workspace.personalUpgrade.conversion',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_WORKSPACE_PERSONAL_UPGRADE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.workspace.personalUpgrade.status': async (
          params: CoreWorkspacePersonalUpgradeStatusParams,
          context,
        ): Promise<CoreWorkspacePersonalUpgradeStatusResult> => {
          requireDesktopPeerCaller(context.caller);
          try {
            assertOwned();
            const operation = await options.service.status(
              params.operationId,
              params.acknowledgeTerminal,
            );
            return {
              operation: operation === null ? null : toWireOperation(operation),
            };
          } catch (error) {
            return mapPersonalUpgradeError(error);
          }
        },
        'core.workspace.personalUpgrade.convert': async (
          params: CoreWorkspacePersonalUpgradeConvertParams,
          context,
        ): Promise<CoreWorkspacePersonalUpgradeConvertResult> => {
          requireDesktopPeerCaller(context.caller);
          try {
            assertOwned();
            const request: PersonalProjectConversionRequest = {
              operationId: params.operationId,
              organizationId: params.organizationId,
              workspaceIds: [...params.workspaceIds],
              ...(params.workspaceId !== undefined
                ? { workspaceId: params.workspaceId }
                : {}),
              ...(params.submissionId !== undefined
                ? { submissionId: params.submissionId }
                : {}),
              ...(params.retryWorkspaceIds !== undefined
                ? { retryWorkspaceIds: [...params.retryWorkspaceIds] }
                : {}),
            };
            const operation = await options.service.convert(request, {
              ...(params.retry !== undefined ? { retry: params.retry } : {}),
              ...(params.background !== undefined
                ? { background: params.background }
                : {}),
            });
            return { operation: toWireOperation(operation) };
          } catch (error) {
            return mapPersonalUpgradeError(error);
          }
        },
      },
      streams: {},
    },
  });
}
