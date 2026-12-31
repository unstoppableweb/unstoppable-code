import {
  isApprovalMode,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import {
  CORE_APPROVAL_GRANTS,
  CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS,
  CoreApprovalStoredRuleSchema,
  type CoreApprovalStoredRule,
  CORE_APPROVAL_RULES_QUERY_DEFINITIONS,
  type CoreApprovalModeSetParams,
  type CoreApprovalModeSetResult,
  type CoreApprovalResolvedDefaultParams,
  type CoreApprovalResolvedDefaultResult,
  type CoreApprovalRuleAddParams,
  type CoreApprovalRuleErrorCode,
  type CoreApprovalRuleMutationResult,
  type CoreApprovalRuleRemoveParams,
  type CoreApprovalRulesListParams,
  type CoreApprovalRulesListResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  StorageWriteRefusedError,
  isStorageOutcomeUnknownError,
} from '../../../storage';
import { StorageRowOwnerError } from '../../../storage/owner-records';
import { IdentifierValidationError, validateId } from '../../identifiers';
import { PreferencesRecoveryRequiredError } from '../../preferences/errors';
import { isRecord } from '../../w5/commit-log/is-record';
import {
  ApprovalRuleIdConflictError,
  InvalidPortableApprovalTargetError,
  SENTINEL_CHAT_PROJECT_IDS,
  addApprovalRuleOnce,
  UNRESOLVABLE_TARGET_APPROVAL_MODE,
  classifyApprovalSurface,
  isApprovalModeDowngrade,
  resolveApprovalMode,
  type ApprovalRuleRevisions,
  type WorkspaceApprovalsManifestReader,
  type WorkspaceApprovalsStore,
  fromPortableApprovalRule,
  toPortableApprovalRule,
} from './approvals-persistence';
import {
  GlobalApprovalRulesWriteUnavailableError,
  type PreferencesApprovalsStore,
} from './preferences-approvals-store';

/** The longest command pattern the approval rules protocol carries. */
const LISTED_COMMAND_PATTERN_MAX = 16384;

/**
 * The stored rules a `core.approval.rules.list` answer carries. A command
 * pattern an older writer saved past the protocol's bound (Electron main once
 * wrote any length on Windows) is listed cut to the bound and marked with a
 * trailing ellipsis, so the row stays visible and removable by its id while
 * enforcement keeps reading the full pattern from the file. Only a rule that
 * still cannot be carried is left out, rather than failing every rule
 * (CAN-9909).
 */
export function portableRulesForList(
  rules: readonly Parameters<typeof toPortableApprovalRule>[0][],
): CoreApprovalStoredRule[] {
  const listed: CoreApprovalStoredRule[] = [];
  for (const rule of rules) {
    let portable: CoreApprovalStoredRule;
    try {
      portable = toPortableApprovalRule(rule);
    } catch {
      continue;
    }
    if (
      portable.target.kind === 'command' &&
      portable.target.pattern.length > LISTED_COMMAND_PATTERN_MAX
    ) {
      portable = {
        ...portable,
        target: {
          kind: 'command',
          pattern: `${portable.target.pattern.slice(0, LISTED_COMMAND_PATTERN_MAX - 1)}\u2026`,
        },
      };
    }
    if (CoreApprovalStoredRuleSchema.safeParse(portable).success)
      listed.push(portable);
  }
  return listed;
}

/** Grants required by a leased peer calling approval rules and mode operations. */
export const CORE_APPROVAL_RULES_CALLER_GRANTS = [
  CORE_APPROVAL_GRANTS.read,
  CORE_APPROVAL_GRANTS.write,
] as const;

/** All five approval-rules protocol operation names. */
export const CORE_APPROVAL_RULES_OPERATIONS: readonly string[] = [
  'core.approval.rules.list',
  'core.approval.defaultMode.resolve',
  'core.approval.rule.add',
  'core.approval.rule.remove',
  'core.approval.mode.set',
];

/** The keyed write instructions in the approval-rules family. */
export const CORE_APPROVAL_RULES_MUTATION_OPERATIONS: readonly string[] = [
  'core.approval.rule.add',
  'core.approval.rule.remove',
  'core.approval.mode.set',
];

export interface CoreApprovalRulesHost {
  readonly workspaceStore: WorkspaceApprovalsStore;
  readonly manifestReader: WorkspaceApprovalsManifestReader;
  readonly preferencesStore: PreferencesApprovalsStore;
  readonly revisions: ApprovalRuleRevisions;
  readonly isCoworkWorkspace: (
    workspaceId: string,
  ) => Promise<boolean> | boolean;
  /**
   * Optional fallback resolver for sentinel chat targets when the caller did
   * not supply `resolvedProjectId` (e.g., cowork migration map for standalone
   * chats).
   */
  readonly resolveSentinelProjectId?: (
    projectId: string,
    worktreeId: string | undefined,
  ) => Promise<string | undefined> | string | undefined;
  /**
   * Optional host hook called when `core.approval.mode.set` records a mode
   * transition (for daemon-hosted agent sessions).
   */
  readonly onModeSet?: (input: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly mode: ApprovalMode;
    readonly previousMode: ApprovalMode | undefined;
    readonly isDowngrade: boolean;
    readonly revokesFullAccess: boolean;
  }) => Promise<void> | void;
}

