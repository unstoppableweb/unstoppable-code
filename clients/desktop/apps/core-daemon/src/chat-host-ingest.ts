import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { planChatTurnPauseCommit } from '@canopy/core-runtime/node/chat/state/services/chat-turn-effects';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopySchemaOutput,
  type CoreChatTurnPauseCommitParamsSchema,
  type CoreChatTurnPauseCommitResultSchema,
} from '@canopy/protocol/canopy-core';
import { assertScopeServed } from './chat-host-lifecycle';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';

/*
 * CAN-6995 / CAN-9909 Z-ING-a2: `core.chat.turnPause.commit`, the host pause
 * (an approval's or a question's) Electron main opens and closes on a chat's
 * turn, committed by the daemon chat host once main holds no chat writer.
 * The pause reduces into the committed turn with the shared turn reducer on
 * this host's clock (`planChatTurnPauseCommit`), as main's
 * `ChatStateService.commitTurnPause` reduces it; turn timer rows are left as
 * they are until the provider-event reducer composes (CAN-9199 S6b-4b).
 *
 * `core.chat.ingest` is minted for the launching desktop's proven peer only
 * (daemon.ts), and the operation is lease-bound (route-registry/chat.ts).
 * Admission before any I/O: ownership rows, a desktop caller, the key the
 * params determine, valid confined ids, a scope the daemon manages.
 */

export const DAEMON_CHAT_INGEST_MODULE = 'core.daemon.chat-ingest';

export const DAEMON_CHAT_INGEST_OPERATIONS = [
  'core.chat.turnPause.commit',
] as const;

/** For the launching desktop's proven peer only (daemon.ts). */
export const DAEMON_CHAT_INGEST_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = Object.freeze([CORE_CHAT_INGEST_GRANT]);

/** Keyed results kept for the process lifetime, oldest dropped first. */
const MAX_REMEMBERED_KEYS = 4_096;

type PauseParams = CanopySchemaOutput<
  typeof CoreChatTurnPauseCommitParamsSchema
>;
type PauseResult = CanopySchemaOutput<
  typeof CoreChatTurnPauseCommitResultSchema
>;

export interface DaemonChatIngestModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  /** The chat repository the pause commits through. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly now?: () => number;
  /** The scope's storage confinement; the data root's by default. */
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  /** The host's admission around the module (scope deletion fences). */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

/** The idempotency key `core.chat.turnPause.commit`'s params determine. */
export function turnPauseCommitKey(
  params: Pick<
    PauseParams,
    'chatId' | 'turnId' | 'ownerKind' | 'type' | 'ownerId'
  >,
): string {
  return `pause:${params.chatId}:${params.turnId ?? ''}:${params.ownerKind}:${params.type}:${params.ownerId}`;
}

function ownershipRefusal(
  ownership: readonly StorageOwnershipRow[],
): CanopyOperationError | undefined {
  // Literal rows: neither chat row is platform-scoped (CAN-7524 golden).
  const namespace = !evaluateStorageWrite(
    'chat_storage_v2',
    'daemon',
    ownership,
  ).allowed
    ? 'chat_storage_v2'
    : !evaluateStorageWrite('chat_storage_manifests', 'daemon', ownership)
          .allowed
      ? 'chat_storage_manifests'
      : undefined;
  return namespace
    ? new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The daemon does not own chat storage under the current ownership rows.',
        details: { reason: 'ownership', namespace },
        retry: { kind: 'never' },
      })
    : undefined;
}

export function createDaemonChatIngestModule(
  options: DaemonChatIngestModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));
  /**
   * Scope and key -> its outcome. The key determines every param but the
   * scope, which the memory is keyed by too, so a repeat is the same request.
   */
  const remembered = new Map<string, Promise<PauseResult>>();

  const commit = async (
    params: PauseParams,
    scope: { readonly projectId: string; readonly worktreeId: string },
  ): Promise<PauseResult> => {
    try {
      await confine({
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    const repository = options.getRepository();
    if (!repository)
      throw daemonChatExecutionUncomposed('The chat host is not composed.');
    let found = true;
    try {
      // After a restart the key is the commit's mutation id, so a repeat
      // commits nothing twice while the journal retains it.
      await repository.transactWith(
        scope,
        (current) => {
          if (!current.tabsFile.tabs.some(({ id }) => id === params.chatId)) {
            found = false;
            return [];
          }
          const runtime = planChatTurnPauseCommit(
            current.runtimeByChatId[params.chatId],
            {
              type: params.type,
              ownerKind: params.ownerKind,
              ownerId: params.ownerId,
              ...(params.turnId !== undefined && { turnId: params.turnId }),
            },
            now(),
          );
          return runtime
            ? [{ type: 'runtime.patched', chatId: params.chatId, runtime }]
            : [];
        },
        {
          source: 'provider',
          mutationId: params._meta.idempotencyKey,
          chatIds: [params.chatId],
        },
      );
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    if (!found)
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.chat.ingest.chatNotFound',
        message: 'The chat was not found in this scope.',
        retry: { kind: 'never' },
      });
    return { committed: true };
  };

  const turnPauseCommit = async (
    params: PauseParams,
    context: CanopyHandlerContext,
  ): Promise<PauseResult> => {
    const refusal = ownershipRefusal(options.ownership);
    if (refusal) throw refusal;
    if (context.caller.interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only this computer commits a chat turn pause.',
        retry: { kind: 'never' },
      });
    if (params._meta.idempotencyKey !== turnPauseCommitKey(params))
      throw canopyInvalidArgumentError(
        'The idempotency key does not match the pause.',
      );
    const scope = {
      projectId: params.scope.projectId,
      worktreeId: params.scope.worktreeId,
    };
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
    const memory = JSON.stringify([
      scope.projectId,
      scope.worktreeId,
      params._meta.idempotencyKey,
    ]);
    const prior = remembered.get(memory);
    if (prior) return prior;
    const outcome = commit(params, scope);
    remembered.set(memory, outcome);
    while (remembered.size > MAX_REMEMBERED_KEYS) {
      const oldest = remembered.keys().next().value;
      if (oldest === undefined) break;
      remembered.delete(oldest);
    }
    try {
      return await outcome;
    } catch (error) {
      // Only an applied outcome is replayed; a refusal may be retried.
      if (remembered.get(memory) === outcome) remembered.delete(memory);
      throw error;
    }
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_INGEST_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.turnPause.commit':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.turnPause.commit'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.turnPause.commit': turnPauseCommit,
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