function invalidTarget(message: string): CanopyOperationError {
  const code: CoreApprovalRuleErrorCode = 'core.approval.invalidTarget';
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code,
    message,
    retry: { kind: 'never' },
  });
}

function unreadableConfiguration(message: string): CanopyOperationError {
  const code: CoreApprovalRuleErrorCode =
    'core.approval.unreadableConfiguration';
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code,
    message,
    retry: { kind: 'never' },
  });
}

function storageOutcomeUnknown(message: string): CanopyOperationError {
  const code: CoreApprovalRuleErrorCode = 'core.approval.storageOutcomeUnknown';
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message,
    retry: { kind: 'same_idempotency_key' },
  });
}

function persistenceFailed(message: string): CanopyOperationError {
  const code: CoreApprovalRuleErrorCode = 'core.approval.persistenceFailed';
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message,
    retry: { kind: 'same_idempotency_key' },
  });
}

function serviceStopping(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer serves approval rules.',
    retry: { kind: 'never' },
  });
}

function assertValidId(value: string, label: string): string {
  try {
    validateId(value, label);
    return value;
  } catch (error) {
    if (error instanceof IdentifierValidationError) {
      throw invalidTarget(error.message);
    }
    throw error;
  }
}

function requireWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw invalidTarget(
      'workspaceId is required for project-scope approval rules',
    );
  }
  return assertValidId(workspaceId, 'workspaceId');
}

function mapPersistenceError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof ApprovalRuleIdConflictError) {
    const code: CoreApprovalRuleErrorCode = 'core.approval.invalidTarget';
    throw new CanopyOperationError({
      kind: 'conflict',
      code,
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof IdentifierValidationError) {
    throw invalidTarget(error.message);
  }
  if (isStorageOutcomeUnknownError(error)) {
    throw storageOutcomeUnknown(
      'Approval rule persistence outcome is unknown because directory flush failed.',
    );
  }
  if (error instanceof StorageRowOwnerError) {
    throw unreadableConfiguration(error.message);
  }
  if (error instanceof PreferencesRecoveryRequiredError) {
    throw unreadableConfiguration(
      'Refusing to overwrite unreadable preferences.json for global approval rules',
    );
  }
  if (
    error instanceof GlobalApprovalRulesWriteUnavailableError ||
    error instanceof StorageWriteRefusedError
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'This core does not keep preferences, so global approval rules cannot be saved here.',
      retry: { kind: 'never' },
    });
  }
  if (error instanceof Error) {
    if (error.message.includes('Refusing to overwrite unreadable')) {
      throw unreadableConfiguration(error.message);
    }
    throw persistenceFailed(error.message);
  }
  throw persistenceFailed('Failed to persist approval rule change.');
}

function chatModeKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}\u0000${worktreeId}\u0000${chatId}`;
}

function idempotencyConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.approval.invalidTarget',
    message:
      'Idempotency key was already used with different approval parameters.',
    retry: { kind: 'never' },
  });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  if (!isRecord(value)) {
    return JSON.stringify(value);
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

const MAX_REPLAY_ENTRIES = 512;

interface KeyedReplayEntry<T> {
  readonly fingerprint: string;
  readonly promise: Promise<T>;
  readonly storageOutcomeUnknown: boolean;
}

function isStorageOutcomeUnknownOperationError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.approval.storageOutcomeUnknown'
  );
}

export interface CoreApprovalRulesHandlers {
  readonly queries: {
    readonly 'core.approval.rules.list': (
      params: CoreApprovalRulesListParams,
    ) => Promise<CoreApprovalRulesListResult>;
    readonly 'core.approval.defaultMode.resolve': (
      params: CoreApprovalResolvedDefaultParams,
    ) => Promise<CoreApprovalResolvedDefaultResult>;
  };
  readonly instructions: {
    readonly 'core.approval.rule.add': (
      params: CoreApprovalRuleAddParams,
      context?: CanopyHandlerContext,
    ) => Promise<CoreApprovalRuleMutationResult>;
    readonly 'core.approval.rule.remove': (
      params: CoreApprovalRuleRemoveParams,
      context?: CanopyHandlerContext,
    ) => Promise<CoreApprovalRuleMutationResult>;
    readonly 'core.approval.mode.set': (
      params: CoreApprovalModeSetParams,
      context?: CanopyHandlerContext,
    ) => Promise<CoreApprovalModeSetResult>;
  };
}

export function createCoreApprovalRulesHandlers(
  host: CoreApprovalRulesHost,
  options: { readonly isStopped?: () => boolean } = {},
): CoreApprovalRulesHandlers {
  const liveChatModes = new Map<string, ApprovalMode>();
  const ruleMutationReplays = new Map<
    string,
    KeyedReplayEntry<CoreApprovalRuleMutationResult>
  >();
  const modeSetReplays = new Map<
    string,
    KeyedReplayEntry<CoreApprovalModeSetResult>
  >();

  function assertRunning(): void {
    if (options.isStopped?.()) throw serviceStopping();
  }

  function runKeyedMutation<T>(
    store: Map<string, KeyedReplayEntry<T>>,
    operation: string,
    idempotencyKey: string,
    fingerprint: string,
    context: CanopyHandlerContext | undefined,
    execute: () => Promise<T>,
  ): Promise<T> {
    const callerKey = context?.caller
      ? `${context.caller.principalId}\u0000${context.caller.clientInstanceId}`
      : 'local';
    const replayKey = `${callerKey}\u0000${operation}\u0000${idempotencyKey}`;
    const existing = store.get(replayKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.reject(idempotencyConflict());
      }
      if (!existing.storageOutcomeUnknown) {
        return existing.promise;
      }
      // Prior attempt settled with StorageOutcomeUnknownError: keep the key
      // bound to this fingerprint (rejecting mismatches above) while allowing
      // a same-key, same-payload retry to re-run the naturally idempotent
      // mutation and confirm durability once storage recovers.
    }
    const state = { storageOutcomeUnknown: false };
    const promise = Promise.resolve()
      .then(execute)
      .catch((error: unknown) => {
        if (isStorageOutcomeUnknownOperationError(error)) {
          state.storageOutcomeUnknown = true;
        } else if (store.get(replayKey)?.promise === promise) {
          store.delete(replayKey);
        }
        throw error;
      });
    // Prevent unhandled rejections if a replay fails while no second waiter attaches.
    promise.catch(() => undefined);
    if (!store.has(replayKey) && store.size >= MAX_REPLAY_ENTRIES) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined) {
        store.delete(oldestKey);
      }
    }
    store.set(replayKey, {
      fingerprint,
      promise,
      get storageOutcomeUnknown(): boolean {
        return state.storageOutcomeUnknown;
      },
    });
    return promise;
  }

  return {
    queries: {
      'core.approval.rules.list': async (params) => {
        assertRunning();
        const workspaceId =
          params.workspaceId !== undefined
            ? requireWorkspaceId(params.workspaceId)
            : undefined;
        const [project, manifest, preferences] = await Promise.all([
          workspaceId !== undefined
            ? host.workspaceStore.readWorkspaceApprovals(workspaceId)
            : Promise.resolve(null),
          workspaceId !== undefined
            ? host.manifestReader.readWorkspaceApprovalsManifest(workspaceId)
            : Promise.resolve(null),
          host.preferencesStore.readApprovalPreferences(),
        ]);
        return {
          project: project
            ? portableRulesForList([
                ...project.rules,
                ...(manifest?.rules.filter(
                  (rule) => rule.behavior === 'deny',
                ) ?? []),
              ])
            : [],
          global: portableRulesForList(preferences.globalApprovalRules),
        };
      },

      'core.approval.defaultMode.resolve': async (params) => {
        assertRunning();
        assertValidId(params.projectId, 'projectId');
        if (params.worktreeId !== undefined) {
          assertValidId(params.worktreeId, 'worktreeId');
        }
        let resolvedProjectId: string | undefined;
        if (!SENTINEL_CHAT_PROJECT_IDS.has(params.projectId)) {
          // Non-sentinel targets always resolve to themselves; never let a
          // caller redirect a real workspace to another workspace's policy.
          resolvedProjectId = params.projectId;
        } else if (
          params.resolvedProjectId !== undefined &&
          !SENTINEL_CHAT_PROJECT_IDS.has(params.resolvedProjectId)
        ) {
          resolvedProjectId = assertValidId(
            params.resolvedProjectId,
            'resolvedProjectId',
          );
        } else {
          const fallback = await host.resolveSentinelProjectId?.(
            params.projectId,
            params.worktreeId,
          );
          if (
            fallback !== undefined &&
            !SENTINEL_CHAT_PROJECT_IDS.has(fallback)
          ) {
            resolvedProjectId = assertValidId(fallback, 'resolvedProjectId');
          }
        }

        if (!resolvedProjectId) {
          // Unresolvable sentinel target fails closed to 'ask'.
          return {
            mode: UNRESOLVABLE_TARGET_APPROVAL_MODE,
            resolvedProjectId: null,
            surface: null,
          };
        }

        const cowork = await host.isCoworkWorkspace(resolvedProjectId);
        const surface = classifyApprovalSurface(
          resolvedProjectId,
          () => cowork,
        );
        const [workspaceApprovals, manifest, preferences] = await Promise.all([
          host.workspaceStore.readWorkspaceApprovals(resolvedProjectId),
          host.manifestReader.readWorkspaceApprovalsManifest(resolvedProjectId),
          host.preferencesStore.readApprovalPreferences(),
        ]);
        const mode = resolveApprovalMode({
          workspaceDefault: workspaceApprovals.defaultMode,
          canopyJsonDefault: manifest.defaultMode,
          surface,
          defaults: preferences.approvalDefaults,
        });
        return {
          mode,
          resolvedProjectId,
          surface,
        };
      },
    },

    instructions: {
      'core.approval.rule.add': (params, context) => {
        assertRunning();
        const { _meta, ...payload } = params;
        return runKeyedMutation(
          ruleMutationReplays,
          'core.approval.rule.add',
          _meta.idempotencyKey,
          stableJson(payload),
          context,
          async () => {
            assertValidId(params.rule.id, 'rule.id');
            let rule: ReturnType<typeof fromPortableApprovalRule>;
            try {
              rule = fromPortableApprovalRule(params.rule);
            } catch (error) {
              if (error instanceof InvalidPortableApprovalTargetError) {
                throw invalidTarget(error.message);
              }
              throw error;
            }
            if (params.scope === 'project') {
              const workspaceId = requireWorkspaceId(params.workspaceId);
              try {
                await host.workspaceStore.addWorkspaceApprovalRule(
                  workspaceId,
                  rule,
                );
              } catch (error) {
                mapPersistenceError(error);
              }
              return {
                scope: 'project',
                workspaceId,
                ruleId: params.rule.id,
                policyRevision: host.revisions.getApprovalAuthorityRevision(),
              };
            }
            try {
              await host.preferencesStore.updateGlobalApprovalRules(
                (existing) => addApprovalRuleOnce(existing, rule),
              );
            } catch (error) {
              mapPersistenceError(error);
            }
            return {
              scope: 'global',
              workspaceId: null,
              ruleId: params.rule.id,
              policyRevision: host.revisions.getApprovalAuthorityRevision(),
            };
          },
        );
      },

      'core.approval.rule.remove': (params, context) => {
        assertRunning();
        const { _meta, ...payload } = params;
        return runKeyedMutation(
          ruleMutationReplays,
          'core.approval.rule.remove',
          _meta.idempotencyKey,
          stableJson(payload),
          context,
          async () => {
            assertValidId(params.ruleId, 'ruleId');
            if (params.scope === 'project') {
              const workspaceId = requireWorkspaceId(params.workspaceId);
              try {
                await host.workspaceStore.removeWorkspaceApprovalRule(
                  workspaceId,
                  params.ruleId,
                );
              } catch (error) {
                mapPersistenceError(error);
              }
              return {
                scope: 'project',
                workspaceId,
                ruleId: params.ruleId,
                policyRevision: host.revisions.getApprovalAuthorityRevision(),
              };
            }
            try {
              await host.preferencesStore.updateGlobalApprovalRules(
                (existing) =>
                  existing.filter((rule) => rule.id !== params.ruleId),
              );
            } catch (error) {
              mapPersistenceError(error);
            }
            return {
              scope: 'global',
              workspaceId: null,
              ruleId: params.ruleId,
              policyRevision: host.revisions.getApprovalAuthorityRevision(),
            };
          },
        );
      },

      'core.approval.mode.set': (params, context) => {
        assertRunning();
        const { _meta, ...payload } = params;
        return runKeyedMutation(
          modeSetReplays,
          'core.approval.mode.set',
          _meta.idempotencyKey,
          stableJson(payload),
          context,
          async () => {
            assertValidId(params.projectId, 'projectId');
            assertValidId(params.worktreeId, 'worktreeId');
            assertValidId(params.chatId, 'chatId');
            if (!isApprovalMode(params.mode)) {
              throw invalidTarget(
                `Invalid approval mode: ${String(params.mode)}`,
              );
            }
            const key = chatModeKey(
              params.projectId,
              params.worktreeId,
              params.chatId,
            );
            const liveMode = liveChatModes.get(key);
            const currentAuthorityMode = liveMode ?? params.previousMode;
            const isDowngrade =
              currentAuthorityMode !== undefined &&
              isApprovalModeDowngrade(currentAuthorityMode, params.mode);
            const revokesFullAccess =
              params.mode !== 'full-access' &&
              (liveMode === 'full-access' ||
                params.previousMode === 'full-access');

            liveChatModes.set(key, params.mode);
            host.revisions.markChatApprovalStateChanged({
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              chatId: params.chatId,
            });
            await host.onModeSet?.({
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              chatId: params.chatId,
              mode: params.mode,
              previousMode: currentAuthorityMode,
              isDowngrade,
              revokesFullAccess,
            });
            return {
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              chatId: params.chatId,
              mode: params.mode,
              isDowngrade,
              revokesFullAccess,
              policyRevision: host.revisions.getApprovalAuthorityRevision(),
            };
          },
        );
      },
    },
  };
}

/**
 * RuntimeModule serving the 5 `core.approval.*` rule/mode operations over a
 * `CoreApprovalRulesHost`. Closes all `canopy.json` manifest watchers on stop.
 */
export function createCoreApprovalRulesModule(
  host: CoreApprovalRulesHost,
): RuntimeModule {
  let stopped = false;
  const handlers = createCoreApprovalRulesHandlers(host, {
    isStopped: () => stopped,
  });
  return defineRuntimeModule({
    name: 'core.approval.rules',
    plane: 'core',
    services: [
      {
        name: 'core.approval.rules',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
            host.manifestReader.stopWatchers();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_APPROVAL_RULES_QUERY_DEFINITIONS,
      instructions: CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
